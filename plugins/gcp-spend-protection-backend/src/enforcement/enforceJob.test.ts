import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedNotificationProvider,
  withAdvisoryLock,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { readSpendProtectionConfig } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { GcpSpendEnforcementProvider } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { Knex } from 'knex';
import { createCapStore } from '../store/CapStore';
import { applyMigrations } from '../store/migrations';
import { createSpendStore, SpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import {
  EnforcementDeps,
  followLifts,
  liftProjectCap,
  runEnforcement,
} from './enforceJob';
import { createProviderRegistry } from './providers';

const T0 = new Date('2026-11-16T12:00:00Z');
const PROJECT = 'demo-project-001';
const later = (min: number) => new Date(T0.getTime() + min * 60_000);

describeWithPostgres('hard-cap enforcement on PostgreSQL 16', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let store: SpendStore;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
    store = createSpendStore(knex);
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    for (const t of [
      'spend_caps',
      'spend_enforcement_log',
      'spend_project_policies',
      'spend_job_runs',
      'spend_state',
    ]) {
      await knex(t).del();
    }
  });

  async function policy(
    over: { projectId?: string; threshold?: number; capMode?: 'SOFT' } = {},
  ) {
    await store.upsertPolicy({
      projectId: over.projectId ?? PROJECT,
      environment: 'env-a',
      monthlyThreshold: over.threshold ?? 100,
      currency: 'EUR',
      capMode: over.capMode ?? 'HARD',
      hardCapMarginPct: 20,
      enforcementProvider: null,
      pacingEnabled: true,
      pacingConfig: null,
      budgetResourceName: null,
      updatedBy: 'owner@example.com',
      updatedAt: T0,
    });
  }

  function setup(
    opts: {
      config?: Record<string, unknown>;
      spend?: Record<string, number>;
      exportTime?: Date | null;
      currency?: string;
      queryFails?: boolean;
      simulatedSpend?: boolean;
      environment?: () => Promise<string | undefined>;
      providerTimeoutMs?: number;
      enforce?: GcpSpendEnforcementProvider['enforceCap'];
      lift?: GcpSpendEnforcementProvider['liftCap'];
    } = {},
  ) {
    const read = readSpendProtectionConfig({
      mode: 'active',
      currency: 'EUR',
      billingExport: {
        enabled: true,
        bigqueryTable: 'demo-billing-project.billing.export_v1',
      },
      environments: {
        'env-a': {
          maxSelfServiceThreshold: 5000,
          allowedCapModes: 'soft_or_hard',
        },
      },
      enforcement: { defaultProvider: 'custom-test' },
      ...opts.config,
    });
    if (!read.configured || read.issues.length) {
      throw new Error(JSON.stringify(read));
    }
    const calls = { enforce: [] as any[], lift: [] as any[] };
    const provider: GcpSpendEnforcementProvider = {
      id: 'custom-test',
      reversible: true,
      async enforceCap(ctx) {
        calls.enforce.push(ctx);
        return opts.enforce
          ? opts.enforce(ctx)
          : {
              status: 'enforced',
              actions: ['stopped'],
              preState: { instances: ['vm-1'] },
            };
      },
      async liftCap(projectId, actor, context) {
        calls.lift.push({ projectId, actor, ...context });
        return opts.lift
          ? opts.lift(projectId, actor, context)
          : { status: 'lifted', actions: ['started'] };
      },
    };
    let time = T0;
    const audit = createInMemoryAuditLog();
    const notifications = createSimulatedNotificationProvider();
    const deps: EnforcementDeps = {
      knex,
      store,
      caps: createCapStore(knex),
      bigQuery: {
        async query<R>(q: { sql: string }) {
          if (opts.queryFails) throw new Error('boom');
          if (q.sql.includes('MAX(export_time)')) {
            const at =
              opts.exportTime === undefined ? later(-60) : opts.exportTime;
            return [{ export_time: at?.toISOString() ?? null }] as R[];
          }
          return Object.entries(opts.spend ?? { [PROJECT]: 130 }).map(
            ([project_id, cost]) => ({
              project_id,
              month_to_date_net_cost: cost,
              currency: opts.currency ?? 'EUR',
            }),
          ) as R[];
        },
      },
      config: read.config,
      environmentOf: opts.environment ?? (async () => 'env-a'),
      providerTimeoutMs: opts.providerTimeoutMs,
      providers: createProviderRegistry([provider]),
      shadowMode: read.config.mode !== 'active',
      simulatedSpend: opts.simulatedSpend ?? false,
      audit,
      notifications,
      recipients: ['finops@example.com'],
      logger: mockServices.logger.mock(),
      now: () => time,
    };
    return {
      deps,
      calls,
      audit,
      notifications,
      at: (t: Date) => {
        time = t;
      },
    };
  }

  const caps = () => createCapStore(knex).list();
  const log = () =>
    knex('spend_enforcement_log').orderBy('id').select('action', 'status');

  it('shadow (the default): records the crossing once, calls no provider', async () => {
    await policy();
    const { deps, calls, audit } = setup({ config: { mode: undefined } });
    await runEnforcement(deps);
    await runEnforcement(deps);
    expect(calls.enforce).toEqual([]);
    expect(await caps()).toMatchObject([{ status: 'dry_run', shadow: true }]);
    expect(await log()).toEqual([{ action: 'enforce', status: 'dry_run' }]);
    expect(audit.entries).toMatchObject([
      { action: 'cap.enforce', target: PROJECT, dryRun: true },
    ]);
    expect((await store.getPolicy(PROJECT))?.isCapped).toBe(false);
  });

  it('active: applies once per crossing, with the spend it re-read, and keeps the state for the lift', async () => {
    await policy();
    const { deps, calls, audit, notifications } = setup();
    expect(await runEnforcement(deps)).toMatchObject({
      status: 'succeeded',
      enforced: 1,
    });
    await runEnforcement(deps);
    expect(calls.enforce).toHaveLength(1);
    expect(calls.enforce[0]).toMatchObject({
      projectId: PROJECT,
      capAmount: 120,
      currentSpend: 130,
      currency: 'EUR',
      dryRun: false,
    });
    const [cap] = await caps();
    expect(cap).toMatchObject({
      status: 'enforced',
      preState: { instances: ['vm-1'] },
    });
    expect(cap.id).toBe(calls.enforce[0].capId);
    expect(await store.getPolicy(PROJECT)).toMatchObject({ isCapped: true });
    expect(audit.entries).toHaveLength(1);
    expect(notifications.outbox).toHaveLength(1);
    // A save made from a read older than the cap does not undo it.
    await policy();
    expect(await store.getPolicy(PROJECT)).toMatchObject({ isCapped: true });
  });

  it.each([
    ['below the cap amount', {}, { spend: { [PROJECT]: 119.99 } }],
    ['a soft cap', { capMode: 'SOFT' as const }, {}],
    [
      'an environment that does not allow a hard cap any more',
      {},
      {
        config: {
          environments: { 'env-a': { maxSelfServiceThreshold: 5000 } },
        },
      },
    ],
    ['a stale export', {}, { exportTime: later(-25 * 60) }],
    ['an export with no recent row', {}, { exportTime: null }],
    ['a failed read', {}, { queryFails: true }],
    ['another currency', {}, { currency: 'USD' }],
    ['simulated spend', {}, { simulatedSpend: true }],
    [
      'a provider that is not available',
      {},
      { config: { enforcement: { defaultProvider: 'webhook' } } },
    ],
  ])('applies nothing on %s', async (_name, over, opts) => {
    await policy(over);
    const { deps, calls } = setup(opts);
    await runEnforcement(deps);
    expect(calls.enforce).toEqual([]);
    expect(await caps()).toEqual([]);
  });

  it('two replicas at once call the provider once', async () => {
    await policy();
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    const { deps, calls } = setup({
      enforce: async () => {
        await gate;
        return { status: 'enforced', actions: [] };
      },
    });
    const first = runEnforcement(deps);
    while (!calls.enforce.length) await new Promise(r => setTimeout(r, 10));
    // Stored before the answer: whatever happens to this replica, the plugin knows it asked.
    expect(await caps()).toMatchObject([
      { id: calls.enforce[0].capId, status: 'applying', attempts: 1 },
    ]);
    await runEnforcement(deps);
    // A lift while the call is on its way waits its turn.
    expect(
      await liftProjectCap(deps, {
        projectId: PROJECT,
        actor: 'admin@example.com',
      }),
    ).toMatchObject({ ok: false, reason: 'busy' });
    release();
    await first;
    expect(calls.enforce).toHaveLength(1);
    expect(await caps()).toMatchObject([{ status: 'enforced' }]);
  });

  it('a lost answer: not confirmed, asked again later with the same cap id, never read as refused', async () => {
    await policy();
    let answer: () => Promise<any> = async () => {
      throw new Error('socket hang up');
    };
    const { deps, calls, at } = setup({ enforce: () => answer() });
    await runEnforcement(deps);
    expect(await caps()).toMatchObject([{ status: 'unknown', attempts: 1 }]);
    expect((await store.getPolicy(PROJECT))?.isCapped).toBe(false);
    await runEnforcement(deps); // not due yet
    expect(calls.enforce).toHaveLength(1);
    answer = async () => ({
      status: 'failed',
      actions: [],
      nothingApplied: true,
    });
    at(later(6));
    await runEnforcement(deps);
    expect(calls.enforce[1].capId).toBe(calls.enforce[0].capId);
    expect(await caps()).toMatchObject([{ status: 'unknown', attempts: 2 }]);
  });

  it('a replica stopped during the call: the record is there, and the same cap id is asked again', async () => {
    await policy();
    const { deps, calls } = setup();
    await runEnforcement(deps);
    await knex('spend_caps').update({ status: 'applying' });
    await runEnforcement(deps);
    expect(calls.enforce).toHaveLength(2);
    expect(calls.enforce[1].capId).toBe(calls.enforce[0].capId);
    expect(await caps()).toMatchObject([{ status: 'enforced' }]);
  });

  it('a refusal is retried a bounded number of times, then stays failed', async () => {
    await policy();
    const { deps, calls, at } = setup({
      enforce: async () => ({
        status: 'failed',
        actions: [],
        error: 'refused',
        nothingApplied: true,
      }),
    });
    for (let i = 0; i < 9; i++) {
      at(later(i * 400));
      deps.bigQuery = setup({ exportTime: later(i * 400 - 60) }).deps.bigQuery;
      await runEnforcement(deps);
    }
    expect(calls.enforce).toHaveLength(5);
    expect(await caps()).toMatchObject([{ status: 'failed', attempts: 5 }]);
  });

  it('calls at most maxCapsPerRun providers in one run', async () => {
    const ids = ['demo-project-001', 'demo-project-002', 'demo-project-003'];
    for (const projectId of ids) await policy({ projectId });
    const { deps, calls } = setup({
      spend: Object.fromEntries(ids.map(id => [id, 500])),
      config: {
        enforcement: { defaultProvider: 'custom-test', maxCapsPerRun: 2 },
      },
    });
    expect(await runEnforcement(deps)).toMatchObject({
      enforced: 2,
      deferred: 1,
    });
    expect(await runEnforcement(deps)).toMatchObject({ enforced: 1 });
    expect(calls.enforce).toHaveLength(3);
  });

  it('switching to active applies a crossing recorded in shadow', async () => {
    await policy();
    await runEnforcement(setup({ config: { mode: 'shadow' } }).deps);
    const { deps, calls } = setup();
    await runEnforcement(deps);
    expect(calls.enforce).toHaveLength(1);
    expect(await caps()).toMatchObject([{ status: 'enforced', shadow: false }]);
  });

  describe('lift', () => {
    const lift = (deps: EnforcementDeps, release?: boolean) =>
      liftProjectCap(deps, {
        projectId: PROJECT,
        actor: 'admin@example.com',
        release,
      });

    it('gives the provider its state back, is audited, and holds until the cap amount rises', async () => {
      await policy();
      const { deps, calls, audit } = setup({ spend: { [PROJECT]: 500 } });
      await runEnforcement(deps);
      expect(await lift(deps)).toMatchObject({ ok: true });
      expect(calls.lift).toEqual([
        {
          projectId: PROJECT,
          actor: 'admin@example.com',
          capId: calls.enforce[0].capId,
          preState: { instances: ['vm-1'] },
          signal: expect.any(AbortSignal),
          askedByPerson: true,
        },
      ]);
      expect((await store.getPolicy(PROJECT))?.isCapped).toBe(false);
      await runEnforcement(deps);
      expect(calls.enforce).toHaveLength(1);
      expect(audit.entries.map(e => [e.action, e.actor])).toEqual([
        ['cap.enforce', 'system:enforce-caps'],
        ['cap.lift', 'admin@example.com'],
      ]);
      expect(await log()).toEqual([
        { action: 'enforce', status: 'enforced' },
        { action: 'lift_requested', status: 'enforced' },
        { action: 'lift', status: 'lifted' },
      ]);
      // Asked again, the provider is asked again: only it can tell that nothing is stopped.
      expect(await lift(deps)).toMatchObject({ ok: true });
      expect(calls.lift).toHaveLength(2);
      expect(calls.lift[1].capId).toBe(calls.lift[0].capId);
      await policy({ threshold: 200 });
      await runEnforcement(deps);
      expect(calls.enforce).toHaveLength(2);
      expect(calls.enforce[1].capId).not.toBe(calls.enforce[0].capId);
    });

    it('lifts a cap really applied also after the plugin went back to shadow mode', async () => {
      await policy();
      await runEnforcement(setup().deps);
      const { deps, calls, audit } = setup({ config: { mode: 'shadow' } });
      expect(await lift(deps)).toMatchObject({ ok: true });
      expect(calls.lift).toHaveLength(1);
      expect(audit.entries[0]).toMatchObject({
        action: 'cap.lift',
        dryRun: false,
        details: expect.objectContaining({ pluginShadowMode: true }),
      });
    });

    it('a failed lift keeps the cap, and can be asked again', async () => {
      await policy();
      let fail = true;
      const { deps } = setup({
        lift: async () => {
          if (fail) throw new Error('down');
          return { status: 'lifted', actions: [] };
        },
      });
      await runEnforcement(deps);
      expect(await lift(deps)).toMatchObject({
        ok: false,
        reason: 'provider_failed',
      });
      expect(await caps()).toMatchObject([{ status: 'enforced' }]);
      fail = false;
      expect(await lift(deps)).toMatchObject({ ok: true });
    });

    it('a cap not confirmed can be lifted', async () => {
      await policy();
      const { deps, calls } = setup({
        enforce: async () => {
          throw new Error('timeout');
        },
      });
      await runEnforcement(deps);
      expect(await lift(deps)).toMatchObject({ ok: true });
      expect(calls.lift).toHaveLength(1);
    });

    it('release records a cap restored by hand, without the provider', async () => {
      await policy();
      await runEnforcement(setup().deps);
      const { deps, audit } = setup();
      deps.providers = createProviderRegistry([]);
      expect(await lift(deps)).toMatchObject({
        ok: false,
        reason: 'provider_unavailable',
      });
      expect(await lift(deps, true)).toMatchObject({ ok: true });
      expect(await caps()).toMatchObject([{ status: 'lifted' }]);
      expect(audit.entries).toMatchObject([{ action: 'cap.release' }]);
    });
  });

  const liftIt = (deps: EnforcementDeps, release?: boolean) =>
    liftProjectCap(deps, {
      projectId: PROJECT,
      actor: 'admin@example.com',
      release,
    });
  const until = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error('not reached');
  };
  const gate = <T>() => {
    let open!: (value: T) => void;
    const wait = new Promise<T>(r => {
      open = r;
    });
    return { wait, open };
  };

  it('lifts while the policy, the spend and the environment cannot be read', async () => {
    await policy();
    const { deps, calls } = setup();
    await runEnforcement(deps);
    const down = async (): Promise<never> => {
      throw new Error('down');
    };
    const broken: EnforcementDeps = {
      ...deps,
      store: {
        listPolicies: down,
        getPolicy: down,
        getState: down,
        setState: down,
        startJobRun: down,
        finishJobRun: down,
      },
      bigQuery: { query: down },
      environmentOf: down,
    };
    expect(await liftIt({ ...broken, observe: down } as never)).toMatchObject({
      ok: true,
    });
    expect(calls.lift).toHaveLength(1);
  });

  it('keeps no pre-cap state above 16 KiB, and says it', async () => {
    await policy();
    const { deps } = setup({
      enforce: async () => ({
        status: 'enforced',
        actions: [],
        preState: 'x'.repeat(17_000),
      }),
    });
    await runEnforcement(deps);
    expect((await caps())[0].preState).toBeUndefined();
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('is not kept'),
    );
  });

  describe('the environment of the moment decides', () => {
    it.each([
      ['has changed', async () => 'env-b'],
      ['is not said', async () => undefined],
      [
        'cannot be read',
        async () => {
          throw new Error('inventory down');
        },
      ],
    ])(
      'caps nothing when the environment %s since the save',
      async (_n, env) => {
        await policy();
        const { deps, calls } = setup({
          environment: env,
          config: {
            environments: {
              'env-a': {
                maxSelfServiceThreshold: 5000,
                allowedCapModes: 'soft_or_hard',
              },
              'env-b': { maxSelfServiceThreshold: 5000 },
            },
          },
        });
        expect(await runEnforcement(deps)).toMatchObject({ environment: 1 });
        expect(calls.enforce).toEqual([]);
        expect(await caps()).toEqual([]);
        expect(deps.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('is not capped: environment_'),
        );
      },
    );

    const limits = (over: object) => ({
      environments: {
        'env-a': {
          maxSelfServiceThreshold: 5000,
          allowedCapModes: 'soft_or_hard',
          ...over,
        },
      },
    });

    it.each([
      [
        'margin_above_maximum',
        { defaultHardCapMarginPct: 10, maxHardCapMarginPct: 10 },
      ],
      ['below_minimum', { minSelfServiceThreshold: 200 }],
      ['hard_admin_only', { allowedCapModes: 'hard_admin_only' }],
    ])(
      'caps nothing once a limit moved under the saved policy: %s',
      async (gap, over) => {
        await policy();
        const { deps, calls } = setup({
          spend: { [PROJECT]: 900 },
          config: limits(over),
        });
        expect(await runEnforcement(deps)).toMatchObject({ environment: 1 });
        expect(calls.enforce).toEqual([]);
        expect(deps.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`is not capped: ${gap}`),
        );
      },
    );

    it.each([
      ['below_minimum', { minSelfServiceThreshold: 200 }],
      ['hard_admin_only', { allowedCapModes: 'hard_admin_only' }],
    ])('does not ask that of a policy FinOps saved: %s', async (_g, over) => {
      await policy();
      await knex('spend_project_policies').update({ saved_by_admin: true });
      const { deps, calls } = setup({ config: limits(over) });
      await runEnforcement(deps);
      expect(calls.enforce).toMatchObject([{ capAmount: 120 }]);
    });

    it('keeps the confirmed amount when only the self-service ceiling dropped', async () => {
      await policy();
      const { deps, calls } = setup({
        config: limits({ maxSelfServiceThreshold: 50 }),
      });
      await runEnforcement(deps);
      expect(calls.enforce).toMatchObject([{ capAmount: 120 }]);
    });
  });

  it('decides on the policy read under the lock, not on the list made before', async () => {
    await policy({ capMode: 'SOFT' });
    const { deps, calls } = setup();
    const listed = (await store.listPolicies()).map(p => ({
      ...p,
      capMode: 'HARD' as const,
    }));
    deps.store = { ...store, listPolicies: async () => listed };
    await runEnforcement(deps);
    expect(calls.enforce).toEqual([]);
  });

  it('asks the provider of the configuration, not one stored with the policy', async () => {
    await policy();
    await knex('spend_project_policies').update({
      enforcement_provider: 'dry-run',
    });
    const { deps, calls } = setup();
    await runEnforcement(deps);
    expect(calls.enforce).toHaveLength(1);
  });

  it('caps nothing new while the configuration holds a mistake, and still lifts', async () => {
    await policy();
    await runEnforcement(setup().deps);
    await knex('spend_project_policies').update({ monthly_threshold: 50 });
    const read = setup();
    read.deps.config.enforcement.problems = [
      'gcpSpendProtection.enforcement.maxCapsPerRun',
    ];
    expect(await runEnforcement(read.deps)).toEqual({
      status: 'skipped',
      reason: 'configuration',
    });
    expect(await liftIt(read.deps)).toMatchObject({ ok: true });
    expect(await runEnforcement(read.deps)).toMatchObject({
      status: 'skipped',
    });
    expect(read.calls.enforce).toEqual([]);
  });

  it('a lift of an earlier month holds until the cap amount is raised', async () => {
    await policy();
    await runEnforcement(setup().deps);
    await knex('spend_caps').update({ period_key: '2026-10' });
    const { deps, calls } = setup();
    expect(await liftIt(deps)).toMatchObject({ ok: true });
    await runEnforcement(deps);
    expect(calls.enforce).toEqual([]);
    await policy({ threshold: 101 });
    await runEnforcement(deps);
    expect(calls.enforce).toHaveLength(1);
  });

  it('a threshold raised while capped is not capped again by the lift', async () => {
    await policy();
    const { deps, calls } = setup({ spend: { [PROJECT]: 900 } });
    await runEnforcement(deps);
    await policy({ threshold: 400 });
    await liftIt(deps);
    await runEnforcement(deps);
    expect(calls.enforce).toHaveLength(1);
    await policy({ threshold: 401 });
    await runEnforcement(deps);
    expect(calls.enforce).toHaveLength(2);
  });

  describe('what a person asks and what the job asks again (#156)', () => {
    const ask = (deps: EnforcementDeps, release?: boolean) =>
      liftProjectCap(deps, {
        projectId: PROJECT,
        actor: 'admin@example.com',
        release,
      });
    const pending = async () => ({
      status: 'failed' as const,
      actions: [],
      retryAfterSeconds: 60,
    });
    const held = async () => (await caps())[0].heldUpTo;

    async function underWay() {
      await policy();
      const app = setup({ lift: pending });
      await runEnforcement(app.deps);
      await ask(app.deps);
      return app;
    }

    it('tells the provider who asks now, a person or the job', async () => {
      const { deps, calls, at } = await underWay();
      at(new Date(deps.now().getTime() + 3600_000));
      await runEnforcement(deps);
      expect(calls.lift.map(c => !!c.askedByPerson)).toEqual([true, false]);
    });

    it('spends no try of the job and pushes none back when a person asks again (#157)', async () => {
      await policy();
      const { deps, at, notifications } = setup({
        lift: async () => ({ status: 'failed' as const, actions: [] }),
      });
      await runEnforcement(deps);
      await ask(deps);
      const [first] = await caps();
      for (let i = 0; i < 6; i++) {
        at(new Date(deps.now().getTime() + 1000));
        await ask(deps);
      }
      const [cap] = await caps();
      expect(cap.liftAttempts).toBe(first.liftAttempts);
      expect(cap.nextAttemptAt).toEqual(first.nextAttemptAt);
      expect(notifications.outbox).toHaveLength(1);
    });

    it('takes the sooner try that the answer to a person asks for', async () => {
      await policy();
      let retryAfterSeconds: number | undefined = undefined;
      const { deps, at } = setup({
        lift: async () => ({
          status: 'failed' as const,
          actions: [],
          retryAfterSeconds,
        }),
      });
      await runEnforcement(deps);
      await ask(deps);
      retryAfterSeconds = 60;
      at(new Date(deps.now().getTime() + 1000));
      await ask(deps);
      expect((await caps())[0].nextAttemptAt).toEqual(
        new Date(deps.now().getTime() + 60_000),
      );
    });

    it('leaves an overdue try due, and mails the stop of the tries once', async () => {
      await policy();
      const { deps, at, notifications } = setup({
        lift: async () => ({ status: 'failed' as const, actions: [] }),
      });
      await runEnforcement(deps);
      await ask(deps);
      const [first] = await caps();
      at(new Date(first.nextAttemptAt!.getTime() + 1000));
      await ask(deps);
      expect((await caps())[0].nextAttemptAt).toEqual(first.nextAttemptAt);
      for (let i = 0; i < 8; i++) {
        at(new Date(deps.now().getTime() + 7 * 3600_000));
        await runEnforcement(deps);
      }
      expect((await caps())[0].liftAttempts).toBe(5);
      const mails = notifications.outbox.length;
      await ask(deps);
      await ask(deps);
      expect(notifications.outbox).toHaveLength(mails);
    });

    it('widens what a lift covers when a person asks again, not the job, not a release', async () => {
      const { deps, at } = await underWay();
      expect(await held()).toBe(120);
      await policy({ threshold: 110 });
      at(new Date(deps.now().getTime() + 3600_000));
      await runEnforcement(deps);
      expect(await held()).toBe(120);
      await ask(deps, true);
      expect(await held()).toBe(120);
    });

    it('widens it for a person', async () => {
      const { deps } = await underWay();
      await policy({ threshold: 110 });
      await ask(deps);
      expect(await held()).toBe(132);
    });

    it('covers the cap as it is at a release nobody asked a lift before', async () => {
      await policy();
      const { deps } = setup();
      await runEnforcement(deps);
      await policy({ threshold: 110 });
      await ask(deps, true);
      expect(await held()).toBe(132);
    });

    it('widens nothing once the cap is not in force any more', async () => {
      await policy();
      const { deps } = setup();
      await runEnforcement(deps);
      await ask(deps);
      await policy({ threshold: 110 });
      await ask(deps);
      expect(await held()).toBe(120);
    });
  });

  describe('once a lift is asked', () => {
    it.each([
      [
        'a failed lift of an unconfirmed cap',
        async () => {
          throw new Error('down');
        },
      ],
      [
        'a refused lift',
        async () => ({ status: 'failed' as const, actions: [] }),
      ],
    ])('enforce is never sent again, after %s', async (_n, lift) => {
      await policy();
      const { deps, calls, at } = setup({
        lift,
        enforce: async () => {
          throw new Error('lost');
        },
      });
      await runEnforcement(deps);
      expect(await liftIt(deps)).toMatchObject({ ok: false });
      at(later(400));
      await runEnforcement(deps);
      expect(calls.enforce).toHaveLength(1);
      expect(await caps()).toMatchObject([{ status: 'unknown' }]);
    });

    it('a later crossing of a refused cap gets a new id', async () => {
      await policy();
      const { deps, calls, at } = setup({
        enforce: async () => ({
          status: 'failed',
          actions: [],
          nothingApplied: true,
        }),
        lift: async () => ({ status: 'failed', actions: [] }),
      });
      await runEnforcement(deps);
      expect(await liftIt(deps)).toMatchObject({
        ok: false,
        reason: 'provider_failed',
      });
      at(later(400));
      await runEnforcement(deps);
      expect(calls.enforce).toHaveLength(2);
      expect(calls.enforce[1].capId).not.toBe(calls.enforce[0].capId);
    });
  });

  describe('a provider that does not answer in time', () => {
    it('is signalled to stop, and the cap reads as not confirmed', async () => {
      await policy();
      let signal: AbortSignal | undefined;
      const { deps } = setup({
        providerTimeoutMs: 50,
        enforce: ctx => {
          signal = ctx.signal;
          return new Promise(() => {});
        },
      });
      await runEnforcement(deps);
      expect(signal?.aborted).toBe(true);
      expect(await caps()).toMatchObject([
        {
          status: 'unknown',
          unanswered: true,
          error: 'provider did not answer in time',
        },
      ]);
    });

    it.each([
      ['no lift was asked', false],
      ['a lift was done meanwhile', true],
    ])(
      'and stops the project afterwards is shown as capped and can be lifted, when %s',
      async (_n, liftFirst) => {
        await policy();
        const late = gate<any>();
        const { deps, calls, at } = setup({
          providerTimeoutMs: 50,
          enforce: () => late.wait,
        });
        await runEnforcement(deps);
        const before = liftFirst ? await liftIt(deps) : { ok: true };
        expect(before).toMatchObject({ ok: true });
        late.open({ status: 'enforced', actions: [], preState: 'late' });
        await until(async () => (await caps())[0].status === 'enforced');
        // Capped, or after a lift: not confirmed.
        expect(await store.getPolicy(PROJECT)).toMatchObject({
          isCapped: !liftFirst,
        });
        expect(await liftIt(deps)).toMatchObject({ ok: true });
        expect(calls.lift.at(-1)).toMatchObject({ preState: 'late' });
        at(later(400));
        await runEnforcement(deps);
        expect(calls.enforce).toHaveLength(1);
      },
    );

    it('a lift whose call was lost is asked again of the provider, also once recorded as lifted', async () => {
      await policy();
      const { deps, calls } = setup({
        providerTimeoutMs: 50,
        enforce: () => new Promise(() => {}),
      });
      await runEnforcement(deps);
      await liftIt(deps);
      await liftIt(deps);
      expect(calls.lift).toHaveLength(2);
    });
  });

  describe('two events at once on one project', () => {
    const events = {
      job: (d: EnforcementDeps) => runEnforcement(d),
      lift: (d: EnforcementDeps) => liftIt(d),
      release: (d: EnforcementDeps) => liftIt(d, true),
    };
    it.each([
      ['job', 'job'],
      ['job', 'lift'],
      ['job', 'release'],
      ['lift', 'job'],
      ['lift', 'lift'],
      ['lift', 'release'],
      ['release', 'job'],
      ['release', 'lift'],
      ['release', 'release'],
    ] as const)(
      'while a %s is under way, a %s calls no provider',
      async (first, second) => {
        await policy();
        const hold = gate<void>();
        let holding = false;
        const { deps, calls } = setup({
          enforce: async () => {
            if (first === 'job') {
              holding = true;
              await hold.wait;
            }
            return { status: 'enforced', actions: [] };
          },
          lift: async () => {
            if (first === 'lift') {
              holding = true;
              await hold.wait;
            }
            return { status: 'lifted', actions: [] };
          },
        });
        if (first !== 'job') await runEnforcement(deps);
        if (first === 'release') {
          // A release calls no provider: it is held at its audit row.
          const append = deps.audit.append.bind(deps.audit);
          deps.audit = {
            ...deps.audit,
            append: async entry => {
              if (entry.action === 'cap.release' && !holding) {
                holding = true;
                await hold.wait;
              }
              await append(entry);
            },
          };
        }
        const running = events[first](deps);
        await until(async () => holding);
        const before = [calls.enforce.length, calls.lift.length];
        const other = await events[second](deps);
        expect([calls.enforce.length, calls.lift.length]).toEqual(before);
        const busy = { ok: false, reason: 'busy' };
        // A job skips the project; anything else is told to retry.
        expect(second === 'job' ? busy : other).toMatchObject(busy);
        hold.open();
        await running;
        expect((await caps()).length).toBe(1);
      },
    );

    it('a policy save during a call changes neither the cap under way nor is undone by it', async () => {
      await policy();
      const hold = gate<void>();
      const { deps, calls } = setup({
        enforce: async () => {
          await hold.wait;
          return { status: 'enforced', actions: [] };
        },
      });
      const running = runEnforcement(deps);
      await until(async () => calls.enforce.length === 1);
      await policy({ threshold: 300 });
      hold.open();
      await running;
      expect(await caps()).toMatchObject([{ capAmount: 120 }]);
      expect(await store.getPolicy(PROJECT)).toMatchObject({
        monthlyThreshold: 300,
        isCapped: true,
      });
    });

    it('a late answer that meets a lift under way is recorded after it', async () => {
      await policy();
      const late = gate<any>();
      const hold = gate<void>();
      let lifting = false;
      const { deps } = setup({
        providerTimeoutMs: 2000,
        enforce: () => late.wait,
        lift: async () => {
          lifting = true;
          await hold.wait;
          return { status: 'lifted', actions: [] };
        },
      });
      deps.providerTimeoutMs = 50;
      await runEnforcement(deps);
      deps.providerTimeoutMs = 5000;
      const lifted = liftIt(deps);
      await until(async () => lifting);
      late.open({ status: 'enforced', actions: [] });
      await new Promise(r => setTimeout(r, 100));
      hold.open();
      expect(await lifted).toMatchObject({ ok: true });
      await until(async () => (await caps())[0].status === 'enforced');
    });
  });

  describe('a lift whose outcome is not known', () => {
    const failing = () => {
      const state = { fail: true };
      return {
        state,
        lift: async () => {
          if (state.fail) throw new Error('lost');
          return { status: 'lifted' as const, actions: [] };
        },
      };
    };

    it('keeps what a lift said while the provider cannot be asked, drops it once it says nothing, and mails the error when it stops asking', async () => {
      await policy();
      let answer: 'note' | 'lost' | 'quiet' = 'note';
      const { deps, at, notifications } = setup({
        lift: async () => {
          if (answer === 'lost') {
            throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'compute is down');
          }
          return {
            status: 'failed',
            actions: [],
            error: 'not yet',
            ...(answer === 'note' ? { report: 'vm-1 stays off.' } : {}),
            retryAfterSeconds: 60,
          };
        },
      });
      await runEnforcement(deps);
      await liftIt(deps);
      const note = async () => (await caps())[0].liftNote;
      let minutes = 0;
      const again = async (next: typeof answer) => {
        answer = next;
        at(later((minutes += 400)));
        await runEnforcement(deps);
      };
      expect(await note()).toBe('vm-1 stays off.');
      await again('lost');
      expect(await note()).toBe('vm-1 stays off.');
      await again('quiet');
      expect(await note()).toBeNull();
      for (let i = 0; i < 6; i++) await again('lost');
      const last = notifications.outbox.filter(m =>
        /does not ask again/.test(m.text),
      );
      expect(last).toHaveLength(1);
      expect(last[0].text).toContain('UPSTREAM_UNAVAILABLE');
    });

    it('is not said to be enforced, and is asked again with the same id until confirmed', async () => {
      await policy();
      const { state, lift } = failing();
      const { deps, calls, at } = setup({ lift });
      await runEnforcement(deps);
      await liftIt(deps);
      expect(await store.getPolicy(PROJECT)).toMatchObject({
        isCapped: false,
      });
      await runEnforcement(deps); // not due yet
      expect(calls.lift).toHaveLength(1);
      state.fail = false;
      at(later(6));
      expect(await runEnforcement(deps)).toMatchObject({ liftsRetried: 1 });
      expect(calls.lift).toHaveLength(2);
      expect(calls.lift[1]).toMatchObject({
        capId: calls.lift[0].capId,
        actor: 'admin@example.com',
        preState: { instances: ['vm-1'] },
      });
      expect(await caps()).toMatchObject([{ status: 'lifted' }]);
    });

    it('is asked again a bounded number of times, also while the export is not readable', async () => {
      await policy();
      const { lift } = failing();
      await runEnforcement(setup().deps);
      const { deps, calls, at } = setup({ lift, queryFails: true });
      await liftIt(deps);
      for (let i = 1; i < 10; i++) {
        at(later(i * 400));
        await runEnforcement(deps);
      }
      expect(calls.lift).toHaveLength(5);
      expect(await caps()).toMatchObject([
        { status: 'enforced', liftAttempts: 5 },
      ]);
    });

    it('is mailed after the fifth failure, also with the spend under the cap', async () => {
      await policy();
      const { lift } = failing();
      await runEnforcement(setup().deps);
      const { deps, at, notifications } = setup({
        lift,
        spend: { [PROJECT]: 1 },
      });
      const unconfirmed = () =>
        notifications.outbox.filter(m => m.text.includes('not confirmed'))
          .length;
      await liftIt(deps);
      for (let i = 1; i < 4; i++) {
        at(later(i * 400));
        await runEnforcement(deps);
      }
      expect(unconfirmed()).toBe(0);
      for (let i = 4; i < 8; i++) {
        at(later(i * 400));
        await runEnforcement(deps);
      }
      expect(unconfirmed()).toBe(1);
    });

    it('holds back the next cap out loud: logged each run, mailed once a month', async () => {
      await policy();
      const { lift } = failing();
      const { deps, calls, notifications } = setup({ lift });
      await runEnforcement(deps);
      await liftIt(deps);
      await knex('spend_caps').update({ period_key: '2026-10' });
      expect(await runEnforcement(deps)).toMatchObject({ blocked: 1 });
      expect(await runEnforcement(deps)).toMatchObject({ blocked: 1 });
      expect(calls.enforce).toHaveLength(1);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('is not confirmed'),
      );
      expect(
        notifications.outbox.filter(m => m.text.includes('not confirmed')),
      ).toHaveLength(1);
    });

    it('a provider that is not available any more leaves it not confirmed', async () => {
      await policy();
      await runEnforcement(setup().deps);
      const { deps } = setup();
      deps.providers = createProviderRegistry([]);
      expect(await liftIt(deps)).toMatchObject({
        reason: 'provider_unavailable',
      });
      expect(await caps()).toMatchObject([
        { liftRequestedAt: expect.any(Date), status: 'enforced' },
      ]);
      expect(await store.getPolicy(PROJECT)).toMatchObject({
        isCapped: false,
      });
    });

    it('a dry_run answer to a call asked again keeps the cap in doubt', async () => {
      await policy();
      let answer: () => Promise<any> = async () => {
        throw new Error('lost');
      };
      const { deps, at } = setup({ enforce: () => answer() });
      await runEnforcement(deps);
      answer = async () => ({ status: 'dry_run', actions: [] });
      at(later(6));
      await runEnforcement(deps);
      expect(await caps()).toMatchObject([{ status: 'unknown', attempts: 2 }]);
    });
  });

  describe('a lift with nothing in force', () => {
    it('asks the provider and switches no cap off', async () => {
      await policy();
      let answer = false;
      const { deps, calls, at } = setup({
        enforce: async () =>
          answer
            ? { status: 'enforced', actions: [] }
            : { status: 'failed', actions: [], nothingApplied: true },
      });
      await runEnforcement(deps);
      expect(await liftIt(deps)).toMatchObject({ ok: true });
      expect(calls.lift).toHaveLength(1);
      answer = true;
      at(later(6));
      await runEnforcement(deps);
      expect(calls.enforce).toHaveLength(2);
    });

    it('does not move the hold of a cap lifted earlier', async () => {
      await policy();
      const { deps, at } = setup();
      await runEnforcement(deps);
      await liftIt(deps);
      const [first] = await caps();
      at(new Date('2026-12-02T12:00:00Z'));
      await liftIt(deps);
      expect((await caps())[0].liftedAt).toEqual(first.liftedAt);
    });

    it('asks every call never answered, also an older one', async () => {
      await policy();
      let lost = true;
      const { deps, calls, at } = setup({
        enforce: async () => {
          if (lost) throw new Error('lost');
          return { status: 'enforced', actions: [] };
        },
      });
      await runEnforcement(deps);
      await liftIt(deps);
      lost = false;
      await policy({ threshold: 101 });
      at(later(10));
      await runEnforcement(deps);
      const older = calls.enforce[0].capId;
      const newer = calls.enforce[1].capId;
      calls.lift.length = 0;
      await liftIt(deps);
      expect(calls.lift.map(c => c.capId)).toEqual([newer, older]);
      calls.lift.length = 0;
      await liftIt(deps);
      expect(calls.lift.map(c => c.capId).sort()).toEqual(
        [older, newer].sort(),
      );
    });
  });

  it('records a late stop after a lift that held the project for more than thirty tries', async () => {
    await policy();
    const late = gate<any>();
    const hold = gate<void>();
    let lifting = false;
    const { deps } = setup({
      providerTimeoutMs: 50,
      enforce: () => late.wait,
      lift: async () => {
        lifting = true;
        await hold.wait;
        return { status: 'lifted', actions: [] };
      },
    });
    deps.lateRetryMs = 5;
    await runEnforcement(deps);
    deps.providerTimeoutMs = 4000;
    const lifted = liftIt(deps);
    await until(async () => lifting);
    late.open({ status: 'enforced', actions: [] });
    await new Promise(r => setTimeout(r, 1000));
    hold.open();
    await lifted;
    await until(async () => (await caps())[0].status === 'enforced');
    expect(deps.logger.error).not.toHaveBeenCalledWith(
      expect.stringContaining('not recorded'),
    );
  });

  it('a late stop gives the lift its attempts back', async () => {
    await policy();
    const late = gate<any>();
    const { deps, calls, at } = setup({
      providerTimeoutMs: 50,
      enforce: () => late.wait,
      lift: async () => ({ status: 'failed', actions: [] }),
    });
    await runEnforcement(deps);
    await liftIt(deps);
    for (let i = 1; i < 7; i++) {
      at(later(i * 400));
      await runEnforcement(deps);
    }
    expect(calls.lift).toHaveLength(5);
    late.open({ status: 'enforced', actions: [] });
    await until(async () => (await caps())[0].status === 'enforced');
    await runEnforcement(deps);
    expect(calls.lift).toHaveLength(6);
  });

  describe('who is told of each answer (#24, review 3)', () => {
    type Answer = Awaited<
      ReturnType<GcpSpendEnforcementProvider['enforceCap']>
    >;
    const answers: Record<string, () => Promise<Answer>> = {
      'under way': async () => ({
        status: 'failed',
        actions: [],
        error: 'web: still shutting down',
        nothingApplied: false,
        pending: true,
      }),
      enforced: async () => ({ status: 'enforced', actions: ['stopped: web'] }),
      partial: async () => ({
        status: 'failed',
        actions: [],
        error: 'web: FORBIDDEN',
        nothingApplied: false,
      }),
      failed: async () => ({
        status: 'failed',
        actions: [],
        error: 'web: FORBIDDEN',
        nothingApplied: true,
      }),
      unknown: async () => {
        throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'web: lost');
      },
    };
    const applied = /the hard cap was applied/;
    const unsure = /not confirmed.*web/s;
    const table: Array<[string, RegExp | null, RegExp | null]> = [
      // answer, told at the first run, told after "under way"
      ['under way', null, null],
      ['enforced', applied, applied],
      ['partial', unsure, unsure],
      ['failed', /could not be applied.*web: FORBIDDEN/s, unsure],
      ['unknown', unsure, unsure],
    ];
    const cases = table.flatMap(([name, first, after]) => [
      { name, before: [], restart: false, expected: first },
      { name, before: ['under way'], restart: false, expected: after },
      { name, before: ['under way'], restart: true, expected: after },
    ]);

    it.each(cases)(
      '$name after $before (restart: $restart)',
      async ({ name, before, restart, expected }) => {
        await policy();
        let answer = '';
        const enforce = () => answers[answer]();
        let current = setup({ enforce });
        const told: string[] = [];
        let time = 0;
        const run = async (next: string) => {
          answer = next;
          time += 400;
          current.at(later(time));
          current.deps.bigQuery = setup({
            exportTime: later(time - 60),
          }).deps.bigQuery;
          const from = current.notifications.outbox.length;
          await runEnforcement(current.deps);
          return current.notifications.outbox.slice(from);
        };
        for (const step of before) told.push(...(await run(step)).map(String));
        expect(told).toEqual([]);
        if (restart) current = setup({ enforce });
        const mails = await run(name);
        expect(mails).toHaveLength(expected ? 1 : 0);
        for (const mail of mails) {
          expect(mail).toMatchObject({ to: ['finops@example.com'] });
          expect(mail.text).toMatch(expected!);
        }
        // The same answer again tells nothing.
        expect(await run(name)).toEqual([]);
      },
    );
  });

  describe('following a stop under way', () => {
    it('follows only a cap in force, and not while the project is busy', async () => {
      await policy();
      const followed: string[] = [];
      const { deps } = setup();
      const provider = deps.providers.get('custom-test')!;
      provider.followCap = async projectId => {
        followed.push(projectId);
      };
      await runEnforcement(deps);
      await followLifts(deps);
      expect(followed).toEqual([PROJECT]);
      await withAdvisoryLock(knex, `gcp-spend-protection:cap:${PROJECT}`, () =>
        followLifts(deps),
      );
      expect(followed).toEqual([PROJECT]);
      await liftProjectCap(deps, {
        projectId: PROJECT,
        actor: 'finops@example.com',
      });
      await followLifts(deps);
      expect(followed).toEqual([PROJECT]);
    });
  });
});
