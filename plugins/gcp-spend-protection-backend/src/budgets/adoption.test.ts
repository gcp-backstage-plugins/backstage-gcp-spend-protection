/** Issue #117: what the job may do with a budget it did not create, on PostgreSQL 16. */
import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  BUDGET_THRESHOLD_RULES,
  CloudBillingBudget,
  readSpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { Knex } from 'knex';
import { createChannelStore } from '../store/ChannelStore';
import { createContactsStore } from '../store/ContactsStore';
import { applyMigrations } from '../store/migrations';
import { createOutboxStore, OutboxStore } from '../store/OutboxStore';
import { createSpendStore, SpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { createSimulatedBudgetsClient } from './budgetsClient';
import { runBudgetSync } from './budgetSyncJob';
import { createSimulatedNotificationChannelsClient } from './notificationChannelsClient';

const ACCOUNT = '000000-000000-000000';
const TOPIC = 'projects/demo-project-001/topics/spend-budgets';
const P = 'demo-project-001';
const OWN_NAME = `gcp-spend-protection ${P}`;
const T0 = new Date('2026-11-10T10:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const nameOf = (id: string) => `billingAccounts/${ACCOUNT}/budgets/${id}`;
const eur = (units: string) => ({
  specifiedAmount: { currencyCode: 'EUR', units, nanos: 0 },
});

describeWithPostgres('budgets the plugin did not create (#117)', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let store: SpendStore;
  let outbox: OutboxStore;
  let budgets: ReturnType<typeof createSimulatedBudgetsClient>;
  let audit: ReturnType<typeof createInMemoryAuditLog>;
  let clock = 0;

  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
    store = createSpendStore(knex);
    outbox = createOutboxStore(knex);
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    await knex('spend_budget_sync').del();
    await knex('spend_project_policies').del();
    await knex('spend_alert_contacts').del();
    if (await knex.schema.hasTable('spend_budget_creations')) {
      await knex('spend_budget_creations').del();
    }
    budgets = createSimulatedBudgetsClient();
    audit = createInMemoryAuditLog();
    clock = 0;
  });

  async function save(threshold: number) {
    clock += 60;
    const current = await store.getPolicy(P);
    await store.upsertPolicy({
      projectId: P,
      environment: 'env-a',
      monthlyThreshold: threshold,
      currency: 'EUR',
      capMode: 'SOFT',
      hardCapMarginPct: null,
      enforcementProvider: null,
      pacingEnabled: true,
      pacingConfig: null,
      budgetResourceName: current?.budgetResourceName ?? null,
      updatedBy: 'owner@example.com',
      updatedAt: at(clock),
    });
    await outbox.queueBudgetSync(P, at(clock));
  }

  async function run(
    over: { mode?: string; adopt?: string; later?: number } = {},
  ) {
    const read = readSpendProtectionConfig({
      mode: over.mode ?? 'active',
      currency: 'EUR',
      billingAccountId: ACCOUNT,
      pubsub: { topic: TOPIC },
      ...(over.adopt
        ? { budgets: { adopt: [{ projectId: P, budget: over.adopt }] } }
        : {}),
    });
    if (!read.configured || read.issues.length) {
      throw new Error(JSON.stringify(read));
    }
    clock += over.later ?? 1;
    const now = at(clock);
    return runBudgetSync({
      store,
      outbox,
      budgets,
      contacts: createContactsStore(knex),
      channels: createSimulatedNotificationChannelsClient(),
      channelRecords: createChannelStore(knex),
      installationUrl: 'https://portal.example.com',
      gitops: createSimulatedGitOpsProvider(),
      audit,
      config: read.config,
      coreShadowMode: false,
      lookupProject: async () => undefined,
      logger: mockServices.logger.mock(),
      now: () => now,
    });
  }

  /** A hand-made budget: its own name, thresholds with a forecast, a channel. */
  function hand(id: string, over: Partial<CloudBillingBudget> = {}) {
    const budget: CloudBillingBudget = {
      name: nameOf(id),
      etag: `hand-${id}`,
      displayName: `Team budget ${id}`,
      budgetFilter: {
        projects: [`projects/${P}`],
        calendarPeriod: 'MONTH',
        creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
      },
      amount: eur('42'),
      thresholdRules: [
        { thresholdPercent: 0.8, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 1.2, spendBasis: 'FORECASTED_SPEND' },
      ],
      notificationsRule: {
        monitoringNotificationChannels: [
          `projects/${P}/notificationChannels/9`,
        ],
        enableProjectLevelRecipients: true,
      },
      ...over,
    };
    budgets.budgets.set(budget.name!, budget);
    return JSON.parse(JSON.stringify(budget)) as CloudBillingBudget;
  }
  const read = (id: string) => budgets.budgets.get(nameOf(id))!;
  const state = async () => (await outbox.budgetSyncStates([P]))[0];
  const recorded = async () => (await store.getPolicy(P))?.budgetResourceName;
  const writes = () => budgets.calls.filter(c => /^(create|patch)/.test(c));

  it('a budget of the plugin display name it did not create is not taken over: nothing is written, and why', async () => {
    const before = hand('theirs', { displayName: OWN_NAME });
    await save(500);
    expect(await run()).toMatchObject({ failed: 1 });
    expect(writes()).toEqual([]);
    expect(read('theirs')).toEqual(before);
    expect(await recorded()).toBeNull();
    expect((await state()).lastError).toContain('theirs');
    expect((await state()).lastError).toContain('budgets.adopt');
  });

  it('names budgets by their real ids, in full: neither redacted nor cut', async () => {
    const ids = [
      '01234567-89ab-4cde-8f01-23456789abcd',
      '11111111-2222-4333-8444-555555555555',
    ];
    ids.forEach(id => hand(id, { displayName: OWN_NAME }));
    await save(500);
    await run();
    const { lastError } = await state();
    for (const part of [...ids, 'Nothing is written']) {
      expect(lastError).toContain(part);
    }
  });

  it('several budgets of that name are all named, none written', async () => {
    hand('one', { displayName: OWN_NAME });
    hand('two', { displayName: OWN_NAME });
    await save(500);
    await run();
    expect(writes()).toEqual([]);
    expect((await state()).lastError).toMatch(/one.*two/);
  });

  it('adopting a configured budget writes its amount and the missing topic, and keeps the rest', async () => {
    const before = hand('theirs');
    await save(500);
    expect(await run({ adopt: nameOf('theirs') })).toMatchObject({
      synced: 1,
    });
    expect(writes()).toEqual([`patch ${nameOf('theirs')}`]);
    expect(budgets.masks).toEqual([['amount', 'notificationsRule']]);
    expect({ ...read('theirs'), etag: before.etag }).toEqual({
      ...before,
      amount: eur('500'),
      notificationsRule: {
        ...before.notificationsRule,
        pubsubTopic: TOPIC,
        schemaVersion: '1.0',
      },
    });
    expect(await recorded()).toBe(nameOf('theirs'));
  });

  it('after adoption, hand changes to name and thresholds stay; the saved amount wins, and the audit shows it', async () => {
    hand('theirs', {
      notificationsRule: { pubsubTopic: TOPIC, schemaVersion: '1.0' },
    });
    await save(500);
    await run({ adopt: nameOf('theirs') });
    expect(budgets.masks).toEqual([['amount']]);
    Object.assign(read('theirs'), {
      displayName: 'Renamed by hand',
      thresholdRules: [{ thresholdPercent: 1, spendBasis: 'CURRENT_SPEND' }],
      amount: eur('900'),
    });
    await save(600);
    await run({ adopt: nameOf('theirs') });
    expect(read('theirs')).toMatchObject({
      displayName: 'Renamed by hand',
      thresholdRules: [{ thresholdPercent: 1 }],
      amount: eur('600'),
    });
    expect(JSON.stringify(audit.entries)).toContain('900 EUR → 600 EUR');
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a service filter', { services: ['services/0000'] }, 'services'],
    ['a label filter', { labels: { team: ['a'] } }, 'labels'],
    ['subaccounts', { subaccounts: ['billingAccounts/1'] }, 'subaccounts'],
    ['folders', { resourceAncestors: ['folders/1'] }, 'resourceAncestors'],
    [
      'a custom period',
      { calendarPeriod: undefined, customPeriod: { startDate: {} } },
      'customPeriod',
    ],
    ['a quarter', { calendarPeriod: 'QUARTER' }, 'calendarPeriod'],
    [
      'other credits',
      { creditTypesTreatment: 'EXCLUDE_ALL_CREDITS' },
      'creditTypesTreatment',
    ],
  ])('a budget with %s is not adopted, and why', async (_, filter, word) => {
    const before = hand('scoped');
    Object.assign(read('scoped').budgetFilter, filter);
    const stored = JSON.stringify(read('scoped'));
    await save(500);
    expect(await run({ adopt: nameOf('scoped') })).toMatchObject({
      failed: 1,
    });
    expect(writes()).toEqual([]);
    expect(JSON.stringify(read('scoped'))).toBe(stored);
    expect(before).toBeDefined();
    expect(await recorded()).toBeNull();
    expect((await state()).lastError).toContain(word);
  });

  it.each<[string, Partial<CloudBillingBudget>, string]>([
    ['a spend cap', { spendCap: {} }, 'spend cap'],
    [
      'another topic',
      { notificationsRule: { pubsubTopic: 'projects/x/topics/theirs' } },
      'topic',
    ],
    [
      'another currency',
      {
        amount: {
          specifiedAmount: { currencyCode: 'USD', units: '1', nanos: 0 },
        },
      },
      'USD',
    ],
    [
      'two projects',
      {
        budgetFilter: {
          projects: [`projects/${P}`, 'projects/demo-project-003'],
        },
      },
      'exactly',
    ],
  ])('a budget with %s is not adopted', async (_, over, word) => {
    const before = hand('no', over);
    await save(500);
    await run({ adopt: nameOf('no') });
    expect(writes()).toEqual([]);
    expect(read('no')).toEqual(before);
    expect((await state()).lastError).toContain(word);
  });

  it('a spend cap budget of the plugin display name keeps its cap amount', async () => {
    const before = hand('cap', { displayName: OWN_NAME, spendCap: {} });
    await save(500);
    await run();
    expect(writes()).toEqual([]);
    expect(read('cap')).toEqual(before);
  });

  it('a spend cap set later on the own budget: never written again', async () => {
    await save(500);
    await run();
    const [own] = [...budgets.budgets.values()];
    own.spendCap = {};
    await save(600);
    expect(await run()).toMatchObject({ failed: 1 });
    expect(writes()).toHaveLength(1);
    expect((await state()).lastError).toContain('spend cap');
  });

  it('a service filter added by hand to the own budget: kept, amount not written, and said', async () => {
    await save(500);
    await run();
    const [own] = [...budgets.budgets.values()];
    own.budgetFilter.services = ['services/0000'];
    await save(600);
    expect(await run()).toMatchObject({ failed: 1 });
    expect(own.amount).toEqual(eur('500'));
    expect(writes()).toHaveLength(1);
    expect((await state()).lastError).toContain('services');
  });

  it('the own budget gets its thresholds back, with a mask that leaves the filter alone', async () => {
    await save(500);
    await run();
    const [name] = [...budgets.budgets.keys()];
    budgets.budgets.get(name)!.thresholdRules = [];
    await save(500);
    await run();
    expect(budgets.masks).toEqual([['thresholdRules']]);
    expect(budgets.budgets.get(name)!.thresholdRules).toEqual(
      BUDGET_THRESHOLD_RULES,
    );
  });

  it('a configured budget that does not exist: nothing is created', async () => {
    await save(500);
    expect(await run({ adopt: nameOf('gone') })).toMatchObject({ failed: 1 });
    expect(writes()).toEqual([]);
    expect((await state()).lastError).toContain('gone');
  });

  it('a configured budget while the project has one already: neither is written', async () => {
    await save(500);
    await run();
    const own = await recorded();
    hand('theirs');
    await save(600);
    expect(await run({ adopt: nameOf('theirs') })).toMatchObject({
      failed: 1,
    });
    expect(writes()).toHaveLength(1);
    expect(await recorded()).toBe(own);
  });

  it('a create whose answer was lost is found again, and no second budget is made', async () => {
    await save(500);
    const create = budgets.create.bind(budgets);
    budgets.create = async (a, b) => {
      await create(a, b);
      throw new Error('socket hang up');
    };
    await run();
    budgets.create = create;
    await save(600);
    expect(await run()).toMatchObject({ synced: 1 });
    expect(budgets.budgets.size).toBe(1);
    const [own] = [...budgets.budgets.values()];
    expect(own.amount).toEqual(eur('600'));
    // Recorded as the plugin's own from then on: a later hand change is restored.
    own.thresholdRules = [];
    await save(600);
    await run();
    expect([...budgets.budgets.values()][0].thresholdRules).toEqual(
      BUDGET_THRESHOLD_RULES,
    );
  });

  it('another topic set by hand after adoption stays; the amount is written and the loss of notifications said', async () => {
    hand('theirs');
    await save(500);
    await run({ adopt: nameOf('theirs') });
    const theirs = 'projects/demo-project-001/topics/theirs';
    read('theirs').notificationsRule!.pubsubTopic = theirs;
    await save(600);
    await run({ mode: 'shadow', adopt: nameOf('theirs') });
    expect((await state()).lastError).toContain('no notification');
    expect(await run({ adopt: nameOf('theirs') })).toMatchObject({
      failed: 1,
    });
    expect(read('theirs').notificationsRule?.pubsubTopic).toBe(theirs);
    expect(read('theirs').amount).toEqual(eur('600'));
    expect((await state()).lastError).toContain('no notification');
  });

  describe('shadow mode lists what the first live write would do', () => {
    it('an adoption: each change and what is kept, without writing or recording', async () => {
      const before = hand('theirs');
      await save(500);
      expect(
        await run({ mode: 'shadow', adopt: nameOf('theirs') }),
      ).toMatchObject({ shadow: 1 });
      expect(writes()).toEqual([]);
      expect(read('theirs')).toEqual(before);
      expect(await recorded()).toBeNull();
      const s = await state();
      expect(s.status).toBe('SHADOW');
      for (const part of [
        'theirs',
        '42 EUR → 500 EUR',
        'adds the Pub/Sub topic',
        'kept',
        '80 %',
        '120 % forecast',
        '1 notification channel',
      ]) {
        expect(s.lastError).toContain(part);
      }
      expect(JSON.stringify(audit.entries)).toContain('42 EUR → 500 EUR');
    });

    it('a creation, naming the budgets of the project that stay untouched', async () => {
      hand('other');
      await save(500);
      await run({ mode: 'shadow' });
      expect((await state()).lastError).toMatch(/create.*other/);
      expect(writes()).toEqual([]);
    });

    it('a refusal', async () => {
      hand('theirs', { displayName: OWN_NAME });
      await save(500);
      expect(await run({ mode: 'shadow' })).toMatchObject({ failed: 1 });
      expect((await state()).lastError).toContain('budgets.adopt');
    });

    it('is listed again a day later, with the budgets and configuration of that day', async () => {
      hand('theirs');
      await save(500);
      await run({ mode: 'shadow' });
      expect((await state()).lastError).toContain('create');
      await run({ mode: 'shadow', adopt: nameOf('theirs'), later: 25 * 60 });
      expect((await state()).lastError).toContain('42 EUR → 500 EUR');
    });
  });
});
