import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedNotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { readSpendProtectionConfig } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { GcpSpendEnforcementProvider } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { Knex } from 'knex';
import { createCapStore } from '../store/CapStore';
import { applyMigrations } from '../store/migrations';
import { createSpendStore, SpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { EnforcementDeps, liftProjectCap, runEnforcement } from './enforceJob';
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
        { action: 'lift', status: 'lifted' },
      ]);
      expect(await lift(deps)).toMatchObject({
        ok: false,
        reason: 'not_capped',
      });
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
});
