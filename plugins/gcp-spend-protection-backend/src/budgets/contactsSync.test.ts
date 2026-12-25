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
import { createChannelStore } from '../store/ChannelStore';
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
    await forgetRecords();
    budgets = createSimulatedBudgetsClient();
    channels = createSimulatedNotificationChannelsClient();
    audit = createInMemoryAuditLog();
    logger = mockServices.logger.mock();
  });

  /** The database forgets which channels it created (restored from before them). */
  async function forgetRecords(db = knex) {
    if (await db.schema.hasTable('spend_alert_channels')) {
      await db('spend_alert_channels').del();
    }
  }

  const URL_A = 'https://portal-a.example.com';
  const now = () => new Date(Date.UTC(2026, 10, 10, 10, ++minute));

  async function save(
    projectId: string,
    emails?: string[],
    threshold = 500,
    db = knex,
  ) {
    const store = createSpendStore(db);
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
      await createContactsStore(db).setEmails(
        projectId,
        emails,
        'owner@example.com',
        at,
      );
    }
    await createOutboxStore(db).queueBudgetSync(projectId, at);
  }

  function run(
    over: {
      mode?: string;
      allowedDomains?: string[];
      off?: boolean;
      db?: Knex;
      url?: string;
      budgets?: typeof budgets;
    } = {},
  ) {
    const db = over.db ?? knex;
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
      store: createSpendStore(db),
      outbox: createOutboxStore(db),
      contacts: createContactsStore(db),
      channelRecords: createChannelStore(db),
      installationUrl: over.url ?? URL_A,
      channels,
      budgets: over.budgets ?? budgets,
      gitops: createSimulatedGitOpsProvider(),
      audit,
      config: read.config,
      coreShadowMode: false,
      simulatedClients: false,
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

  it('lists the contacts in shadow mode by number, never by address', async () => {
    await save(P1, [ANA]);
    await run({ mode: 'shadow' });
    expect((await stateOf(P1)).lastError).toContain('1 address');
    expect((await stateOf(P1)).lastError).not.toContain(ANA);
    expect(everythingSaid()).not.toContain(ANA);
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
    const create = channels.create.bind(channels);
    channels.create = async (project, channel) => {
      await create(project, channel);
      throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'network error');
    };
    await save(P1, [ANA]);
    await run();
    expect(channels.channels.size).toBe(1);
    await save(P1, []);
    await run();
    expect(channels.channels.size).toBe(0);
  });

  it('knows its own link after the answer of the budget write was lost', async () => {
    await save(P1, []);
    await run();
    const patch = budgets.patch.bind(budgets);
    budgets.patch = async (b, mask) => {
      await patch(b, mask);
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
    await save(P1, [ANA]);
    channels.create = async (_project, c) => {
      const name = channelName('mine');
      channels.channels.set(name, {
        ...c,
        name,
        verificationStatus: 'UNVERIFIED',
      });
      return channels.channels.get(name)!;
    };
    await run();
    expect((await createContactsStore(knex).get(P1))?.channelStates).toEqual({
      [ANA]: 'UNVERIFIED',
    });
  });

  describe('referred channels and default billing recipients (#100)', () => {
    const TEAM = channelName('team');
    const addTeam = (over: Record<string, unknown> = {}) =>
      channels.channels.set(TEAM, {
        name: TEAM,
        type: 'email',
        labels: { email_address: 'team@example.com' },
        enabled: true,
        ...over,
      });
    const set = async (
      emails: string[],
      options: { channelRefs?: string[]; disableDefaults?: boolean },
      threshold = 500,
    ) => {
      await save(P1, undefined, threshold);
      await createContactsStore(knex).setEmails(
        P1,
        emails,
        'owner@example.com',
        now(),
        options,
      );
    };
    const disabled = () =>
      budgetOf(P1).notificationsRule?.disableDefaultIamRecipients ?? false;
    /** Past every retry delay. */
    const later = () => {
      minute += 24 * 60;
    };
    const stored = () => createContactsStore(knex).get(P1);

    it('links a referred channel without changing it, and only unlinks it when withdrawn', async () => {
      addTeam();
      await set([], { channelRefs: [TEAM] });
      expect(await run()).toMatchObject({ status: 'succeeded', synced: 1 });
      expect(linked(P1)).toEqual([TEAM]);
      expect((await stored())?.channelStates).toEqual({ [TEAM]: 'ACTIVE' });
      await set([], { channelRefs: [] });
      await run();
      expect(linked(P1)).toEqual([]);
      expect(writes()).toEqual([]);
      expect(channels.channels.has(TEAM)).toBe(true);
      expect(everythingSaid()).not.toContain('team@');
    });

    it('disables the default recipients once a recipient works, with no other change to write', async () => {
      await set([ANA], {});
      await run();
      expect(disabled()).toBe(false);
      await set([ANA], { disableDefaults: true });
      expect(await run()).toMatchObject({ status: 'succeeded' });
      expect(disabled()).toBe(true);
      expect((await stored())?.defaultsOffChannels).toHaveLength(1);
    });

    it('disables them on the budget it creates', async () => {
      await set([ANA], { disableDefaults: true });
      await run();
      expect(disabled()).toBe(true);
    });

    it('brings the defaults back when the last recipient is removed', async () => {
      await set([ANA], { disableDefaults: true });
      await run();
      await set([], {});
      await run();
      expect(linked(P1)).toEqual([]);
      expect(disabled()).toBe(false);
      expect((await stored())?.defaultsOffChannels).toBeNull();
    });

    it.each([
      ['disabled', () => addTeam({ enabled: false })],
      ['not verified', () => addTeam({ verificationStatus: 'UNVERIFIED' })],
      ['deleted', () => channels.channels.delete(TEAM)],
    ])(
      'brings the defaults back, with no new save, when the only channel is %s, and disables them again once it works',
      async (_, breakIt) => {
        addTeam();
        await set([], { channelRefs: [TEAM], disableDefaults: true });
        await run();
        expect(disabled()).toBe(true);
        await run();
        expect(disabled()).toBe(true);
        breakIt();
        expect(await run()).toMatchObject({ status: 'failed' });
        expect(disabled()).toBe(false);
        expect((await stateOf(P1)).lastError).toContain(
          'default billing recipients',
        );
        addTeam();
        later();
        expect(await run()).toMatchObject({ status: 'succeeded' });
        expect(disabled()).toBe(true);
      },
    );

    it('keeps the defaults off while another recipient still works', async () => {
      addTeam();
      await set([ANA], { channelRefs: [TEAM], disableDefaults: true });
      await run();
      channels.channels.delete(TEAM);
      await set([ANA], {}, 900);
      await run();
      expect(disabled()).toBe(true);
      expect(linked(P1)).toHaveLength(1);
      expect((await stored())?.channelStates[TEAM]).toBe('MISSING');
    });

    it('brings the defaults back when the feature is switched off', async () => {
      await set([ANA], { disableDefaults: true });
      await run();
      await run({ off: true });
      expect(disabled()).toBe(false);
      expect(linked(P1)).toHaveLength(1);
    });

    it('brings the defaults back when a new channel cannot be created', async () => {
      await set([ANA], { disableDefaults: true });
      await run();
      channels.create = async () => {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'quota');
      };
      await set([BOB], {});
      expect(await run()).toMatchObject({ status: 'failed' });
      expect(disabled()).toBe(false);
      expect((await stored())?.defaultsOffChannels).toBeNull();
    });

    it('never writes a budget with the defaults off and no channel, whoever turned them off', async () => {
      await set([ANA], {});
      await run();
      const budget = budgetOf(P1);
      budget.notificationsRule!.disableDefaultIamRecipients = true;
      budgets.touch(budget.name!);
      await set([], {});
      await run();
      expect(linked(P1)).toEqual([]);
      expect(disabled()).toBe(false);
    });

    it.each([
      ['works: left off', true, true],
      ['is disabled: the defaults come back', false, false],
    ])(
      'where someone else turned the defaults off and their channel %s',
      async (_, enabled, off) => {
        await set([ANA], {});
        await run();
        addTeam({ enabled });
        budgetOf(P1).notificationsRule = {
          disableDefaultIamRecipients: true,
          monitoringNotificationChannels: [...linked(P1), TEAM],
        };
        await set([], {});
        await run();
        expect(linked(P1)).toEqual([TEAM]);
        expect(disabled()).toBe(off);
      },
    );

    it('does not link a referred channel whose address is of a domain no longer accepted', async () => {
      addTeam({ labels: { email_address: 'team@other.test' } });
      await set([ANA], { channelRefs: [TEAM] });
      expect(await run()).toMatchObject({ status: 'failed' });
      expect(linked(P1)).toHaveLength(1);
      expect(linked(P1)).not.toContain(TEAM);
      expect((await stored())?.channelStates[TEAM]).toBe('NOT_ACCEPTED');
      expect((await stateOf(P1)).lastError).not.toContain('team@');
    });

    /**
     * What an instance from before #100 does on a save: it keeps the rule as read but for the channels it added and no
     * longer knows of, records its own links and says `SYNCED`.
     */
    async function olderInstanceRewrites(left: string[]) {
      const budget = budgetOf(P1);
      budget.notificationsRule = {
        ...budget.notificationsRule,
        monitoringNotificationChannels: left,
      };
      budgets.touch(budget.name!);
      await createContactsStore(knex).recordSync(P1, { linkedChannels: left });
      expect((await stateOf(P1)).status).toBe('SYNCED');
    }
    const monitoringDown = () => {
      channels.listEmail = async () => {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'monitoring list');
      };
    };
    const patches = () => budgets.calls.filter(c => c.startsWith('patch'));

    it.each([
      ['no channel', () => []],
      ['one of its two channels', () => linked(P1).slice(0, 1)],
    ])(
      'puts back what an older instance dropped, with no new save, when it left %s',
      async (_, leftOf) => {
        addTeam();
        await set([ANA], { channelRefs: [TEAM], disableDefaults: true });
        await run();
        const wanted = linked(P1);
        expect(wanted).toHaveLength(2);
        await olderInstanceRewrites(leftOf());
        expect(await run()).toMatchObject({ status: 'succeeded', synced: 1 });
        expect([...linked(P1)].sort()).toEqual([...wanted].sort());
        expect(disabled()).toBe(true);
      },
    );

    it('brings the defaults back when the channels were deleted while Monitoring cannot be read', async () => {
      await set([ANA], { disableDefaults: true });
      await run();
      channels.channels.clear();
      monitoringDown();
      expect(await run()).toMatchObject({ status: 'failed' });
      expect(disabled()).toBe(false);
      expect((await stored())?.defaultsOffChannels).toBeNull();
      expect((await stateOf(P1)).status).toBe('FAILED');
    });

    it('is not SYNCED while Monitoring cannot be read', async () => {
      await set([ANA], {});
      await run();
      monitoringDown();
      expect(await run()).toMatchObject({ status: 'failed' });
      expect((await stateOf(P1)).status).toBe('FAILED');
    });

    it('is not SYNCED while the budget cannot be read', async () => {
      await set([ANA], {});
      await run();
      const unreadable = async () => {
        throw new GcpCoreError('FORBIDDEN', 'billingbudgets: permission denied');
      };
      budgets.get = unreadable;
      budgets.listAll = unreadable;
      expect(await run()).toMatchObject({ status: 'failed' });
      expect((await stateOf(P1)).status).toBe('FAILED');
    });

    it('links again a channel someone unlinked, and audits it without the address', async () => {
      await set([ANA], {});
      await run();
      const wanted = linked(P1);
      budgetOf(P1).notificationsRule = {};
      budgets.touch(budgetOf(P1).name!);
      const before = (await audit.list({ action: 'budget.sync' })).items.length;
      expect(await run()).toMatchObject({ status: 'succeeded', synced: 1 });
      expect(linked(P1)).toEqual(wanted);
      const { items } = await audit.list({ action: 'budget.sync' });
      expect(items.length).toBe(before + 1);
      expect(JSON.stringify(items)).toContain('recipientsRewritten');
      expect(everythingSaid()).not.toContain(ANA);
    });

    it('neither queues nor writes while the budget has what is wanted', async () => {
      addTeam();
      await set([ANA], { channelRefs: [TEAM], disableDefaults: true });
      await run();
      const written = patches().length;
      expect(await run()).toMatchObject({ status: 'succeeded', synced: 0 });
      expect(patches()).toHaveLength(written);
    });

    it('in shadow mode reports a missing channel and writes nothing', async () => {
      await set([ANA], {});
      await run();
      budgetOf(P1).notificationsRule = {};
      const written = patches().length;
      await run({ mode: 'shadow' });
      expect(patches()).toHaveLength(written);
      expect(linked(P1)).toEqual([]);
      expect(JSON.stringify(logger.warn.mock.calls)).toContain(P1);
      expect(everythingSaid()).not.toContain(ANA);
    });

    it('records the channels of the budget that no contact asked for', async () => {
      await set([ANA], {});
      await run();
      const budget = budgetOf(P1);
      budget.notificationsRule!.monitoringNotificationChannels!.push(TEAM);
      budgets.touch(budget.name!);
      await set([ANA], {}, 900);
      await run();
      expect((await stored())?.foreignChannelIds).toEqual(['team']);
    });

    it('applies neither on a budget with a spend cap, and says so', async () => {
      addTeam();
      await save(P1);
      await run();
      budgetOf(P1).spendCap = {};
      await set([], { channelRefs: [TEAM], disableDefaults: true }, 900);
      expect(await run()).toMatchObject({ status: 'failed' });
      expect((await stateOf(P1)).lastError).toContain('spend cap');
      expect(linked(P1)).toEqual([]);
      expect(disabled()).toBe(false);
    });
  });

  describe('ownership of the channels', () => {
    /** Another Backstage on the same channel project: its own database and budgets. */
    let other: { knex: Knex; drop: () => Promise<void> };
    beforeAll(async () => {
      other = await createTestDatabase();
      await applyMigrations(other.knex);
    });
    afterAll(async () => other?.drop());

    const warnings = () => JSON.stringify(logger.warn.mock.calls);

    it('never uses, changes or deletes the channel of another installation', async () => {
      await save(P1, [ANA]);
      await run();
      const [theirs] = linked(P1);
      const elsewhere = createSimulatedBudgetsClient();
      const b = { db: other.knex, budgets: elsewhere };
      await save(P2, [ANA], 500, other.knex);
      await run(b);
      expect(channels.channels.size).toBe(2);
      await save(P2, [], 500, other.knex);
      expect(await run(b)).toMatchObject({ channelsRemoved: 1 });
      expect([...channels.channels.keys()]).toEqual([theirs]);
    });

    it.each([
      ['its records were lost (restored database)', true, URL_A],
      [
        'its address changed, or it is a copy elsewhere',
        false,
        'https://b.test',
      ],
    ])('keeps and reports a channel when %s', async (_, forget, url) => {
      await save(P1, [ANA]);
      await run();
      const [name] = linked(P1);
      if (forget) await forgetRecords();
      await save(P1, []);
      expect(await run({ url })).toMatchObject({
        channelsRemoved: 0,
        channelsKept: 1,
      });
      expect(channels.channels.has(name)).toBe(true);
      expect(warnings()).toContain(name);
    });

    it('does not take over a channel that only carries the labels', async () => {
      await save(P1, [ANA]);
      await run();
      const [mine] = channels.channels.values();
      const copy = channelName('copied-by-hand');
      channels.channels.set(copy, {
        ...mine,
        name: copy,
        userLabels: { ...mine.userLabels, request: 'unknown' },
      });
      await save(P1, []);
      await run();
      expect([...channels.channels.keys()]).toEqual([copy]);
    });

    it('records on the next run a channel created just before a crash', async () => {
      await save(P1, [ANA]);
      const create = channels.create.bind(channels);
      channels.create = async (project, channel) => {
        await create(project, channel);
        throw new Error('process stopped');
      };
      await run();
      channels.create = create;
      await save(P1, [ANA]);
      await run();
      expect(channels.channels.size).toBe(1);
      await save(P1, []);
      await run();
      expect(channels.channels.size).toBe(0);
    });

    it('keeps a channel an alerting policy uses, and asks again only a day later', async () => {
      await save(P1, [ANA]);
      await run();
      let asked = 0;
      channels.delete = async () => {
        asked++;
        throw new GcpCoreError('UPSTREAM_ERROR', 'monitoring delete: HTTP 400');
      };
      await save(P1, []);
      await run();
      await run();
      expect(asked).toBe(1);
      minute += 25 * 60;
      await run();
      expect(asked).toBe(2);
    });
  });

  it('never creates a channel again when Google masks the address it returns', async () => {
    const list = channels.listEmail.bind(channels);
    channels.listEmail = async project =>
      (await list(project)).map(c => ({ ...c, labels: {} }));
    await save(P1, [ANA]);
    await run();
    const first = linked(P1);
    await save(P1, [ANA], 900);
    await run();
    expect(channels.calls.filter(c => c.startsWith('create'))).toHaveLength(1);
    expect(linked(P1)).toEqual(first);
  });

  it('compares channel names by id when the budget names the project by number', async () => {
    const three = [ANA, BOB, 'cy@example.com'];
    await save(P1, three);
    await run();
    const budget = budgetOf(P1);
    budget.notificationsRule = {
      monitoringNotificationChannels: linked(P1).map(n =>
        n.replace(HOST, '123456789'),
      ),
    };
    budgets.touch(budget.name!);
    await save(P1, three, 900);
    expect(await run()).toMatchObject({ status: 'succeeded' });
    expect(linked(P1)).toHaveLength(3);
    await save(P1, [ANA, BOB], 900);
    await run();
    expect(linked(P1)).toHaveLength(2);
    expect(channels.channels.size).toBe(2);
  });

  it('keeps the topic someone else set when none is configured', async () => {
    await save(P1, [ANA]);
    await run();
    const theirs = `projects/${HOST}/topics/theirs`;
    budgetOf(P1).notificationsRule!.pubsubTopic = theirs;
    await save(P1, [ANA], 900);
    await run();
    expect(budgetOf(P1).notificationsRule?.pubsubTopic).toBe(theirs);
  });

  it('keeps an address a provider error quotes out of the status, the audit and the logs', async () => {
    channels.create = async () => {
      throw new GcpCoreError('UPSTREAM_ERROR', `invalid address ${ANA}`);
    };
    await save(P1, [ANA]);
    await run();
    const state = await stateOf(P1);
    expect(state.lastError).toContain('UPSTREAM_ERROR');
    expect(JSON.stringify(state)).not.toContain(ANA);
    expect(everythingSaid()).not.toContain(ANA);
  });

  it('records a link before the budget is written', async () => {
    const create = budgets.create.bind(budgets);
    let recorded: string[] | undefined;
    budgets.create = async (account, budget) => {
      recorded = (await createContactsStore(knex).get(P1))?.linkedChannels;
      return create(account, budget);
    };
    await save(P1, [ANA]);
    await run();
    expect(recorded).toEqual(linked(P1));
  });

  it('keeps a channel the plugin still records as linked', async () => {
    await save(P1, [ANA]);
    await run();
    budgetOf(P1).notificationsRule = {};
    await createContactsStore(knex).setEmails(P1, [], 'o@example.com', now());
    expect(await run()).toMatchObject({ channelsRemoved: 0 });
    expect(channels.channels.size).toBe(1);
  });

  it('looks at the billing account of each recorded budget before deleting', async () => {
    await save(P1, [ANA]);
    await run();
    const [name] = linked(P1);
    const moved = await budgets.create('111111-111111-111111', {
      displayName: 'elsewhere',
      budgetFilter: { projects: [] },
      amount: {},
      thresholdRules: [],
      notificationsRule: { monitoringNotificationChannels: [name] },
    });
    await knex('spend_project_policies')
      .where({ project_id: P1 })
      .update({ budget_resource_name: moved.name });
    budgetOf(P1).notificationsRule = {};
    await createContactsStore(knex).recordSync(P1, { linkedChannels: [] });
    await createContactsStore(knex).setEmails(P1, [], 'o@example.com', now());
    await run();
    expect(channels.channels.has(name)).toBe(true);
  });

  it('keeps the address out of the error of a failed save', async () => {
    await expect(
      createContactsStore(knex).setEmails('p'.repeat(80), [ANA], 'o', now()),
    ).rejects.toThrow(
      /^alert contacts of p+ not saved \(database error \w+\)$/,
    );
  });
});
