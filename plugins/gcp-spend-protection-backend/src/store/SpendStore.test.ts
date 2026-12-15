import { resolvePackagePath } from '@backstage/backend-plugin-api';
import { Knex } from 'knex';
import {
  AlertSignal,
  alertDedupKey,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { applyMigrations } from './migrations';
import { createSpendStore, SpendStore } from './SpendStore';
import { createTestDatabase, describeWithPostgres } from './testDatabase';

const t0 = new Date('2026-11-10T08:00:00Z');
const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);

const growth: AlertSignal = {
  projectId: 'demo-project-001',
  signalType: 'GROWTH',
  severity: 'WARNING',
  periodKey: '2026-11',
  currentCost: 400,
  observedAt: t0,
};

describeWithPostgres('SpendStore on PostgreSQL 16', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let store: SpendStore;

  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
    store = createSpendStore(knex);
  });
  afterAll(async () => drop?.());

  it('creates every table of spec §6.1 and is idempotent', async () => {
    await applyMigrations(knex);
    for (const table of [
      'spend_project_policies',
      'spend_threshold_requests',
      'spend_budget_events',
      'spend_alerts',
      'spend_cost_daily',
      'spend_cost_hourly',
      'spend_top_skus',
      'spend_enforcement_log',
      'spend_audit_log',
      'spend_job_runs',
      'spend_state',
    ]) {
      expect(await knex.schema.hasTable(table)).toBe(true);
    }
  });

  it('upserts and reads a project policy, and finds it by budget id', async () => {
    await store.upsertPolicy({
      projectId: 'demo-project-001',
      environment: 'env-a',
      monthlyThreshold: 1000,
      currency: 'EUR',
      capMode: 'SOFT',
      hardCapMarginPct: null,
      enforcementProvider: 'dry-run',
      pacingEnabled: true,
      pacingConfig: null,
      budgetResourceName: 'billingAccounts/<billing-account-id>/budgets/b-123',
      updatedBy: 'owner@example.com',
      updatedAt: t0,
    });
    await store.upsertPolicy({
      ...(await store.getPolicy('demo-project-001'))!,
      monthlyThreshold: 1200,
      updatedAt: at(1),
    });
    const p = await store.getPolicy('demo-project-001');
    expect(p).toMatchObject({
      monthlyThreshold: 1200,
      capMode: 'SOFT',
      isCapped: false,
    });
    expect((await store.findPolicyByBudgetId('b-123'))?.projectId).toBe(
      'demo-project-001',
    );
    expect(await store.findPolicyByBudgetId('b-12')).toBeUndefined();
    expect(await store.getPolicy('nope')).toBeUndefined();
    // A save that read the policy before the budget-sync job recorded the budget never erases it.
    await store.setBudgetResource(
      'demo-project-001',
      'billingAccounts/<billing-account-id>/budgets/b-456',
    );
    await store.upsertPolicy({
      ...p!,
      budgetResourceName: null,
      updatedAt: at(2),
    });
    expect(
      (await store.getPolicy('demo-project-001'))?.budgetResourceName,
    ).toBe('billingAccounts/<billing-account-id>/budgets/b-456');
  });

  it('records a budget resource only over the value the caller read (compare-and-set)', async () => {
    await store.upsertPolicy({
      projectId: 'demo-project-004',
      environment: 'env-a',
      monthlyThreshold: 1000,
      currency: 'EUR',
      capMode: 'SOFT',
      hardCapMarginPct: null,
      enforcementProvider: null,
      pacingEnabled: true,
      pacingConfig: null,
      budgetResourceName: null,
      updatedBy: 'owner@example.com',
      updatedAt: t0,
    });
    const a = 'billingAccounts/<billing-account-id>/budgets/b-a';
    const b = 'billingAccounts/<billing-account-id>/budgets/b-b';
    expect(await store.setBudgetResource('demo-project-004', a, null)).toBe(
      true,
    );
    // A writer that read "no budget" before the first one recorded it changes nothing.
    expect(await store.setBudgetResource('demo-project-004', b, null)).toBe(
      false,
    );
    expect(
      (await store.getPolicy('demo-project-004'))?.budgetResourceName,
    ).toBe(a);
    expect(await store.setBudgetResource('demo-project-004', b, 'x')).toBe(
      false,
    );
    expect(await store.setBudgetResource('demo-project-004', b, a)).toBe(true);
    expect((await store.findPolicyByBudgetId('b-b'))?.projectId).toBe(
      'demo-project-004',
    );
    // Without an expected value the write is unconditional (kept for callers that own the row).
    expect(await store.setBudgetResource('demo-project-004', a)).toBe(true);
    expect(await store.setBudgetResource('nope', a)).toBe(false);
  });

  it('tells whether a budget id was once tied to a project (its events name the project)', async () => {
    const event = (
      messageId: string,
      projectId: string | null,
      budgetId: string,
    ) => ({
      messageId,
      projectId,
      budgetId,
      costAmount: 1,
      budgetAmount: 10,
      thresholdPct: null,
      kind: 'STATUS',
      receivedAt: t0,
    });
    await store.recordBudgetEvent(
      event('tied-1', 'demo-project-tied', 'b-old'),
    );
    await store.recordBudgetEvent(event('tied-2', null, 'b-unmatched'));
    expect(await store.budgetWasTiedTo('demo-project-tied', 'b-old')).toBe(
      true,
    );
    expect(
      await store.budgetWasTiedTo('demo-project-tied', 'b-unmatched'),
    ).toBe(false);
    expect(await store.budgetWasTiedTo('other-project', 'b-old')).toBe(false);
    await knex('spend_budget_events')
      .whereIn('message_id', ['tied-1', 'tied-2'])
      .del();
  });

  it('remembers the budget ids a project recorded and then replaced, even without a notification (#41)', async () => {
    await store.upsertPolicy({
      projectId: 'demo-project-005',
      environment: 'env-a',
      monthlyThreshold: 1000,
      currency: 'EUR',
      capMode: 'SOFT',
      hardCapMarginPct: null,
      enforcementProvider: null,
      pacingEnabled: true,
      pacingConfig: null,
      budgetResourceName: null,
      updatedBy: 'owner@example.com',
      updatedAt: t0,
    });
    const x = 'billingAccounts/<billing-account-id>/budgets/b-x';
    const y = 'billingAccounts/<billing-account-id>/budgets/b-y';
    expect(await store.setBudgetResource('demo-project-005', x, null)).toBe(
      true,
    );
    expect(await store.budgetWasTiedTo('demo-project-005', 'b-x')).toBe(false);
    // A compare-and-set that loses replaces nothing, so it remembers nothing.
    expect(await store.setBudgetResource('demo-project-005', y, 'x')).toBe(
      false,
    );
    expect(await store.budgetWasTiedTo('demo-project-005', 'b-x')).toBe(false);
    expect(await store.setBudgetResource('demo-project-005', y, x)).toBe(true);
    expect(await store.budgetWasTiedTo('demo-project-005', 'b-x')).toBe(true);
    expect(await store.budgetWasTiedTo('demo-project-005', 'b-y')).toBe(false);
    expect(await store.budgetWasTiedTo('other-project', 'b-x')).toBe(false);
    // Recording the same name again replaces nothing; tying the old id back is remembered the other way round.
    expect(await store.setBudgetResource('demo-project-005', y)).toBe(true);
    expect(await store.budgetWasTiedTo('demo-project-005', 'b-y')).toBe(false);
    expect(await store.setBudgetResource('demo-project-005', x, y)).toBe(true);
    expect(await store.budgetWasTiedTo('demo-project-005', 'b-y')).toBe(true);
    expect(await store.budgetWasTiedTo('demo-project-005', 'b-x')).toBe(true);
  });

  it('stores a Pub/Sub message once by message_id', async () => {
    const event = {
      messageId: 'm-1',
      projectId: 'demo-project-001',
      budgetId: 'b-123',
      costAmount: 910,
      budgetAmount: 1000,
      thresholdPct: 90,
      kind: 'ACTUAL',
      receivedAt: t0,
    };
    expect(await store.hasBudgetEvent('m-1')).toBe(false);
    expect(await store.recordBudgetEvent(event)).toBe('inserted');
    expect(await store.hasBudgetEvent('m-1')).toBe(true);
    expect(await store.recordBudgetEvent(event)).toBe('duplicate');
    expect(await knex('spend_budget_events').count({ n: '*' })).toEqual([
      { n: '1' },
    ]);
  });

  it('stores the count of refused notifications left out before a row (#78), 0 by default', async () => {
    const base = {
      projectId: null,
      budgetId: 'b-unmanaged',
      costAmount: 1,
      budgetAmount: 2,
      thresholdPct: null,
      kind: 'STATUS',
      receivedAt: t0,
    };
    await store.recordBudgetNotification({ ...base, messageId: 'sup-1' }, []);
    await store.recordBudgetNotification(
      { ...base, messageId: 'sup-2', suppressedBefore: 41 },
      [],
    );
    const rows = await knex('spend_budget_events')
      .whereIn('message_id', ['sup-1', 'sup-2'])
      .orderBy('message_id')
      .select('message_id', 'suppressed_before');
    expect(rows).toEqual([
      { message_id: 'sup-1', suppressed_before: 0 },
      { message_id: 'sup-2', suppressed_before: 41 },
    ]);
  });

  it('the suppressed_before migration is additive and reversible (#78)', async () => {
    const config = {
      directory: resolvePackagePath(
        '@gcp-backstage/backstage-plugin-gcp-spend-protection-backend',
        'migrations',
      ),
      tableName: 'spend_knex_migrations',
    };
    const rowsBefore = await knex('spend_budget_events').count({ n: '*' });
    for (;;) {
      const [, undone] = await knex.migrate.down(config);
      if (undone.length === 0) throw new Error('never applied');
      if (undone.some((m: string) => m.includes('budget_event_suppressed'))) {
        break;
      }
    }
    expect(
      await knex.schema.hasColumn('spend_budget_events', 'suppressed_before'),
    ).toBe(false);
    expect(await knex('spend_budget_events').count({ n: '*' })).toEqual(
      rowsBefore,
    );
    await knex.migrate.latest(config);
    expect(
      await knex.schema.hasColumn('spend_budget_events', 'suppressed_before'),
    ).toBe(true);
    // every row that existed before reads 0
    expect(
      await knex('spend_budget_events').where('suppressed_before', '<>', 0),
    ).toHaveLength(0);
  });

  it('applies signals through the state machine: one alert per key, occurrences counted', async () => {
    const first = await store.applyAlertSignal(growth);
    const second = await store.applyAlertSignal({
      ...growth,
      observedAt: at(1),
      currentCost: 450,
    });
    expect(first.action).toBe('create');
    expect(second.action).toBe('update');
    const open = await store.listAlerts({ status: ['OPEN'] });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      occurrences: 2,
      currentCost: 450,
      status: 'OPEN',
    });
  });

  it('rejects a second open alert for the same key at the database level', async () => {
    const [row] = await knex('spend_alerts')
      .where({ status: 'OPEN' })
      .select('*');
    const { id: _id, ...copy } = row;
    await expect(knex('spend_alerts').insert(copy)).rejects.toThrow(/unique/i);
  });

  it('applies concurrent identical signals without creating duplicates', async () => {
    const s: AlertSignal = { ...growth, projectId: 'demo-project-002' };
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.applyAlertSignal({ ...s, observedAt: at(i) }),
      ),
    );
    const rows = await store.listAlerts({ projectIds: ['demo-project-002'] });
    expect(rows).toHaveLength(1);
    expect(rows[0].occurrences).toBe(8);
  });

  it('acknowledges with a note, and a repeated signal never reopens it', async () => {
    const [a] = await store.listAlerts({
      projectIds: ['demo-project-001'],
      status: ['OPEN'],
    });
    const acked = await store.acknowledgeAlert(
      a.id,
      'finops@example.com',
      'investigating',
      at(2),
    );
    expect(acked).toMatchObject({ ok: true });
    expect(
      await store.acknowledgeAlert(a.id, 'finops@example.com', 'again', at(3)),
    ).toEqual({ ok: false, error: 'invalid_transition' });
    expect(
      await store.acknowledgeAlert(a.id, 'finops@example.com', ' ', at(3)),
    ).toEqual({ ok: false, error: 'note_required' });
    expect(
      await store.acknowledgeAlert(999999, 'finops@example.com', 'x', at(3)),
    ).toEqual({ ok: false, error: 'not_found' });
    await store.applyAlertSignal({
      ...growth,
      severity: 'CRITICAL',
      observedAt: at(4),
    });
    const after = await store.getAlert(a.id);
    expect(after).toMatchObject({
      status: 'ACKNOWLEDGED',
      occurrences: 3,
      ackedBy: 'finops@example.com',
    });
    expect(after?.details.escalatedAfterAck).toBe('CRITICAL');
  });

  it('resolves stale alerts and then opens a new one for the same key', async () => {
    const resolved = await store.resolveStaleAlerts(at(100), '2026-11', 48);
    expect(resolved).toBeGreaterThanOrEqual(2);
    const again = await store.applyAlertSignal({
      ...growth,
      observedAt: at(101),
    });
    expect(again.action).toBe('create');
    const all = await store.listAlerts({ projectIds: ['demo-project-001'] });
    expect(all.map(x => x.status).sort()).toEqual(['OPEN', 'RESOLVED']);
  });

  it('upserts cost slices, sums month to date, and purges by retention', async () => {
    await store.upsertDailyCosts([
      { projectId: 'p-cost', usageDate: '2026-08-01', netCost: 5 },
      { projectId: 'p-cost', usageDate: '2026-11-01', netCost: 10 },
      { projectId: 'p-cost', usageDate: '2026-11-02', netCost: 20 },
    ]);
    await store.upsertDailyCosts([
      { projectId: 'p-cost', usageDate: '2026-11-02', netCost: 25 },
    ]);
    await store.upsertHourlyCosts([
      {
        projectId: 'p-cost',
        hourStart: new Date('2026-11-05T00:00:00Z'),
        netCost: 1.5,
      },
      {
        projectId: 'p-cost',
        hourStart: new Date('2026-11-01T00:00:00Z'),
        netCost: 2,
      },
    ]);
    expect(
      await store.dailyCosts('p-cost', '2026-11-01', '2026-11-30'),
    ).toEqual([
      { usageDate: '2026-11-01', netCost: 10 },
      { usageDate: '2026-11-02', netCost: 25 },
    ]);
    const purged = await store.purgeRetention(new Date('2026-11-05T12:00:00Z'));
    expect(purged).toEqual({ daily: 1, hourly: 1, topSkus: 0 });
  });

  it('keeps job runs and state', async () => {
    const id = await store.startJobRun('spend-scan', t0);
    await store.finishJobRun(id, 'succeeded', at(1), { projects: 3 });
    const [run] = await knex('spend_job_runs').select('*');
    expect(run).toMatchObject({ job_name: 'spend-scan', status: 'succeeded' });
    await store.setState(
      'billingExport.freshness',
      { exportTime: '2026-11-10T07:00:00Z' },
      t0,
    );
    expect(await store.getState('billingExport.freshness')).toEqual({
      exportTime: '2026-11-10T07:00:00Z',
    });
    expect(await store.getState('missing')).toBeUndefined();
  });

  it('lists every project it knows, from policies and cached costs, once each', async () => {
    await store.upsertDailyCosts([
      { projectId: 'demo-project-002', usageDate: '2026-11-01', netCost: 1 },
      { projectId: 'demo-project-001', usageDate: '2026-11-01', netCost: 1 },
    ]);
    const ids = await store.knownProjectIds();
    expect(ids).toEqual([...new Set(ids)].sort());
    expect(ids).toEqual(
      expect.arrayContaining(['demo-project-001', 'demo-project-002']),
    );
  });

  it('keeps one pending threshold request per project: a second one updates the first', async () => {
    const base = {
      projectId: 'demo-project-003',
      requesterEmail: 'owner@example.com',
      requestedThreshold: 9000,
      requestedCapMode: 'SOFT' as const,
      requestedMarginPct: null,
      justification: 'launch month',
      createdAt: at(1),
    };
    const first = await store.createThresholdRequest(base);
    expect(first.updated).toBe(false);
    const second = await store.createThresholdRequest({
      ...base,
      requestedThreshold: 12000,
      justification: 'launch month, two regions',
      createdAt: at(2),
    });
    expect(second).toEqual({ id: first.id, updated: true, conflict: false });
    const pending = await store.listThresholdRequests({
      projectIds: ['demo-project-003'],
      status: ['PENDING'],
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: first.id,
      requestedThreshold: 12000,
      justification: 'launch month, two regions',
      status: 'PENDING',
    });
  });

  it('serialises concurrent requests for one project into a single pending row', async () => {
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        store.createThresholdRequest({
          projectId: 'demo-project-404',
          requesterEmail: 'owner@example.com',
          requestedThreshold: 5000 + i,
          requestedCapMode: 'SOFT',
          requestedMarginPct: null,
          justification: `try ${i}`,
          createdAt: at(i),
        }),
      ),
    );
    expect(
      await store.listThresholdRequests({ projectIds: ['demo-project-404'] }),
    ).toHaveLength(1);
    expect(
      await store.listThresholdRequests({
        projectIds: ['demo-project-404'],
        requesterEmail: 'someone-else@example.com',
      }),
    ).toEqual([]);
  });

  /** Waits until a statement of another connection waits for a lock (deterministic interleaving). */
  async function untilBlocked() {
    for (let i = 0; i < 200; i++) {
      const { rows } = await knex.raw(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`,
      );
      if (rows[0].n > 0) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('no blocked statement');
  }

  it('retries a first insert that loses the race to a concurrent first signal (unique violation)', async () => {
    const signal: AlertSignal = { ...growth, projectId: 'demo-race-001' };
    const other = await knex.transaction();
    // The competitor's first insert, not committed yet: invisible to the store's SELECT … FOR UPDATE.
    await other('spend_alerts').insert({
      dedup_key: alertDedupKey(signal),
      project_id: signal.projectId,
      signal_type: signal.signalType,
      severity: signal.severity,
      period_key: signal.periodKey,
      status: 'OPEN',
      current_cost: 1,
      details_json: '{}',
      occurrences: 1,
      opened_at: t0,
      last_signal_at: t0,
    });
    const pending = store.applyAlertSignal({ ...signal, observedAt: at(1) });
    await untilBlocked(); // the store's insert waits on the unique index
    await other.commit();
    const result = await pending;
    expect(result.action).toBe('update');
    const rows = await store.listAlerts({ projectIds: ['demo-race-001'] });
    expect(rows).toHaveLength(1);
    expect(rows[0].occurrences).toBe(2);
  });

  it('does not resolve an alert whose signal arrived while the resolution ran', async () => {
    const signal: AlertSignal = { ...growth, projectId: 'demo-race-002' };
    const { id } = await store.applyAlertSignal(signal);
    const other = await knex.transaction();
    // A fresh signal locks the row and moves last_signal_at, not committed yet.
    await other('spend_alerts')
      .where({ id })
      .update({ last_signal_at: at(60) });
    const resolving = store.resolveStaleAlerts(at(50), '2026-11', 48);
    await untilBlocked(); // the guarded UPDATE waits for the row lock
    await other.commit();
    await resolving; // other stale alerts of this database may resolve; this one must not
    expect((await store.getAlert(id))?.status).toBe('OPEN');
  });

  it('records a budget notification and its signals in one transaction, once per message_id', async () => {
    const signal: AlertSignal = {
      projectId: 'demo-push-001',
      signalType: 'BUDGET',
      severity: 'WARNING',
      periodKey: '2026-11',
      thresholdPct: 90,
      basis: 'ACTUAL',
      currentCost: 900,
      observedAt: t0,
    };
    const event = {
      messageId: 'msg-concurrent-1',
      projectId: 'demo-push-001',
      budgetId: 'budget-push-1',
      costAmount: 900,
      budgetAmount: 1000,
      thresholdPct: 90,
      kind: 'ACTUAL',
      receivedAt: t0,
    };
    const outcomes = await Promise.all([
      store.recordBudgetNotification(event, [signal]),
      store.recordBudgetNotification(event, [signal]),
    ]);
    expect([...outcomes].sort()).toEqual(['duplicate', 'inserted']);
    const rows = await store.listAlerts({ projectIds: ['demo-push-001'] });
    expect(rows).toHaveLength(1);
    expect(rows[0].occurrences).toBe(1);
  });

  it('rolls the event back when a signal fails, so the redelivery is processed again', async () => {
    const event = {
      messageId: 'msg-rollback-1',
      projectId: 'demo-push-002',
      budgetId: 'budget-push-2',
      costAmount: 900,
      budgetAmount: 1000,
      thresholdPct: 90,
      kind: 'ACTUAL',
      receivedAt: t0,
    };
    const tooLong: AlertSignal = {
      ...growth,
      projectId: 'x'.repeat(200), // longer than the column: the database refuses it
    };
    await expect(
      store.recordBudgetNotification(event, [
        { ...growth, projectId: 'demo-push-002' },
        tooLong,
      ]),
    ).rejects.toThrow();
    expect(await store.hasBudgetEvent('msg-rollback-1')).toBe(false);
    expect(
      await store.listAlerts({ projectIds: ['demo-push-002'] }),
    ).toHaveLength(0);
  });

  it("refuses to overwrite another requester's pending request", async () => {
    const base = {
      projectId: 'demo-project-005',
      requestedCapMode: 'SOFT' as const,
      requestedMarginPct: null,
      justification: 'first',
      createdAt: at(1),
    };
    const first = await store.createThresholdRequest({
      ...base,
      requesterEmail: 'owner-a@example.com',
      requestedThreshold: 7000,
    });
    const second = await store.createThresholdRequest({
      ...base,
      requesterEmail: 'owner-b@example.com',
      requestedThreshold: 9000,
      justification: 'second',
    });
    expect(second).toEqual({ id: first.id, updated: false, conflict: true });
    const [pending] = await store.listThresholdRequests({
      projectIds: ['demo-project-005'],
      status: ['PENDING'],
    });
    expect(pending).toMatchObject({
      requesterEmail: 'owner-a@example.com',
      requestedThreshold: 7000,
      justification: 'first',
    });
  });

  it('topServices: the 3 most expensive services of the latest snapshot, most expensive first', async () => {
    const row = (serviceId: string, netCost: number, usageDate: string) => ({
      projectId: 'demo-project-005',
      usageDate,
      serviceId,
      skuId: '*',
      serviceDescription: `Service ${serviceId}`,
      skuDescription: null,
      netCost,
    });
    await store.upsertTopSkus([
      row('s-old', 999, '2026-11-09'),
      row('s1', 10, '2026-11-10'),
      row('s2', 40, '2026-11-10'),
      row('s3', 30, '2026-11-10'),
      row('s4', 20, '2026-11-10'),
    ]);
    const top = await store.topServices(['demo-project-005']);
    expect(top['demo-project-005'].map(s => [s.serviceId, s.netCost])).toEqual([
      ['s2', 40],
      ['s3', 30],
      ['s4', 20],
    ]);
  });
});
