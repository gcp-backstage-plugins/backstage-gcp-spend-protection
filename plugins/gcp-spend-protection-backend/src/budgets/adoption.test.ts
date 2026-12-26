/** Issue #117: what the job may do with a budget it did not create, on PostgreSQL 16. */
import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
  createSimulatedNotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  BUDGET_THRESHOLD_RULES,
  buildSpendCapBudget,
  SPEND_CAP_SERVICES,
  spendCapDisplayName,
  CloudBillingBudget,
  readSpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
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
import { installationOf } from './contactChannels';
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
  let mail: ReturnType<typeof createSimulatedNotificationProvider>;
  let clock = 0;
  let logger = mockServices.logger.mock();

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
    mail = createSimulatedNotificationProvider();
    logger = mockServices.logger.mock();
    if (await knex.schema.hasTable('spend_state')) {
      await knex('spend_state').del();
    }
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

  interface RunOptions {
    mode?: string;
    adopt?: string;
    later?: number;
    /** `gcpSpendProtection.budgets`, over `adopt`. */
    budgetsConfig?: Record<string, unknown>;
    lookup?: () => Promise<{ projectNumber?: string } | undefined>;
    url?: string;
    simulated?: boolean;
    /** Alert contacts on, with these channels kept from one run to the next. */
    channels?: ReturnType<typeof createSimulatedNotificationChannelsClient>;
    gitops?: boolean;
  }

  async function run(over: RunOptions = {}) {
    const read = readSpendProtectionConfig({
      mode: over.mode ?? 'active',
      ...(over.gitops
        ? { mutationMode: 'gitops', gitops: { repository: 'platform/budgets' } }
        : {}),
      currency: 'EUR',
      billingAccountId: ACCOUNT,
      notifications: { finopsRecipients: ['finops@example.com'] },
      pubsub: { topic: TOPIC },
      ...(over.channels
        ? {
            alerts: {
              contacts: {
                channelProject: 'demo-project-006',
                allowedDomains: ['example.com'],
              },
            },
          }
        : {}),
      budgets: {
        ...(over.adopt
          ? { adopt: [{ projectId: P, budget: over.adopt }] }
          : {}),
        ...over.budgetsConfig,
      },
    });
    if (!read.configured || read.issues.some(i => i.fatal)) {
      throw new Error(JSON.stringify(read));
    }
    clock += over.later ?? 1;
    const now = at(clock);
    return runBudgetSync({
      store,
      outbox,
      budgets,
      contacts: createContactsStore(knex),
      channels: over.channels ?? createSimulatedNotificationChannelsClient(),
      channelRecords: createChannelStore(knex),
      installationUrl: over.url ?? 'https://portal.example.com',
      simulatedClients: over.simulated ?? false,
      gitops: createSimulatedGitOpsProvider(),
      audit,
      config: read.config,
      notifications: mail,
      coreShadowMode: false,
      lookupProject: over.lookup ?? (async () => undefined),
      logger,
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

  it('a budget of the plugin display name it did not create is not taken over, and no second one is made', async () => {
    const before = hand('theirs', { displayName: OWN_NAME });
    await save(500);
    expect(await run()).toMatchObject({ failed: 1 });
    expect(writes()).toEqual([]);
    expect(read('theirs')).toEqual(before);
    expect(await recorded()).toBeNull();
    for (const part of ['theirs', 'budgets.adopt', 'budgets.allowSecond']) {
      expect((await state()).lastError).toContain(part);
    }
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
    for (const part of [...ids, 'No second budget is made']) {
      expect(lastError).toContain(part);
    }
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
    expect(await recorded()).toBeNull();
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
      await run({ mode: 'shadow', budgetsConfig: { allowSecond: [P] } });
      expect((await state()).lastError).toMatch(/create.*other/);
      expect(writes()).toEqual([]);
    });

    it('a refusal', async () => {
      await save(500);
      expect(
        await run({ mode: 'shadow', adopt: nameOf('gone') }),
      ).toMatchObject({ failed: 1 });
      expect((await state()).lastError).toContain('does not exist');
    });

    it('is listed again a day later, with the budgets and configuration of that day', async () => {
      await save(500);
      await run({ mode: 'shadow' });
      expect((await state()).lastError).toContain('create');
      hand('theirs');
      await run({ mode: 'shadow', adopt: nameOf('theirs'), later: 25 * 60 });
      expect((await state()).lastError).toContain('42 EUR → 500 EUR');
    });
  });

  const NUMBER = '123456789012';
  const numbered = async () => ({ projectNumber: NUMBER });
  const inventoryDown = async (): Promise<undefined> => {
    throw new Error('inventory unavailable');
  };
  /** The API reports the filter by project number. */
  function byNumber() {
    budgets.projectNumbers.set(P, NUMBER);
  }
  const creations = () => budgets.calls.filter(c => c.startsWith('create'));

  describe('a project number gcp-core cannot give is unknown, never "not ours"', () => {
    it.each<[string, () => Promise<undefined>]>([
      ['a project the inventory does not list', async () => undefined],
      ['an inventory that fails', inventoryDown],
    ])('%s: the recorded budget stays the one written', async (_, lookup) => {
      byNumber();
      await save(500);
      await run({ lookup: numbered });
      const own = await recorded();
      await save(600);
      expect(await run({ lookup })).toMatchObject({ synced: 1 });
      expect(creations()).toHaveLength(1);
      expect(await recorded()).toBe(own);
      expect(budgets.budgets.get(own!)!.amount).toEqual(eur('600'));
    });

    it('a number-filtered budget the listing does not confirm: nothing created or written, said, and repaired once the number is there', async () => {
      // No project number mapping in the listing: nothing vouches for the filter.
      await save(500);
      await run({ lookup: numbered });
      const own = await recorded();
      await save(600);
      expect(await run()).toMatchObject({ failed: 1 });
      expect(writes()).toHaveLength(1);
      expect(await recorded()).toBe(own);
      expect((await state()).lastError).toContain('project number');
      expect((await state()).lastError).toContain('cannot tell yet');
      expect(await run({ lookup: numbered, later: 24 * 60 })).toMatchObject({
        synced: 1,
      });
      expect(budgets.budgets.get(own!)!.amount).toEqual(eur('600'));
    });

    it('an adopted budget keeps being written once its entry is gone and the number unknown', async () => {
      byNumber();
      hand('theirs', {
        budgetFilter: {
          projects: [`projects/${NUMBER}`],
          calendarPeriod: 'MONTH',
        },
      });
      await save(500);
      await run({ adopt: nameOf('theirs'), lookup: numbered });
      await save(600);
      expect(await run()).toMatchObject({ synced: 1 });
      expect(creations()).toEqual([]);
      expect(read('theirs').amount).toEqual(eur('600'));
    });

    it('a failed inventory: no budget is created until it answers', async () => {
      await save(500);
      expect(await run({ lookup: inventoryDown })).toMatchObject({ failed: 1 });
      expect(writes()).toEqual([]);
      expect((await state()).lastError).toContain('gcp-core');
      expect(await run({ lookup: numbered, later: 24 * 60 })).toMatchObject({
        synced: 1,
      });
      expect(creations()).toHaveLength(1);
    });
  });

  describe('a project that already has a budget under another name', () => {
    it.each<[string, Record<string, unknown>]>([
      ['nothing about it', {}],
      // For a recorded budget without proof; it changes nothing for one the plugin never recorded.
      ['allowSecond', { allowSecond: [P] }],
    ])(
      'with %s in the configuration: the plugin makes its own',
      async (_, budgetsConfig) => {
        const before = hand('other');
        await save(500);
        expect(await run({ budgetsConfig })).toMatchObject({ synced: 1 });
        expect(creations()).toHaveLength(1);
        expect(read('other')).toEqual(before);
      },
    );
  });

  it('a bad budgets configuration stops every budget write, and says where', async () => {
    await save(500);
    expect(
      await run({ budgetsConfig: { adpot: [], allowSecond: [P] } }),
    ).toMatchObject({ failed: 1 });
    expect(budgets.calls).toEqual([]);
    expect((await state()).lastError).toContain('CONFIG_INVALID');
    expect((await state()).lastError).toContain('adpot');
  });

  it('with simulated Google clients the shadow list, and a refusal, say they come from the simulator', async () => {
    await save(500);
    await run({ mode: 'shadow', simulated: true });
    expect((await state()).lastError).toMatch(
      /simulator.*go-live would create/,
    );
    await save(500);
    await run({ mode: 'shadow', simulated: true, adopt: nameOf('gone') });
    expect((await state()).lastError).toMatch(/simulator.*does not exist/);
  });

  it('a shadow refusal has its audit row', async () => {
    await save(500);
    await run({ mode: 'shadow', adopt: nameOf('gone') });
    expect(audit.entries).toContainEqual(
      expect.objectContaining({
        action: 'budget.sync',
        dryRun: true,
        details: expect.objectContaining({ outcome: 'refused' }),
      }),
    );
  });

  describe('a recorded budget is written only with proof of where it comes from', () => {
    /** Nothing is written and no second budget is made: the project waits for a choice. */
    async function waits(name: string, over: RunOptions = {}) {
      const before = budgets.calls.filter(c =>
        /^(create|patch)/.test(c),
      ).length;
      await save(600);
      expect(await run(over)).toMatchObject({ failed: 1 });
      expect(writes()).toHaveLength(before);
      expect(await recorded()).toBe(name);
      const { lastError } = await state();
      for (const part of [
        'no second budget',
        'budgets.adopt',
        'budgets.allowSecond',
      ]) {
        expect(lastError).toContain(part);
      }
    }

    it('a copy of the database served elsewhere writes nothing of the original', async () => {
      await save(500);
      await run();
      await waits((await recorded())!, { url: 'https://copy.example.com' });
    });

    it('a budget recorded from a gitops notification, then mutationMode api', async () => {
      hand('tied', { displayName: OWN_NAME });
      await save(500);
      await store.setBudgetResource(P, nameOf('tied'), null);
      await waits(nameOf('tied'));
    });

    it.each(['active', 'shadow'])(
      '%s: allowSecond is the other choice, a second budget of the plugin next to it',
      async mode => {
        const before = hand('tied');
        await save(500);
        await store.setBudgetResource(P, nameOf('tied'), null);
        const budgetsConfig = { allowSecond: [P] };
        await run({ mode, budgetsConfig });
        expect(read('tied')).toEqual(before);
        expect(creations()).toHaveLength(mode === 'active' ? 1 : 0);
        expect((await state()).lastError).toContain('two budgets');
      },
    );

    it('naming it in budgets.adopt is the proof: kept once the entry is gone', async () => {
      hand('tied');
      await save(500);
      await store.setBudgetResource(P, nameOf('tied'), null);
      expect(await run({ adopt: nameOf('tied') })).toMatchObject({ synced: 1 });
      await save(700);
      expect(await run()).toMatchObject({ synced: 1 });
      expect(read('tied').amount).toEqual(eur('700'));
      expect(read('tied').displayName).toBe('Team budget tied');
    });
  });

  describe('refusals before anything is recorded', () => {
    it('a configured budget of another billing account', async () => {
      await save(500);
      await run({ adopt: 'billingAccounts/111111-111111-111111/budgets/far' });
      expect((await state()).lastError).toContain('billing account');
      expect(writes()).toEqual([]);
      expect(await recorded()).toBeNull();
    });

    it('the recorded budget named by budgets.adopt and now tracking more than the project', async () => {
      hand('theirs');
      await save(500);
      await run({ adopt: nameOf('theirs') });
      read('theirs').budgetFilter.projects.push('projects/demo-project-003');
      await save(600);
      expect(await run({ adopt: nameOf('theirs') })).toMatchObject({
        failed: 1,
      });
      expect((await state()).lastError).toContain('exactly this project');
      expect(writes()).toHaveLength(1);
    });

    it('adopting a number-filtered budget without the number: the listing of the project vouches', async () => {
      byNumber();
      hand('theirs', {
        budgetFilter: { projects: [`projects/${NUMBER}`] },
      });
      await save(500);
      expect(await run({ adopt: nameOf('theirs') })).toMatchObject({
        synced: 1,
      });
    });
  });

  describe('the every-run repair of the alert recipients (#112) never writes on a budget not the plugin\u2019s', () => {
    const contacts = () =>
      createContactsStore(knex).setEmails(
        P,
        ['ana@example.com'],
        'owner@example.com',
        at(clock),
      );

    it.each<[string, () => Promise<void>]>([
      [
        'recorded without proof',
        async () => {
          hand('theirs');
          await store.setBudgetResource(P, nameOf('theirs'), null);
        },
      ],
      [
        'recorded, and tracking more than the project',
        async () => {
          hand('theirs', {
            budgetFilter: {
              projects: [`projects/${P}`, 'projects/demo-project-003'],
            },
          });
          await store.setBudgetResource(P, nameOf('theirs'), null);
        },
      ],
    ])('%s', async (_, given) => {
      await knex('spend_alert_channels').del();
      const channels = createSimulatedNotificationChannelsClient();
      await save(500);
      await given();
      await contacts();
      const before = JSON.stringify(read('theirs'));
      await run({ channels });
      await run({ channels, later: 24 * 60 });
      expect(writes().filter(c => c.includes('theirs'))).toEqual([]);
      expect(JSON.stringify(read('theirs'))).toBe(before);
    });

    it('a budget the configuration adopts gets its link back after a console change', async () => {
      await knex('spend_alert_channels').del();
      const channels = createSimulatedNotificationChannelsClient();
      hand('theirs');
      await save(500);
      await contacts();
      await run({ channels, adopt: nameOf('theirs') });
      read('theirs').notificationsRule!.monitoringNotificationChannels = [];
      expect(await run({ channels, adopt: nameOf('theirs') })).toMatchObject({
        synced: 1,
      });
      expect(
        read('theirs').notificationsRule?.monitoringNotificationChannels,
      ).toHaveLength(1);
    });
  });

  describe('default recipients turned off by someone else (#112, #117)', () => {
    const HOST = 'projects/demo-project-006/notificationChannels';
    const TEAM = `${HOST}/team`;
    /** A channel of a project the plugin does not list: it may well work. */
    const ELSEWHERE = 'projects/demo-project-005/notificationChannels/77';
    let channels: ReturnType<typeof createSimulatedNotificationChannelsClient>;

    beforeEach(async () => {
      await knex('spend_alert_channels').del();
      channels = createSimulatedNotificationChannelsClient();
    });
    const team = (enabled: boolean) =>
      channels.channels.set(TEAM, {
        name: TEAM,
        type: 'email',
        labels: { email_address: 'team@example.com' },
        enabled,
      });
    const recipients = (emails: string[], disableDefaults = false) =>
      createContactsStore(knex).setEmails(
        P,
        emails,
        'owner@example.com',
        at(clock),
        { disableDefaults },
      );
    const rule = (id: string) => read(id).notificationsRule!;
    const sync = (adopt?: string) => run({ channels, adopt, later: 24 * 60 });

    /** An adopted budget, synced once; then someone turns its defaults off and leaves `left` on it. */
    async function adoptedThenTurnedOff(left: string[]) {
      hand('theirs');
      await save(500);
      await recipients([]);
      await sync(nameOf('theirs'));
      read('theirs').notificationsRule = {
        pubsubTopic: TOPIC,
        disableDefaultIamRecipients: true,
        monitoringNotificationChannels: left,
      };
      await save(500);
    }

    it.each<[string, string[]]>([
      ['a channel of another project', [ELSEWHERE]],
      ['a disabled channel', [TEAM]],
      ['no channel', []],
    ])(
      'on an adopted budget with %s they stay off: the state says it and asks',
      async (_, left) => {
        team(false);
        await adoptedThenTurnedOff(left);
        expect(await sync(nameOf('theirs'))).toMatchObject({ failed: 1 });
        await sync(nameOf('theirs'));
        expect(rule('theirs').disableDefaultIamRecipients).toBe(true);
        expect((await state()).lastError).toContain('turned off outside');
        expect((await state()).lastError).toContain('console');
      },
    );

    it('turned off by others and asked off here too: still not the plugin\u2019s to turn back on', async () => {
      team(true);
      await adoptedThenTurnedOff([TEAM]);
      await recipients(['ana@example.com'], true);
      await save(500);
      await sync(nameOf('theirs'));
      channels.channels.clear();
      channels.create = async () => {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'quota');
      };
      await sync(nameOf('theirs'));
      expect(rule('theirs').disableDefaultIamRecipients).toBe(true);
    });

    it('found by the check of every run, it is said once and then backs off, never turned back on', async () => {
      hand('theirs');
      await save(500);
      await recipients(['ana@example.com']);
      await sync(nameOf('theirs'));
      rule('theirs').disableDefaultIamRecipients = true;
      rule('theirs').enableProjectLevelRecipients = false;
      // Only channels the plugin sees: what keeps it from turning them back on is the adoption alone.
      rule('theirs').monitoringNotificationChannels = rule(
        'theirs',
      ).monitoringNotificationChannels!.filter(c => c.startsWith(HOST));
      for (const c of channels.channels.values()) c.enabled = false;
      await run({ channels, adopt: nameOf('theirs') });
      expect((await state()).lastError).toContain('turned off outside');
      const patches = writes().length;
      // Not queued anew while it is waiting for its retry.
      expect(await run({ channels, adopt: nameOf('theirs') })).toMatchObject({
        synced: 0,
        failed: 0,
      });
      expect(writes()).toHaveLength(patches);
      expect(rule('theirs').disableDefaultIamRecipients).toBe(true);
    });

    it('turned off by the plugin on an adopted budget, they come back when nothing works', async () => {
      hand('theirs');
      await save(500);
      await recipients(['ana@example.com'], true);
      await sync(nameOf('theirs'));
      expect(rule('theirs').disableDefaultIamRecipients).toBe(true);
      for (const c of channels.channels.values()) c.enabled = false;
      await sync(nameOf('theirs'));
      expect(rule('theirs').disableDefaultIamRecipients).toBe(false);
    });

    async function ownTurnedOff(left: string[]) {
      await save(500);
      await recipients([]);
      await sync();
      const [own] = [...budgets.budgets.values()];
      own.notificationsRule = {
        ...own.notificationsRule,
        disableDefaultIamRecipients: true,
        monitoringNotificationChannels: left,
      };
      await save(500);
      return own;
    }

    it('on the plugin\u2019s own budget, a channel it cannot see is unknown, not none: left off, and said', async () => {
      const own = await ownTurnedOff([ELSEWHERE]);
      await sync();
      await sync();
      expect(
        budgets.budgets.get(own.name!)!.notificationsRule!
          .disableDefaultIamRecipients,
      ).toBe(true);
      expect((await state()).lastError).toContain('turned off outside');
    });

    it.each<[string, string[]]>([
      ['every channel seen and none working', [TEAM]],
      ['no channel', []],
    ])(
      'on the plugin\u2019s own budget with %s, they come back',
      async (_, left) => {
        team(false);
        const own = await ownTurnedOff(left);
        await sync();
        expect(
          budgets.budgets.get(own.name!)!.notificationsRule!
            .disableDefaultIamRecipients,
        ).toBe(false);
      },
    );
  });

  describe('only a budget doing the same job blocks the creation: this project alone, its whole spend', () => {
    /** The API may list a budget over the whole billing account for every project (not documented). */
    function listsTheGlobalOne(budget: CloudBillingBudget) {
      const list = budgets.listForScope.bind(budgets);
      budgets.listForScope = async (account, scope) => [
        ...(await list(account, scope)),
        budget,
      ];
    }

    it.each<[string, () => void]>([
      [
        'over several projects',
        () => {
          hand('beside', {
            budgetFilter: {
              projects: [`projects/${P}`, 'projects/demo-project-003'],
            },
          });
        },
      ],
      [
        'on some services (a spend cap)',
        () => {
          hand('beside', {
            spendCap: {},
            budgetFilter: {
              projects: [`projects/${P}`],
              services: ['services/0000'],
            },
          });
        },
      ],
      [
        'on some labels',
        () => {
          hand('beside', {
            budgetFilter: {
              projects: [`projects/${P}`],
              labels: { team: ['a'] },
            },
          });
        },
      ],
      [
        'over the whole billing account',
        () =>
          listsTheGlobalOne({
            name: nameOf('beside'),
            displayName: 'Everything',
            budgetFilter: {} as CloudBillingBudget['budgetFilter'],
            amount: eur('1'),
            thresholdRules: [],
          }),
      ],
    ])('one %s: the plugin makes its own and names it', async (_, given) => {
      given();
      await save(500);
      await run({ mode: 'shadow' });
      expect((await state()).lastError).toMatch(
        /would create.*alerts may also come from budget\(s\) beside/,
      );
      expect(await run()).toMatchObject({ synced: 1 });
      expect(creations()).toHaveLength(1);
      expect(await state()).toMatchObject({
        status: 'SYNCED',
        lastError: expect.stringContaining('also come from budget(s) beside'),
      });
      expect(audit.entries).toContainEqual(
        expect.objectContaining({
          dryRun: false,
          details: expect.objectContaining({ alsoAlerting: ['beside'] }),
        }),
      );
      // Still named once the plugin's budget is recorded.
      await save(600);
      await run();
      expect((await state()).lastError).toContain('beside');
    });

    it.each<[string, Partial<CloudBillingBudget>]>([
      ['with a spend cap', { spendCap: {} }],
      [
        'with another topic',
        { notificationsRule: { pubsubTopic: 'projects/x/topics/theirs' } },
      ],
      [
        'in another currency',
        {
          amount: {
            specifiedAmount: { currencyCode: 'USD', units: '1', nanos: 0 },
          },
        },
      ],
    ])(
      'one of the whole project %s does not block either, and counts as a second one',
      async (_, over) => {
        const before = hand('same', over);
        await save(500);
        await run();
        expect(creations()).toHaveLength(1);
        expect(read('same')).toEqual(before);
        expect((await state()).lastError).toContain('two budgets now send');
      },
    );

    it('a recorded spend cap budget without proof: the project waits, and adopt is not suggested', async () => {
      hand('cap', { spendCap: {} });
      await save(500);
      await store.setBudgetResource(P, nameOf('cap'), null);
      await run();
      expect(writes()).toEqual([]);
      const { lastError } = await state();
      expect(lastError).toContain('spend cap');
      expect(lastError).toContain('budgets.allowSecond');
      expect(lastError).not.toContain('budgets.adopt');
    });
  });

  describe('what is recorded of a budget does not follow the project to another one', () => {
    const HOST = 'projects/demo-project-006/notificationChannels';
    let channels: ReturnType<typeof createSimulatedNotificationChannelsClient>;
    const contacts = () => createContactsStore(knex).get(P);
    const sync = (adopt?: string) => run({ channels, adopt, later: 24 * 60 });

    beforeEach(async () => {
      await knex('spend_alert_channels').del();
      channels = createSimulatedNotificationChannelsClient();
    });

    async function ownWithDefaultsOff() {
      await save(500);
      await createContactsStore(knex).setEmails(
        P,
        ['ana@example.com'],
        'owner@example.com',
        at(clock),
        { disableDefaults: true },
      );
      await sync();
      expect((await contacts())!.defaultsOffChannels).toHaveLength(1);
      return (await recorded())!;
    }
    const theirsTurnedOff = () =>
      hand('theirs', {
        notificationsRule: {
          disableDefaultIamRecipients: true,
          monitoringNotificationChannels: [`${HOST}/gone`],
        },
      });

    it('an adopted budget whose defaults somebody turned off is not turned back on', async () => {
      const own = await ownWithDefaultsOff();
      budgets.remove(own);
      theirsTurnedOff();
      await createContactsStore(knex).setEmails(
        P,
        [],
        'owner@example.com',
        at(clock),
        { disableDefaults: false },
      );
      await save(600);
      await sync(nameOf('theirs'));
      expect(await recorded()).toBe(nameOf('theirs'));
      expect(
        read('theirs').notificationsRule!.disableDefaultIamRecipients,
      ).toBe(true);
      expect((await contacts())!.defaultsOffChannels).toBeNull();
      expect((await contacts())!.linkedChannels).toEqual([]);
    });

    it('a claim left by a create that failed is not carried to an adopted budget', async () => {
      await save(500);
      await createContactsStore(knex).setEmails(
        P,
        ['ana@example.com'],
        'owner@example.com',
        at(clock),
        { disableDefaults: true },
      );
      const create = budgets.create.bind(budgets);
      budgets.create = async () => {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'quota');
      };
      await sync();
      budgets.create = create;
      theirsTurnedOff();
      for (const c of channels.channels.values()) c.enabled = false;
      await sync(nameOf('theirs'));
      expect(
        read('theirs').notificationsRule!.disableDefaultIamRecipients,
      ).toBe(true);
    });

    it('a budget recreated after a deletion carries the records of the new one', async () => {
      const own = await ownWithDefaultsOff();
      budgets.remove(own);
      await save(600);
      await sync();
      const made = await recorded();
      expect(made).not.toBe(own);
      const c = (await contacts())!;
      expect(c.defaultsOffChannels).toHaveLength(1);
      expect(c.linkedChannels).toEqual(
        budgets.budgets.get(made!)!.notificationsRule!
          .monitoringNotificationChannels,
      );
    });

    it('records of the channels others put on the previous budget are cleared', async () => {
      await save(500);
      await createContactsStore(knex).recordSync(P, {});
      await createContactsStore(knex).setEmails(
        P,
        [],
        'owner@example.com',
        at(clock),
      );
      await store.setBudgetResource(P, nameOf('a'), null);
      await createContactsStore(knex).recordSync(P, {
        linkedChannels: [`${HOST}/1`],
        foreignChannels: 2,
        foreignChannelIds: ['2', '3'],
        defaultsOffChannels: [`${HOST}/1`],
      });
      await store.setBudgetResource(P, nameOf('b'), nameOf('a'));
      expect(await contacts()).toMatchObject({
        linkedChannels: [],
        foreignChannels: 0,
        foreignChannelIds: [],
        defaultsOffChannels: null,
      });
    });
  });

  const rows = async (action: string) =>
    audit.entries.filter(e => e.action === action);

  describe('a hand-made budget does not stop the plugin: it creates its own and warns (question 9)', () => {
    it.each<[string, Partial<CloudBillingBudget>]>([
      ['a budget doing the same job', {}],
      ['a spend cap budget', { spendCap: { inputState: 'CONFIGURED' } } as any],
    ])('%s is left as it is, next to the plugin budget', async (_n, over) => {
      const before = hand('theirs', over);
      await save(500);
      expect(await run()).toMatchObject({ synced: 1, failed: 0 });
      expect(read('theirs')).toEqual(before);
      expect(budgets.budgets.size).toBe(2);
      expect(await recorded()).not.toBe(nameOf('theirs'));
      const { status, lastError } = await state();
      expect(status).toBe('SYNCED');
      expect(lastError).toContain('two budgets now send alerts');
      expect(lastError).toContain('theirs');
    });

    it('says it once in the audit for one state, and again when the state changes', async () => {
      hand('theirs');
      await save(500);
      await run();
      await save(600);
      await run();
      expect(await rows('budget.two_budgets')).toHaveLength(1);
      hand('more');
      await save(700);
      await run();
      expect(await rows('budget.two_budgets')).toHaveLength(2);
      expect((await state()).lastError).toContain('3 budgets now send alerts');
    });

    it('says it in the shadow run, before anything is written', async () => {
      hand('theirs');
      await save(500);
      await run({ mode: 'shadow' });
      expect(writes()).toEqual([]);
      expect((await state()).lastError).toContain('would create');
      expect((await state()).lastError).toContain('two budgets');
      expect(await rows('budget.two_budgets')).toMatchObject([
        { dryRun: true },
      ]);
    });
  });

  describe('an amount changed by hand in Google is not overwritten (question 10)', () => {
    const own = async () => budgets.budgets.get((await recorded())!)!;
    const byHand = async (units: string) => {
      (await own()).amount = eur(units);
    };
    const difference = async () => (await store.getPolicy(P))?.googleAmount;

    async function managed(adopted: boolean) {
      if (adopted) hand('theirs');
      const over = adopted ? { adopt: nameOf('theirs') } : {};
      await save(500);
      await run(over);
      expect((await own()).amount).toEqual(eur('500'));
      return over;
    }

    it.each([
      ['the plugin budget', false],
      ['an adopted budget', true],
    ])('on %s: kept, shown, audited and mailed once', async (_n, adopted) => {
      const over = await managed(adopted);
      await byHand('900');
      await run(over); // nothing saved: found by the run itself
      expect((await own()).amount).toEqual(eur('900'));
      expect(await difference()).toBe('900 EUR');
      await save(500);
      await run(over);
      expect((await own()).amount).toEqual(eur('900'));
      expect(await rows('budget.amount_difference')).toMatchObject([
        { details: { google: '900 EUR', backstage: 500 } },
      ]);
      expect(mail.outbox).toHaveLength(1);
      expect(mail.outbox[0].text).toContain('900 EUR');
      expect(mail.outbox[0].text).toContain('500 EUR');
    });

    it('a new amount saved in Backstage is written, and ends the difference', async () => {
      await managed(false);
      await byHand('900');
      await run();
      await save(600);
      await run();
      expect((await own()).amount).toEqual(eur('600'));
      expect(await difference()).toBeNull();
    });

    it('asked to put the amount back, the next sync writes it', async () => {
      await managed(false);
      await byHand('900');
      await run();
      await store.amountState(P, { written: null });
      await outbox.queueBudgetSync(P, at(clock));
      await run();
      expect((await own()).amount).toEqual(eur('500'));
      expect(await difference()).toBeNull();
    });

    it('a difference that went away by hand is forgotten', async () => {
      await managed(false);
      await byHand('900');
      await run();
      await byHand('500');
      await run();
      expect(await difference()).toBeNull();
    });

    it('the shadow run says that the amount is kept', async () => {
      await managed(false);
      await byHand('900');
      await save(500);
      await run({ mode: 'shadow' });
      expect((await state()).lastError).toContain('keeps the amount 900 EUR');
    });
  });

  describe('what must not slip through', () => {
    it('a creation whose answer was lost, then changed: no second budget while one of its name may be it', async () => {
      const create = budgets.create.bind(budgets);
      budgets.create = async (account, body) => {
        await create(account, body);
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'answer lost');
      };
      await save(500);
      await run();
      budgets.create = create;
      const [made] = [...budgets.budgets.values()];
      made.thresholdRules = [
        { thresholdPercent: 0.3, spendBasis: 'CURRENT_SPEND' },
      ];
      await save(500);
      expect(await run()).toMatchObject({ failed: 1 });
      expect(budgets.budgets.size).toBe(1);
      expect((await state()).lastError).toContain('may be its own');
    });

    it('an adoption interrupted after its record still writes the saved amount', async () => {
      // The saved amount was synced before: nothing but the adoption asks for it to be written.
      await save(500);
      await run();
      budgets.budgets.delete((await recorded())!);
      hand('theirs');
      const patch = budgets.patch.bind(budgets);
      budgets.patch = async () => {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'down');
      };
      await outbox.queueBudgetSync(P, at(clock));
      await run({ adopt: nameOf('theirs') });
      expect(await recorded()).toBe(nameOf('theirs'));
      budgets.patch = patch;
      await run({ adopt: nameOf('theirs'), later: 7 * 60 });
      expect(read('theirs').amount).toEqual(eur('500'));
    });

    it('a new amount not synced yet is no difference', async () => {
      await save(500);
      await run();
      await save(600);
      await run();
      expect(await rows('budget.amount_difference')).toEqual([]);
      expect(mail.outbox).toEqual([]);
    });

    it('the amount of a recorded budget without proof is not compared', async () => {
      hand('tied');
      await save(500);
      await store.setBudgetResource(P, nameOf('tied'), null);
      await run();
      await store.amountState(P, {
        written: { amount: 500, currency: 'EUR' },
      });
      await run();
      expect(await rows('budget.amount_difference')).toEqual([]);
      expect(await store.getPolicy(P)).toMatchObject({ googleAmount: null });
    });

    it('the shadow run does not announce a write of an amount it keeps', async () => {
      await save(500);
      await run();
      budgets.budgets.get((await recorded())!)!.amount = eur('900');
      await save(500);
      await run({ mode: 'shadow' });
      expect((await state()).lastError).not.toContain('900 EUR \u2192');
    });

    it('a change of currency asks for the amount to be written; a sync of an older save does not undo that', async () => {
      await save(500);
      await run();
      const before = (await store.getPolicy(P))!;
      expect(before.amountToWrite).toBe(false);
      await store.upsertPolicy({
        ...before,
        currency: 'USD',
        updatedAt: at(9000),
      });
      expect(await store.getPolicy(P)).toMatchObject({ amountToWrite: true });
      await store.amountState(P, {
        written: { amount: before.monthlyThreshold, currency: before.currency },
      });
      expect(await store.getPolicy(P)).toMatchObject({ amountToWrite: true });
    });
  });

  describe('no second budget beside one that may be the plugin own', () => {
    const channels = createSimulatedNotificationChannelsClient();
    const PLUGIN_CHANNEL = 'projects/demo-project-006/notificationChannels/77';

    it.each<[string, () => Partial<CloudBillingBudget>]>([
      ['its exact name', () => ({ displayName: OWN_NAME })],
      [
        'its name on only some labels',
        () => ({
          displayName: OWN_NAME,
          budgetFilter: {
            projects: [`projects/${P}`],
            labels: { team: ['a'] },
          },
        }),
      ],
    ])('a budget with %s waits, until a choice', async (_n, over) => {
      const before = hand('marked', over());
      await save(500);
      expect(await run()).toMatchObject({ failed: 1 });
      expect(writes()).toEqual([]);
      expect((await state()).lastError).toContain('may be its own');
      await save(500);
      expect(await run({ budgetsConfig: { allowSecond: [P] } })).toMatchObject({
        synced: 1,
      });
      expect(creations()).toHaveLength(1);
      expect(read('marked')).toEqual(before);
    });

    it('a budget linked to a channel the plugin created waits too', async () => {
      channels.listEmail = async () => [
        {
          name: PLUGIN_CHANNEL,
          type: 'email',
          userLabels: { managed_by: 'gcp-spend-protection' },
        },
      ];
      hand('marked', {
        notificationsRule: {
          monitoringNotificationChannels: [PLUGIN_CHANNEL],
        },
      });
      await save(500);
      expect(await run({ channels })).toMatchObject({ failed: 1 });
      expect(writes()).toEqual([]);
    });

    it('a budget linked to a channel somebody else made does not wait', async () => {
      channels.listEmail = async () => [
        { name: PLUGIN_CHANNEL, type: 'email' },
      ];
      hand('theirs', {
        notificationsRule: {
          monitoringNotificationChannels: [PLUGIN_CHANNEL],
        },
      });
      await save(500);
      expect(await run({ channels })).toMatchObject({ synced: 1 });
      expect(creations()).toHaveLength(1);
    });

    it('a creation whose answer was lost and is not listed yet is not made again for a day', async () => {
      const create = budgets.create.bind(budgets);
      budgets.create = async () => {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'answer lost');
      };
      await save(500);
      await run();
      budgets.create = create;
      await run({ later: 7 * 60 });
      expect(creations()).toHaveLength(0);
      expect((await state()).lastError).toContain('not listed');
      await run({ later: 25 * 60 });
      expect(creations()).toHaveLength(1);
    });

    it('a budget made by hand on the plugin topic gets the second budget and the warning (question 9)', async () => {
      const before = hand('theirs', {
        notificationsRule: { pubsubTopic: TOPIC },
      });
      await save(500);
      expect(await run()).toMatchObject({ synced: 1 });
      expect(creations()).toHaveLength(1);
      expect(await rows('budget.two_budgets')).toHaveLength(1);
      expect(read('theirs')).toEqual(before);
    });

    it('a wait for a choice is mailed to FinOps once, with adopt as a way out', async () => {
      const create = budgets.create.bind(budgets);
      budgets.create = async () => {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'answer lost');
      };
      await save(500);
      await run();
      budgets.create = create;
      await run({ later: 7 * 60 });
      await run({ later: 7 * 60 });
      expect(mail.outbox).toHaveLength(1);
      expect(mail.outbox[0].to).toEqual(['finops@example.com']);
      for (const part of [P, 'budgets.adopt', 'budgets.allowSecond']) {
        expect(mail.outbox[0].text).toContain(part);
      }
    });

    it('the wait of a recorded budget without proof is mailed', async () => {
      hand('tied');
      await save(500);
      await store.setBudgetResource(P, nameOf('tied'), null);
      await run();
      expect(mail.outbox).toHaveLength(1);
      expect(mail.outbox[0].text).toContain('budgets.adopt');
    });

    it.each(['active', 'shadow'])(
      'the wait beside a marked budget is mailed too, and again after it came back (%s)',
      async mode => {
        hand('marked', { displayName: OWN_NAME });
        await save(500);
        await run({ mode });
        await save(500);
        await run({ mode });
        expect(mail.outbox).toHaveLength(1);
        budgets.budgets.delete(nameOf('marked'));
        await save(500);
        await run({ mode });
        budgets.budgets.clear();
        await knex('spend_budget_creations').del();
        await knex('spend_project_policies').update({
          budget_resource_name: null,
        });
        hand('marked', { displayName: OWN_NAME });
        await save(500);
        await run({ mode });
        expect(mail.outbox).toHaveLength(2);
      },
    );

    it('a creation Google refused outright is tried again at the next sync', async () => {
      const create = budgets.create.bind(budgets);
      budgets.create = async () => {
        throw new GcpCoreError('FORBIDDEN', 'no permission');
      };
      await save(500);
      await run();
      budgets.create = create;
      await run({ later: 7 * 60 });
      expect(creations()).toHaveLength(1);
    });
  });

  describe('the amount: a save, a sync and a hand change', () => {
    const own = async () => budgets.budgets.get((await recorded())!)!;
    const policy = async () => (await store.getPolicy(P))!;

    it('450 then 400 before the sync leaves the amount changed in Google', async () => {
      await save(400);
      await run();
      (await own()).amount = eur('900');
      await save(450);
      await save(400);
      await run();
      expect((await own()).amount).toEqual(eur('900'));
      expect((await policy()).googleAmount).toBe('900 EUR');
    });

    it('once written, a later hand change is kept, also after a write of an existing budget', async () => {
      await save(500);
      await run();
      await save(600);
      await run();
      expect((await own()).amount).toEqual(eur('600'));
      (await own()).amount = eur('900');
      await save(600);
      await run();
      expect((await own()).amount).toEqual(eur('900'));
    });

    it('a budget made again writes the amount and forgets the difference', async () => {
      await save(500);
      await run();
      (await own()).amount = eur('900');
      await run();
      budgets.budgets.delete((await recorded())!);
      await save(600);
      await run();
      expect(await policy()).toMatchObject({
        googleAmount: null,
        amountToWrite: false,
      });
    });

    it.each(['create', 'patch'] as const)(
      'an amount saved while the sync is in its %s is written by the next one',
      async call => {
        if (call === 'patch') {
          await save(500);
          await run();
        }
        const real = (budgets[call] as any).bind(budgets);
        (budgets as any)[call] = async (...args: unknown[]) => {
          (budgets as any)[call] = real;
          const answer = await real(...args);
          await save(700);
          return answer;
        };
        await save(600);
        await run();
        expect((await policy()).amountToWrite).toBe(true);
        await run();
        expect((await own()).amount).toEqual(eur('700'));
      },
    );

    it('an amount saved while a difference is being noted is written, and no difference is shown', async () => {
      await save(500);
      await run();
      (await own()).amount = eur('900');
      const get = budgets.get.bind(budgets);
      budgets.get = async name => {
        budgets.get = get;
        const answer = await get(name);
        await save(700);
        return answer;
      };
      await save(500);
      await run();
      expect((await policy()).amountToWrite).toBe(true);
      await run();
      expect((await own()).amount).toEqual(eur('700'));
      expect((await policy()).googleAmount).toBeNull();
    });

    it('two budgets that went away are not audited as a state', async () => {
      hand('theirs');
      await save(500);
      await run();
      budgets.budgets.delete(nameOf('theirs'));
      await save(600);
      await run();
      expect(await rows('budget.two_budgets')).toHaveLength(1);
    });

    it.each<[string, () => Promise<RunOptions>]>([
      [
        'a copy of the database served elsewhere',
        async () => ({ url: 'https://copy.example.com' }),
      ],
      [
        'a budget with a spend cap',
        async () => {
          (await own()).spendCap = { inputState: 'CONFIGURED' } as any;
          return {};
        },
      ],
      ['mutationMode gitops', async () => ({ gitops: true })],
    ])('no amount is compared for %s', async (_n, given) => {
      await save(500);
      await run();
      const over = await given();
      (await own()).amount = eur('900');
      await run(over);
      expect(await rows('budget.amount_difference')).toEqual([]);
    });

    const told = async () =>
      (await rows('budget.two_budgets')).map(r => r.details);
    const warned = () =>
      logger.warn.mock.calls.filter(c => /two budgets/i.test(String(c[0])));

    it('a budget made by hand added later is told at the next run, once, without a save or another listing', async () => {
      await save(500);
      await run();
      await run();
      expect(await told()).toEqual([]);
      expect(warned()).toEqual([]);
      hand('theirs');
      const scoped = () =>
        budgets.calls.filter(c => c.startsWith('list ')).length;
      const before = scoped();
      await run();
      expect(await told()).toEqual([{ budgets: ['theirs'] }]);
      expect(String(warned()[0]?.[0])).toContain('theirs');
      expect(warned()).toHaveLength(1);
      await run();
      expect(await told()).toHaveLength(1);
      expect(scoped()).toBe(before);
      budgets.budgets.delete(nameOf('theirs'));
      await run();
      hand('theirs');
      await run();
      expect(await told()).toHaveLength(2);
    });

    it('two other budgets are told in one order; in shadow the row says nothing was done', async () => {
      await save(500);
      await run();
      hand('zulu');
      hand('alpha');
      await run({ mode: 'shadow' });
      const [row] = await rows('budget.two_budgets');
      expect(row).toMatchObject({
        dryRun: true,
        details: { budgets: ['alpha', 'zulu'] },
      });
    });

    it('a budget made by hand on the project number is matched by the number of the plugin own', async () => {
      const lookup = async () => ({ projectNumber: NUMBER });
      await save(500);
      await run({ lookup });
      hand('theirs', {
        budgetFilter: {
          projects: [`projects/${NUMBER}`],
          calendarPeriod: 'MONTH',
          creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
        },
      });
      await run();
      expect(await told()).toEqual([{ budgets: ['theirs'] }]);
    });

    const filtered = (project: string, over: object = {}) => ({
      budgetFilter: {
        projects: [`projects/${project}`],
        calendarPeriod: 'MONTH',
        creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
        ...over,
      },
    });

    it.each([
      ['with the number', async () => ({ projectNumber: NUMBER })],
      ['without a number', async () => undefined],
    ])(
      "another project's budget and a budget on part of the spend are not told (%s)",
      async (_n, lookup) => {
        await save(500);
        await run({ lookup });
        hand('other', filtered('999999'));
        hand('part', filtered(P, { labels: { team: ['a'] } }));
        await run({ lookup });
        expect(await told()).toEqual([]);
      },
    );

    it('with an own budget filtered on the id, the number comes from gcp-core; unknown, nothing is said', async () => {
      await save(500);
      await run();
      const lookup = async () => ({ projectNumber: NUMBER });
      hand('theirs', filtered(NUMBER));
      await run({ lookup });
      expect(await told()).toEqual([{ budgets: ['theirs'] }]);
      const key = `budget.doubles:${P}`;
      await run();
      expect(await store.getState(key)).toEqual(['theirs']);
    });
  });

  describe('beside the Google spend caps of the plugin (#128)', () => {
    const [GEMINI, RUN] = Object.keys(SPEND_CAP_SERVICES) as Array<
      keyof typeof SPEND_CAP_SERVICES
    >;

    /** A cap of this installation, as the provider makes it and Google answers it. */
    async function cap(
      id: string,
      service: keyof typeof SPEND_CAP_SERVICES,
      over: Partial<CloudBillingBudget> = {},
    ) {
      const label = installationOf(
        await createChannelStore(knex).installationSecret(),
        'https://portal.example.com',
      ).label;
      const body = buildSpendCapBudget({
        displayName: spendCapDisplayName(label, service, P),
        projectId: P,
        serviceId: service,
        amount: 900,
        currency: 'EUR',
      });
      return hand(id, {
        ...body,
        budgetFilter: {
          ...body.budgetFilter,
          projects: [`projects/${NUMBER}`],
        },
        spendCap: { outputState: 'CONFIGURED' },
        ...over,
      });
    }

    it.each([
      ['with the project number', numbered],
      ['without it', async () => undefined],
    ])(
      'an armed cap is neither the budget of the project nor one made by hand (%s)',
      async (_n, lookup) => {
        byNumber();
        const armed = await cap('armed', GEMINI);
        // Disarmed: an alerts-only budget that keeps its name and its service filter.
        const disarmed = await cap('disarmed', RUN, { spendCap: undefined });
        await save(500);
        expect(await run({ lookup })).toMatchObject({ synced: 1 });
        await run({ lookup });
        await save(500);
        await run({ lookup });
        expect(await state()).toMatchObject({
          status: 'SYNCED',
          lastError: null,
        });
        expect(creations()).toHaveLength(1);
        expect(await recorded()).not.toBe(nameOf('armed'));
        expect(writes()).toEqual([expect.stringMatching(/^create /)]);
        expect(await rows('budget.two_budgets')).toEqual([]);
        expect(await rows('budget.amount_difference')).toEqual([]);
        expect(await store.getPolicy(P)).toMatchObject({ googleAmount: null });
        expect(read('armed')).toEqual(armed);
        expect(read('disarmed')).toEqual(disarmed);
        expect(mail.outbox).toEqual([]);
      },
    );

    it('a spend cap somebody else made is still named', async () => {
      byNumber();
      await cap('theirs', GEMINI, { displayName: 'Stop Gemini' });
      await save(500);
      await run({ lookup: numbered });
      expect((await state()).lastError).toContain('theirs');
    });
  });

  describe('many projects (#133)', () => {
    const ids = Array.from(
      { length: 40 },
      (_, i) => `demo-project-${String(100 + i)}`,
    );

    async function policy(projectId: string, resource: string | null) {
      clock += 1;
      await store.upsertPolicy({
        projectId,
        environment: 'env-a',
        monthlyThreshold: 42,
        currency: 'EUR',
        capMode: 'SOFT',
        hardCapMarginPct: null,
        enforcementProvider: null,
        pacingEnabled: true,
        pacingConfig: null,
        budgetResourceName: resource,
        updatedBy: 'owner@example.com',
        updatedAt: at(clock),
      });
    }

    let reads = 0;
    /** A budget of one project whose filter counts how often it is read. */
    function counted(id: string, project: string, over: object = {}) {
      hand(id);
      const budget = budgets.budgets.get(nameOf(id))!;
      const filter = {
        ...budget.budgetFilter,
        projects: [`projects/${project}`],
        ...over,
      };
      Object.defineProperty(budget, 'budgetFilter', {
        enumerable: true,
        get: () => {
          reads++;
          return filter;
        },
      });
    }

    /** A project whose own budget the plugin recorded and can prove, filtered on the project id. */
    async function owned(id: string) {
      const installation = installationOf(
        await createChannelStore(knex).installationSecret(),
        'https://portal.example.com',
      ).label;
      counted(`own-${id}`, id);
      await policy(id, nameOf(`own-${id}`));
      for (const name of [null, nameOf(`own-${id}`)]) {
        await store.saveBudgetCreation(
          id,
          { body: {} as never, installation, adopted: false, name },
          at(clock),
        );
      }
      // The simulator's listing copies: hand the budgets over as they are.
      budgets.listAll = async () => [...budgets.budgets.values()];
    }

    beforeEach(() => {
      reads = 0;
    });

    const told = async () =>
      (await rows('budget.two_budgets')).map(r => r.details);

    it('looks at each budget of the account a few times in a run, not once per project', async () => {
      for (const id of ids) {
        for (let i = 0; i < 4; i++) counted(`hand-${i}-${id}`, id);
        await owned(id);
      }
      await run();
      const details = await rows('budget.two_budgets');
      expect(details).toHaveLength(ids.length);
      expect(details[0].details).toEqual({
        budgets: [0, 1, 2, 3].map(i => `hand-${i}-${details[0].target}`),
      });
      expect(reads).toBeLessThan(25 * budgets.budgets.size);
    });

    it('does so too without project numbers, beside many budgets filtered on numbers', async () => {
      for (const id of ids) {
        for (let i = 0; i < 4; i++) {
          counted(`part-${i}-${id}`, `${NUMBER}${i}`, {
            labels: { team: ['a'] },
          });
        }
        await owned(id);
      }
      await run();
      expect(reads).toBeLessThan(25 * budgets.budgets.size);
    });

    it('without a number, a budget on a number that measures part of the spend does not hide the others', async () => {
      await owned(ids[0]);
      counted('part', NUMBER, { labels: { team: ['a'] } });
      counted('beside', ids[0]);
      await run();
      expect(await told()).toEqual([{ budgets: ['beside'] }]);
    });

    it("a budget over several projects is nobody else's second budget", async () => {
      await owned(ids[0]);
      counted('both', ids[0], {
        projects: [`projects/${ids[0]}`, `projects/${ids[1]}`],
      });
      await run();
      expect(await told()).toEqual([]);
    });

    it('names once a budget that Google lists on two pages', async () => {
      await owned(ids[0]);
      counted('beside', ids[0]);
      const listed = budgets.listAll.bind(budgets);
      budgets.listAll = async account => {
        const page = await listed(account);
        return [...page, ...page];
      };
      await run();
      expect(await told()).toEqual([{ budgets: ['beside'] }]);
    });

    const logged = () => JSON.stringify(logger.warn.mock.calls);

    it.each([
      ['is refused', async () => ({ status: 'failed' as const })],
      [
        'throws',
        async () => {
          throw new Error('relay down at db.example.com');
        },
      ],
    ])(
      'a grouped mail that %s is sent again at a later run',
      async (_n, broken) => {
        for (const id of ids.slice(0, 2)) {
          hand(`marked-${id}`, {
            displayName: `gcp-spend-protection ${id}`,
            budgetFilter: {
              projects: [`projects/${id}`],
              calendarPeriod: 'MONTH',
              creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
            },
          });
          await policy(id, null);
          await outbox.queueBudgetSync(id, at(clock));
        }
        const send = mail.send.bind(mail);
        mail.send = broken as unknown as typeof mail.send;
        expect(await run()).toMatchObject({ failed: 2 });
        expect(String(logger.warn.mock.calls.map(c => c[0]))).toContain(
          'budget waits not mailed',
        );
        expect(logged()).not.toContain('db.example.com');
        mail.send = send;
        await run({ later: 7 * 60 });
        expect(mail.outbox).toHaveLength(1);
        for (const id of ids.slice(0, 2)) {
          expect(mail.outbox[0].text).toContain(`${id}: `);
        }
      },
    );

    it('the subject of the mail of one project names it', async () => {
      const id = ids[0];
      hand('marked', {
        displayName: `gcp-spend-protection ${id}`,
        budgetFilter: {
          projects: [`projects/${id}`],
          calendarPeriod: 'MONTH',
          creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
        },
      });
      await policy(id, null);
      await outbox.queueBudgetSync(id, at(clock));
      await run();
      expect(mail.outbox.map(m => m.subject)).toEqual([
        `Budget of ${id} waits for a choice`,
      ]);
    });

    it('mails the projects that wait for a choice together, each once', async () => {
      const waiting = ids.slice(0, 3);
      const wait = async (id: string) => {
        hand(`marked-${id}`, {
          displayName: `gcp-spend-protection ${id}`,
          budgetFilter: {
            projects: [`projects/${id}`],
            calendarPeriod: 'MONTH',
            creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
          },
        });
        await policy(id, null);
        await outbox.queueBudgetSync(id, at(clock));
      };
      await wait(waiting[0]);
      await wait(waiting[1]);
      await run();
      expect(mail.outbox).toHaveLength(1);
      for (const id of waiting.slice(0, 2)) {
        expect(mail.outbox[0].text).toContain(`marked-${id}`);
      }
      expect(mail.outbox[0].subject).toContain('2 budgets');
      await wait(waiting[2]);
      await run({ later: 7 * 60 });
      expect(mail.outbox).toHaveLength(2);
      expect(mail.outbox[1].text).toContain(`marked-${waiting[2]}`);
      expect(mail.outbox[1].text).not.toContain(`marked-${waiting[0]}`);
    });
  });

  describe('one project never stops the others', () => {
    const Q = 'demo-project-002';
    async function saveQ() {
      const current = await store.getPolicy(Q);
      clock += 60;
      await store.upsertPolicy({
        ...(await store.getPolicy(P))!,
        projectId: Q,
        budgetResourceName: current?.budgetResourceName ?? null,
        updatedAt: at(clock),
      });
      await outbox.queueBudgetSync(Q, at(clock));
    }
    /** Both synced, then both amounts changed by hand. */
    async function twoChanged() {
      await save(500);
      await saveQ();
      expect(await run()).toMatchObject({ synced: 2 });
      for (const b of budgets.budgets.values()) b.amount = eur('900');
    }
    const noted = async () =>
      (await rows('budget.amount_difference')).map(r => r.target);
    const toldAbout = () =>
      logger.warn.mock.calls.map(c => String(c[0])).join('\n');

    afterEach(() => jest.restoreAllMocks());

    it.each<[string, () => void]>([
      [
        'its record cannot be read',
        () => {
          const real = store.budgetCreation;
          jest.spyOn(store, 'budgetCreation').mockImplementation(async id => {
            if (id === P) throw new Error('timeout');
            return real(id);
          });
        },
      ],
      [
        'its difference cannot be recorded',
        () => {
          const real = store.amountState;
          jest.spyOn(store, 'amountState').mockImplementation(async (id, s) => {
            if (id === P) throw new Error('timeout');
            return real(id, s);
          });
        },
      ],
      [
        'its two-budgets state cannot be read',
        () => {
          const real = store.getState;
          jest
            .spyOn(store, 'getState')
            .mockImplementation(async (key: string) => {
              if (key === `budget.doubles:${P}`) throw new Error('timeout');
              return real(key) as any;
            });
        },
      ],
    ])('the amounts are compared when %s', async (_n, broken) => {
      await twoChanged();
      broken();
      await run();
      expect(await noted()).toContain(Q);
      expect(toldAbout()).toContain(P);
      // Only the two-budgets check failing leaves the project's own amount compared.
      expect((await noted()).includes(P)).toBe(_n.includes('two-budgets'));
    });

    it('a refused listing is told for each project of the account', async () => {
      await twoChanged();
      jest
        .spyOn(budgets, 'listAll')
        .mockRejectedValue(new GcpCoreError('FORBIDDEN', 'no permission'));
      await run();
      for (const id of [P, Q]) {
        expect(toldAbout()).toContain(`${id}: budget`);
      }
    });

    it.each(['policy', 'queue'])(
      'the recipients of the others are checked when the %s of one fails',
      async what => {
        await twoChanged();
        const contacts = createContactsStore(knex);
        for (const id of [P, Q]) {
          await contacts.setEmails(id, [], 'owner@example.com', at(clock));
          await contacts.recordSync(id, {
            defaultsOffChannels: ['projects/x/notificationChannels/1'],
          });
        }
        if (what === 'policy') {
          const real = store.getPolicy;
          jest.spyOn(store, 'getPolicy').mockImplementation(async id => {
            if (id === P) throw new Error('timeout');
            return real(id);
          });
        } else {
          const real = outbox.queueBudgetSync;
          jest
            .spyOn(outbox, 'queueBudgetSync')
            .mockImplementation(async (id, when) => {
              if (id === P) throw new Error('timeout');
              return real(id, when);
            });
        }
        const before = (await outbox.budgetSyncStates([Q]))[0].requestedAt;
        await run();
        const after = (await outbox.budgetSyncStates([Q]))[0].requestedAt;
        expect(after).not.toEqual(before);
        expect(toldAbout()).toContain(P);
      },
    );
  });
});
