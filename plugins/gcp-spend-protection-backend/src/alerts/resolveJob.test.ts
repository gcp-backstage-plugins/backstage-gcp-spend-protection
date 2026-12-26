import { mockServices } from '@backstage/backend-test-utils';
import { Knex } from 'knex';
import { applyMigrations } from '../store/migrations';
import { createSpendStore, SpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { ALERT_RESOLVE_JOB, runAlertResolution } from './resolveJob';

describeWithPostgres('alert-resolve job on PostgreSQL 16', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let store: SpendStore;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
    store = createSpendStore(knex);
  });
  afterAll(async () => drop?.());

  it('resolves a BUDGET alert of a past period without any billing export scan, and records the run', async () => {
    const { id } = await store.applyAlertSignal({
      projectId: 'demo-project-001',
      signalType: 'BUDGET',
      severity: 'WARNING',
      periodKey: '2026-10',
      thresholdPct: 90,
      basis: 'ACTUAL',
      currentCost: 900,
      observedAt: new Date('2026-10-30T10:00:00Z'),
    });
    const summary = await runAlertResolution({
      store,
      quietHours: 48,
      logger: mockServices.logger.mock(),
      now: () => new Date('2026-11-02T10:00:00Z'),
    });
    expect(summary).toEqual({ status: 'succeeded', resolved: 1 });
    expect((await store.getAlert(id))?.status).toBe('RESOLVED');
    const [run] = await knex('spend_job_runs').where({
      job_name: ALERT_RESOLVE_JOB,
    });
    expect(run.status).toBe('succeeded');
  });

  it('records a failure without the raw error text', async () => {
    const failing: SpendStore = {
      ...store,
      resolveStaleAlerts: async () => {
        throw new Error('connection to db.example.com refused for user admin');
      },
    };
    const summary = await runAlertResolution({
      store: failing,
      quietHours: 48,
      logger: mockServices.logger.mock(),
      now: () => new Date('2026-11-02T11:00:00Z'),
    });
    expect(summary).toEqual({
      status: 'failed',
      error: 'INTERNAL: Internal error',
    });
    const run = await knex('spend_job_runs')
      .where({ job_name: ALERT_RESOLVE_JOB })
      .orderBy('id', 'desc')
      .first();
    expect(run.status).toBe('failed');
    expect(JSON.stringify(run)).not.toContain('example.com');
  });

  const signal = (projectId: string, periodKey: string, at: string) => ({
    projectId,
    signalType: 'GROWTH' as const,
    severity: 'WARNING' as const,
    periodKey,
    currentCost: 1,
    observedAt: new Date(at),
  });
  const resolveAt = (at: string) =>
    runAlertResolution({
      store,
      quietHours: 48,
      logger: mockServices.logger.mock(),
      now: () => new Date(at),
    });

  it.each([
    ['winter', '2026-12-01T07:59:00Z', '2026-12-01T08:00:00Z', '2026-11'],
    ['summer', '2027-07-01T06:59:00Z', '2027-07-01T07:00:00Z', '2027-06'],
  ])(
    "keeps an alert until Google's month ends (%s)",
    async (_season, before, after, period) => {
      const { id } = await store.applyAlertSignal(
        signal(`demo-project-${period}`, period, before),
      );
      await resolveAt(before);
      expect((await store.getAlert(id))?.status).toBe('OPEN');
      await resolveAt(after);
      expect(await store.getAlert(id)).toMatchObject({
        status: 'RESOLVED',
        resolution: 'new_period',
      });
    },
  );

  it('keeps an alert stored under the UTC month, ahead of the billing month at the upgrade', async () => {
    const { id } = await store.applyAlertSignal(
      signal('demo-project-003', '2028-01', '2028-01-01T03:00:00Z'),
    );
    await resolveAt('2028-01-01T04:00:00Z');
    expect((await store.getAlert(id))?.status).toBe('OPEN');
  });
});
