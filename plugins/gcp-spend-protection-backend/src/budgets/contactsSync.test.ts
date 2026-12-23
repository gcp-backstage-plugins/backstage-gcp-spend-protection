/** Alert contacts through the budget-sync job (issue #95), on PostgreSQL 16 with the simulated Google clients. */
import { mockServices } from '@backstage/backend-test-utils';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { readSpendProtectionConfig } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { Knex } from 'knex';
import { applyMigrations } from '../store/migrations';
import { createContactsStore } from '../store/ContactsStore';
import { createOutboxStore } from '../store/OutboxStore';
import { createSpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { createSimulatedBudgetsClient } from './budgetsClient';
import { runBudgetSync } from './budgetSyncJob';
import { createSimulatedNotificationChannelsClient } from './notificationChannelsClient';

const ACCOUNT = '000000-000000-000000';
const HOST = 'demo-project-009';
const P1 = 'demo-project-001';
const P2 = 'demo-project-002';
const ANA = 'ana@example.com';
const BOB = 'bob@example.com';
const OURS = { managed_by: 'gcp-spend-protection' };
const channelName = (id: string) =>
  `projects/${HOST}/notificationChannels/${id}`;

describeWithPostgres('alert contacts in the budget-sync job', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let minute = 0;
  let budgets: ReturnType<typeof createSimulatedBudgetsClient>;
  let channels: ReturnType<typeof createSimulatedNotificationChannelsClient>;
  let audit: ReturnType<typeof createInMemoryAuditLog>;
  let logger: ReturnType<typeof mockServices.logger.mock>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    await knex('spend_budget_sync').del();
    await knex('spend_project_policies').del();
    await knex('spend_alert_contacts').del();
    budgets = createSimulatedBudgetsClient();
    channels = createSimulatedNotificationChannelsClient();
    audit = createInMemoryAuditLog();
    logger = mockServices.logger.mock();
  });

  const now = () => new Date(Date.UTC(2026, 10, 10, 10, ++minute));

  async function save(projectId: string, emails?: string[], threshold = 500) {
    const store = createSpendStore(knex);
    const at = now();
    const current = await store.getPolicy(projectId);
    await store.upsertPolicy({
      projectId,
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
      updatedAt: at,
    });
    if (emails) {
      await createContactsStore(knex).setEmails(
        projectId,
        emails,
        'owner@example.com',
        at,
      );
    }
    await createOutboxStore(knex).queueBudgetSync(projectId, at);
  }

  function run(
    over: { mode?: string; allowedDomains?: string[]; off?: boolean } = {},
  ) {
    const read = readSpendProtectionConfig({
      mode: over.mode ?? 'active',
      currency: 'EUR',
      billingAccountId: ACCOUNT,
      alerts: over.off
        ? {}
        : {
            contacts: {
              channelProject: HOST,
              allowedDomains: over.allowedDomains ?? ['example.com'],
            },
          },
    });
    if (!read.configured) throw new Error('not configured');
    const at = now();
    return runBudgetSync({
      store: createSpendStore(knex),
      outbox: createOutboxStore(knex),
      contacts: createContactsStore(knex),
      channels,
      budgets,
      gitops: createSimulatedGitOpsProvider(),
      audit,
      config: read.config,
      coreShadowMode: false,
      lookupProject: async () => undefined,
      logger,
      now: () => at,
    });
  }

  const budgetOf = (projectId: string) =>
    [...budgets.budgets.values()].find(b =>
      b.displayName.endsWith(` ${projectId}`),
    )!;
  const linked = (projectId: string) =>
    budgetOf(projectId).notificationsRule?.monitoringNotificationChannels ?? [];
  const addresses = () =>
    [...channels.channels.values()]
      .map(c => c.labels?.email_address)
      .sort((a, b) => String(a).localeCompare(String(b)));
  const stateOf = async (projectId: string) =>
    (await createOutboxStore(knex).budgetSyncStates([projectId]))[0];
  const writes = () => channels.calls.filter(c => !c.startsWith('list'));
  const everythingSaid = () =>
    JSON.stringify([
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls,
      audit,
      channels.calls,
    ]);

  it('creates one e-mail channel per address and puts it on the budget, one channel for two projects', async () => {
    await save(P1, [ANA]);
    await save(P2, [ANA, BOB]);
    expect(await run()).toMatchObject({ status: 'succeeded', synced: 2 });
    expect(addresses()).toEqual([ANA, BOB]);
    const [ana] = [...channels.channels.values()];
    expect(ana).toMatchObject({ type: 'email', userLabels: OURS });
    expect(linked(P1)).toEqual([ana.name]);
    expect(linked(P2)).toHaveLength(2);
    const entries = (await audit.list({ action: 'alert_channel.create' }))
      .items;
    expect(entries).toHaveLength(2);
    expect(everythingSaid()).not.toContain('@example.com');
    expect((await createContactsStore(knex).get(P1))?.channelStates).toEqual({
      [ANA]: 'ACTIVE',
    });
  });

  it('creates nothing in shadow mode', async () => {
    await save(P1, [ANA]);
    expect(await run({ mode: 'shadow' })).toMatchObject({ shadow: 1 });
    expect(channels.calls).toEqual([]);
    expect(budgets.budgets.size).toBe(0);
  });

  it('reuses the channel of an address it did not create, and never changes or deletes it', async () => {
    channels.channels.set(channelName('hand'), {
      name: channelName('hand'),
      type: 'email',
      labels: { email_address: 'Ana@Example.com' },
    });
    await save(P1, [ANA]);
    await run();
    expect(linked(P1)).toEqual([channelName('hand')]);
    await save(P1, []);
    await run();
    expect(linked(P1)).toEqual([]);
    expect(writes()).toEqual([]);
    expect(channels.channels.has(channelName('hand'))).toBe(true);
  });

  it('keeps the channels and the recipients settings someone else put on the budget', async () => {
    await save(P1, [ANA]);
    await run();
    const budget = budgetOf(P1);
    budget.notificationsRule = {
      disableDefaultIamRecipients: true,
      monitoringNotificationChannels: [
        ...linked(P1),
        channelName('somebody-else'),
      ],
    };
    budgets.touch(budget.name!);
    await save(P1, [BOB], 900);
    expect(await run()).toMatchObject({ status: 'succeeded' });
    const [bob] = [...channels.channels.values()].filter(
      c => c.labels?.email_address === BOB,
    );
    expect(budgetOf(P1).notificationsRule).toEqual({
      disableDefaultIamRecipients: true,
      monitoringNotificationChannels: [channelName('somebody-else'), bob.name],
    });
    // Ana's channel is used by no project any more.
    expect(addresses()).toEqual([BOB]);
  });

  it('leaves the channels of the budget alone for a project that never set contacts, or with the feature off', async () => {
    await save(P1);
    await run();
    budgetOf(P1).notificationsRule = {
      monitoringNotificationChannels: [channelName('somebody-else')],
    };
    await save(P1, undefined, 900);
    await run();
    expect(linked(P1)).toEqual([channelName('somebody-else')]);
    await save(P1, [ANA], 950);
    await run({ off: true });
    expect(linked(P1)).toEqual([channelName('somebody-else')]);
    expect(channels.calls.filter(c => c.startsWith('create'))).toEqual([]);
  });

  it('removes a channel only once no project uses it', async () => {
    await save(P1, [ANA]);
    await save(P2, [ANA]);
    await run();
    await save(P1, []);
    await run();
    expect(addresses()).toEqual([ANA]);
    await save(P2, []);
    expect(await run()).toMatchObject({ channelsRemoved: 1 });
    expect(addresses()).toEqual([]);
    expect(
      (await audit.list({ action: 'alert_channel.delete' })).items,
    ).toHaveLength(1);
  });

  it('keeps a channel that another budget uses', async () => {
    await save(P1, [ANA]);
    await run();
    const [name] = linked(P1);
    await budgets.create(ACCOUNT, {
      displayName: 'made by hand',
      budgetFilter: { projects: [] },
      amount: {},
      thresholdRules: [],
      notificationsRule: { monitoringNotificationChannels: [name] },
    });
    await save(P1, []);
    await run();
    expect(channels.channels.has(name)).toBe(true);
  });

  it('keeps a channel Monitoring refuses to delete, and the run goes on', async () => {
    await save(P1, [ANA]);
    await run();
    channels.delete = async () => {
      throw new GcpCoreError('UPSTREAM_ERROR', 'monitoring delete: HTTP 400');
    };
    await save(P1, []);
    expect(await run()).toMatchObject({
      status: 'succeeded',
      synced: 1,
      channelsRemoved: 0,
    });
    expect(channels.channels.size).toBe(1);
  });

  it('finds the channel again after a lost answer, and removes the duplicate a second try left', async () => {
    const create = channels.create.bind(channels);
    channels.create = async (project, channel) => {
      await create(project, channel);
      throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'network error');
    };
    await save(P1, [ANA]);
    expect(await run()).toMatchObject({ status: 'failed' });
    channels.create = create;
    await save(P1, [ANA]);
    await run();
    expect(channels.channels.size).toBe(1);
    expect(linked(P1)).toEqual([...channels.channels.keys()]);

    const [used] = channels.channels.values();
    await create(HOST, { ...used, name: undefined });
    await save(P2, []);
    await run();
    expect([...channels.channels.keys()]).toEqual(linked(P1));
  });

  it('removes a channel orphaned by a lost answer when its address is withdrawn', async () => {
    channels.channels.set(channelName('lost'), {
      name: channelName('lost'),
      type: 'email',
      labels: { email_address: ANA },
      userLabels: OURS,
    });
    await save(P1, []);
    await run();
    expect(channels.channels.size).toBe(0);
  });

  it('knows its own link after the answer of the budget write was lost', async () => {
    await save(P1, []);
    await run();
    const patch = budgets.patch.bind(budgets);
    budgets.patch = async b => {
      await patch(b);
      throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'network error');
    };
    await save(P1, [ANA]);
    expect(await run()).toMatchObject({ status: 'failed' });
    budgets.patch = patch;
    await save(P1, []);
    await run();
    expect(linked(P1)).toEqual([]);
  });

  it('still writes the amount and keeps the previous contacts when a channel cannot be created', async () => {
    await save(P1, [ANA]);
    await run();
    const before = linked(P1);
    channels.create = async () => {
      throw new GcpCoreError('FORBIDDEN', 'monitoring create: denied');
    };
    await save(P1, [BOB], 900);
    expect(await run()).toMatchObject({ status: 'failed', failed: 1 });
    expect(linked(P1)).toEqual(before);
    expect(budgetOf(P1).amount.specifiedAmount?.units).toBe('900');
    expect(await stateOf(P1)).toMatchObject({
      status: 'FAILED',
      lastError: expect.stringContaining('FORBIDDEN'),
    });
  });

  it('refuses a sixth channel on a budget, those of others included', async () => {
    await save(P1);
    await run();
    const theirs = [1, 2, 3, 4, 5].map(i => channelName(`other-${i}`));
    budgetOf(P1).notificationsRule = {
      monitoringNotificationChannels: theirs,
    };
    await save(P1, [ANA], 900);
    expect(await run()).toMatchObject({ status: 'failed' });
    expect(linked(P1)).toEqual(theirs);
    expect((await stateOf(P1)).lastError).toContain('at most 5');
    expect((await createContactsStore(knex).get(P1))?.foreignChannels).toBe(5);
  });

  it('adds no channel to a budget with a spend cap, and says why', async () => {
    await save(P1);
    await run();
    budgetOf(P1).spendCap = {};
    await save(P1, [ANA], 900);
    expect(await run()).toMatchObject({ status: 'failed' });
    expect((await stateOf(P1)).lastError).toContain('spend cap');
    expect(writes()).toEqual([]);
  });

  it('stops using an address whose domain is no longer accepted', async () => {
    await save(P1, [ANA, 'cy@other.test']);
    await run({ allowedDomains: ['example.com', 'other.test'] });
    expect(linked(P1)).toHaveLength(2);
    await save(P1, undefined, 900);
    await run();
    expect(linked(P1)).toHaveLength(1);
    expect(addresses()).toEqual([ANA]);
  });

  it('reports a channel that receives nothing', async () => {
    channels.channels.set(channelName('pending'), {
      name: channelName('pending'),
      type: 'email',
      labels: { email_address: ANA },
      userLabels: OURS,
      verificationStatus: 'UNVERIFIED',
    });
    await save(P1, [ANA]);
    await run();
    expect((await createContactsStore(knex).get(P1))?.channelStates).toEqual({
      [ANA]: 'UNVERIFIED',
    });
  });
});
