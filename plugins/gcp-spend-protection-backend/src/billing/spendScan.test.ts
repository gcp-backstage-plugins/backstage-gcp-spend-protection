import { mockServices } from '@backstage/backend-test-utils';
import { createSimulatedBigQueryReader } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  readSpendProtectionConfig,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { Knex } from 'knex';
import { applyMigrations } from '../store/migrations';
import { createSpendStore, SpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { runSpendScan } from './spendScan';
import { simulatedBillingExportHandlers } from './simulatedExport';
import { MAX_RESULT_ROWS } from './queries';

const now = new Date('2026-11-20T10:30:00Z');
const config = (() => {
  const r = readSpendProtectionConfig({
    billingExport: {
      enabled: true,
      bigqueryTable: 'billing-project.billing_ds.export_v1',
    },
  });
  if (!r.configured) throw new Error();
  return r.config as SpendProtectionConfig;
})();

const projects = [
  {
    projectId: 'demo-normal',
    scenario: 'normal' as const,
    monthlyThreshold: 3000,
  },
  {
    projectId: 'demo-pacing',
    scenario: 'pacing-violation' as const,
    monthlyThreshold: 3000,
  },
  {
    projectId: 'demo-explosion',
    scenario: 'explosion' as const,
    monthlyThreshold: 3000,
  },
];

describeWithPostgres(
  'runSpendScan on PostgreSQL 16 with the simulated billing export',
  () => {
    let knex: Knex;
    let drop: () => Promise<void>;
    let store: SpendStore;

    beforeAll(async () => {
      ({ knex, drop } = await createTestDatabase());
      await applyMigrations(knex);
      store = createSpendStore(knex);
      for (const p of projects) {
        await store.upsertPolicy({
          projectId: p.projectId,
          environment: 'env-a',
          monthlyThreshold: p.monthlyThreshold,
          currency: 'EUR',
          capMode: 'SOFT',
          hardCapMarginPct: null,
          enforcementProvider: null,
          pacingEnabled: true,
          pacingConfig: null,
          budgetResourceName: null,
          updatedBy: 'owner@example.com',
          updatedAt: now,
        });
      }
    });
    afterAll(async () => drop?.());

    const bigQuery = createSimulatedBigQueryReader(
      simulatedBillingExportHandlers({ projects, now, seed: 'test' }),
    );
    const run = (at = now) =>
      runSpendScan({
        store,
        bigQuery,
        config,
        logger: mockServices.logger.mock(),
        now: () => at,
      });

    it('caches slices, raises a PACING alert and a CRITICAL GROWTH alert, and nothing for the normal project', async () => {
      const summary = await run();
      expect(summary).toMatchObject({ status: 'succeeded', projects: 3 });
      const alerts = await store.listAlerts({ status: ['OPEN'] });
      const by = (id: string) =>
        alerts
          .filter(a => a.projectId === id)
          .map(a => `${a.signalType}:${a.severity}`);
      expect(by('demo-normal')).toEqual([]);
      const top = await store.topServices(['demo-normal']);
      expect(top['demo-normal'].map(t => t.serviceId)).toEqual([
        'SIM-SERVICE-A',
        'SIM-SERVICE-B',
        'SIM-SERVICE-C',
      ]);
      // 1.6x the even share on day 20 of 30: over the budget already, so CRITICAL (ADR 0005 indicator)
      expect(by('demo-pacing')).toContain('PACING:CRITICAL');
      expect(by('demo-pacing').some(s => s.startsWith('GROWTH:CRITICAL'))).toBe(
        false,
      );
      expect(by('demo-explosion')).toContain('GROWTH:CRITICAL');
      expect(
        (await store.dailyCosts('demo-normal', '2026-10-01', '2026-11-30'))
          .length,
      ).toBeGreaterThanOrEqual(29);
      expect(await store.getState('billingExport.freshness')).toMatchObject({
        exportTime: expect.any(String),
      });
    });

    it('counts a second run as occurrences, never a second alert', async () => {
      await run(new Date(now.getTime() + 2 * 3_600_000));
      const growth = await store.listAlerts({
        projectIds: ['demo-explosion'],
        signalTypes: ['GROWTH'],
      });
      expect(growth).toHaveLength(1);
      expect(growth[0].occurrences).toBe(2);
    });

    it('records a failed run and keeps previous slices and alerts when BigQuery fails', async () => {
      const before = await store.listAlerts({ status: ['OPEN'] });
      const failing = {
        query: jest.fn(async () => {
          throw new Error('quota exceeded');
        }),
      };
      const summary = await runSpendScan({
        store,
        bigQuery: failing,
        config,
        logger: mockServices.logger.mock(),
        now: () => now,
      });
      expect(summary.status).toBe('failed');
      expect(await store.listAlerts({ status: ['OPEN'] })).toHaveLength(
        before.length,
      );
      const [last] = await knex('spend_job_runs')
        .orderBy('id', 'desc')
        .limit(1);
      expect(last.status).toBe('failed');
    });

    it('is skipped when the billing export is disabled', async () => {
      const summary = await runSpendScan({
        store,
        bigQuery,
        config: {
          ...config,
          billingExport: { ...config.billingExport, enabled: false },
        },
        logger: mockServices.logger.mock(),
        now: () => now,
      });
      expect(summary.status).toBe('skipped');
    });
  },
);

const DAY = 86_400_000;
const HOUR = 3_600_000;
const today = Math.floor(now.getTime() / DAY) * DAY;
const dateKey = (t: number) => new Date(t).toISOString().slice(0, 10);

describeWithPostgres('runSpendScan: guards of the engines', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let store: SpendStore;

  beforeEach(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
    store = createSpendStore(knex);
  });
  afterEach(async () => drop?.());

  const policyFor = (projectId: string, pacingEnabled: boolean) =>
    store.upsertPolicy({
      projectId,
      environment: 'env-a',
      monthlyThreshold: 3000,
      currency: 'EUR',
      capMode: 'SOFT',
      hardCapMarginPct: null,
      enforcementProvider: null,
      pacingEnabled,
      pacingConfig: null,
      budgetResourceName: null,
      updatedBy: 'owner@example.com',
      updatedAt: now,
    });

  const reader = (
    daily: Array<{ project_id: string; usage_date: string; net_cost: number }>,
    hourly: Array<{
      project_id: string;
      hour_start: string;
      net_cost: number;
    }> = [],
    services: Array<Record<string, unknown>> = [],
  ) =>
    createSimulatedBigQueryReader([
      { match: /MAX\(export_time\)/, rows: () => [] },
      { match: /service_rank/, rows: () => services },
      { match: /AS usage_date/, rows: () => daily },
      { match: /TIMESTAMP_TRUNC/, rows: () => hourly },
    ]);

  const scan = (bigQuery: ReturnType<typeof reader>, cfg = config) =>
    runSpendScan({
      store,
      bigQuery,
      config: cfg,
      logger: mockServices.logger.mock(),
      now: () => now,
    });

  it('builds the growth baseline from complete days only: the partial day is left out, no day is added', async () => {
    const daily = Array.from({ length: 10 }, (_, i) => ({
      project_id: 'demo-explosion',
      usage_date: dateKey(today - (10 - i) * DAY),
      net_cost: 100,
    }));
    daily.push({
      project_id: 'demo-explosion',
      usage_date: dateKey(today),
      net_cost: 5000,
    });
    const hourly = Array.from({ length: 24 }, (_, i) => ({
      project_id: 'demo-explosion',
      hour_start: new Date(
        Math.floor(now.getTime() / HOUR) * HOUR - (24 - i) * HOUR,
      ).toISOString(),
      net_cost: 100,
    }));
    expect((await scan(reader(daily, hourly))).status).toBe('succeeded');
    const [growth] = await store.listAlerts({
      projectIds: ['demo-explosion'],
      signalTypes: ['GROWTH'],
    });
    expect(growth.details).toMatchObject({
      historyDays: 10,
      baselineMedian: 100,
    });
  });

  it('takes the first day of the growth history whatever the order of the answer', async () => {
    const daily = Array.from({ length: 10 }, (_, i) => ({
      project_id: 'demo-explosion',
      usage_date: dateKey(today - (i + 1) * DAY),
      net_cost: 100,
    }));
    const hourly = Array.from({ length: 24 }, (_, i) => ({
      project_id: 'demo-explosion',
      hour_start: new Date(
        Math.floor(now.getTime() / HOUR) * HOUR - (24 - i) * HOUR,
      ).toISOString(),
      net_cost: 100,
    }));
    // The latest day first, the oldest in the middle.
    daily.push(...daily.splice(3, 4));
    await scan(reader(daily, hourly));
    const [growth] = await store.listAlerts({
      projectIds: ['demo-explosion'],
      signalTypes: ['GROWTH'],
    });
    expect(growth.details).toMatchObject({ historyDays: 10 });
  });

  it('replaces the cache from the earliest day of the answer, whatever its order', async () => {
    await store.upsertDailyCosts([
      { projectId: 'demo-normal', usageDate: '2026-11-10', netCost: 9 },
    ]);
    const row = (usage_date: string) => ({
      project_id: 'demo-explosion',
      usage_date,
      net_cost: 1,
    });
    await scan(
      reader([row('2026-11-18'), row('2026-11-09'), row('2026-11-12')]),
    );
    expect(
      await store.dailyCosts('demo-normal', '2026-11-01', '2026-11-30'),
    ).toEqual([]);
  });

  it('raises PACING only when both the project policy and the configuration enable it', async () => {
    const monthDays = Array.from({ length: 19 }, (_, i) => ({
      project_id: 'demo-pacing',
      usage_date: `2026-11-${String(i + 1).padStart(2, '0')}`,
      net_cost: 150,
    }));
    const pacing = async () =>
      (
        await store.listAlerts({
          projectIds: ['demo-pacing'],
          signalTypes: ['PACING'],
        })
      ).length;

    await policyFor('demo-pacing', false);
    await scan(reader(monthDays));
    expect(await pacing()).toBe(0);

    await policyFor('demo-pacing', true);
    await scan(reader(monthDays), {
      ...config,
      pacing: { ...config.pacing, enabled: false },
    });
    expect(await pacing()).toBe(0);

    await scan(reader(monthDays));
    expect(await pacing()).toBe(1);
  });

  it('fails the run instead of truncating when a query reaches the row limit', async () => {
    const big = Array.from({ length: MAX_RESULT_ROWS + 1 }, () => ({
      project_id: 'demo-normal',
      usage_date: dateKey(today - DAY),
      net_cost: 1,
    }));
    const summary = await scan(reader(big));
    expect(summary).toMatchObject({ status: 'failed' });
    expect((summary as { error: string }).error).toContain('row limit');
    expect(
      await store.dailyCosts('demo-normal', '2026-01-01', '2026-12-31'),
    ).toEqual([]);
  });

  it('fails the run when the reader refuses a result above maxRows', async () => {
    const summary = await scan({
      query: async () => {
        throw new Error('The query returned more than maxRows');
      },
    } as any);
    expect(summary.status).toBe('failed');
  });

  it('never copies raw provider error text into the run summary', async () => {
    const summary = await scan({
      query: async () => {
        // A made-up token, built so that secret scanners see none in this file.
        throw new Error(`denied for someone@example.com, token ${['ya29', 'secret'].join('.')}`);
      },
    } as any);
    expect(summary).toEqual({
      status: 'failed',
      error: 'INTERNAL: Internal error',
    });
    const runs = await knex('spend_job_runs').orderBy('id', 'desc').first();
    expect(JSON.stringify(runs)).not.toContain('example.com');
  });

  it('caches the top 3 services of each project, read back as the latest scan', async () => {
    await scan(
      reader(
        [],
        [],
        [
          {
            project_id: 'demo-normal',
            service_id: 'A1',
            service_description: 'Compute Engine',
            net_cost: 30,
          },
          {
            project_id: 'demo-normal',
            service_id: 'B2',
            service_description: 'BigQuery',
            net_cost: 70,
          },
        ],
      ),
    );
    expect(await store.topServices(['demo-normal', 'demo-pacing'])).toEqual({
      'demo-normal': [
        { serviceId: 'B2', description: 'BigQuery', netCost: 70 },
        { serviceId: 'A1', description: 'Compute Engine', netCost: 30 },
      ],
    });
  });
});

describeWithPostgres('the scan at the end of a month (#130)', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let store: SpendStore;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
    store = createSpendStore(knex);
    await store.upsertPolicy({
      projectId: 'demo-project-002',
      environment: 'env-a',
      monthlyThreshold: 100,
      currency: 'EUR',
      capMode: 'SOFT',
      hardCapMarginPct: null,
      enforcementProvider: null,
      pacingEnabled: true,
      pacingConfig: null,
      budgetResourceName: null,
      updatedBy: 'owner@example.com',
      updatedAt: now,
    });
    // What the version before cached: days cut at midnight UTC.
    await store.upsertDailyCosts([
      { projectId: 'demo-project-002', usageDate: '2026-12-01', netCost: 7 },
      { projectId: 'demo-project-002', usageDate: '2026-10-01', netCost: 3 },
      // The export holds nothing before the 29th: what was cached for those days stays.
      { projectId: 'demo-project-002', usageDate: '2026-11-28', netCost: 5 },
      // A project with no cost left on the first day the answer holds: its cached one goes.
      { projectId: 'demo-project-003', usageDate: '2026-11-29', netCost: 9 },
    ]);
    await store.upsertTopSkus([
      {
        projectId: 'demo-project-002',
        usageDate: '2026-12-01',
        serviceId: 'OLD',
        skuId: '*',
        serviceDescription: null,
        skuDescription: null,
        netCost: 7,
      },
    ]);
  });
  afterAll(async () => drop?.());

  // 03:00 UTC on 1 December: 30 November for Google.
  const at = new Date('2026-12-01T03:00:00Z');
  const bigQuery = createSimulatedBigQueryReader([
    {
      match: /service_rank/,
      rows: () => [
        {
          project_id: 'demo-project-002',
          service_id: 'NEW',
          service_description: 'New',
          net_cost: 160,
        },
      ],
    },
    { match: /MAX\(export_time\)/, rows: () => [] },
    {
      match: /AS usage_date/,
      rows: () =>
        ['2026-11-29', '2026-11-30'].map(usage_date => ({
          project_id: 'demo-project-002',
          usage_date,
          net_cost: 80,
        })),
    },
    { match: /TIMESTAMP_TRUNC/, rows: () => [] },
  ]);

  it('counts the month Google counts and replaces what was cached by UTC days', async () => {
    await runSpendScan({
      store,
      bigQuery,
      config,
      logger: mockServices.logger.mock(),
      now: () => at,
    });
    const alerts = await store.listAlerts({ projectIds: ['demo-project-002'] });
    expect(alerts.filter(a => a.signalType === 'PACING')).toMatchObject([
      { periodKey: '2026-11', currentCost: 160 },
    ]);
    expect(
      await store.dailyCosts('demo-project-002', '2026-01-01', '2026-12-31'),
    ).toEqual([
      // Older than what the scan reads: kept as it was.
      { usageDate: '2026-10-01', netCost: 3 },
      { usageDate: '2026-11-28', netCost: 5 },
      { usageDate: '2026-11-29', netCost: 80 },
      { usageDate: '2026-11-30', netCost: 80 },
    ]);
    expect(
      await store.dailyCosts('demo-project-003', '2026-01-01', '2026-12-31'),
    ).toEqual([]);
    // Today's snapshot is dated by the billing day: 30 November, not 1 December.
    expect(
      (
        await knex('spend_top_skus').select(knex.raw('usage_date::text as day'))
      ).map(r => r.day),
    ).toEqual(['2026-11-30']);
    expect(
      (await store.topServices(['demo-project-002']))['demo-project-002'].map(
        s => s.serviceId,
      ),
    ).toEqual(['NEW']);
  });

  it('keeps the cache when the export answers nothing', async () => {
    await runSpendScan({
      store,
      bigQuery: createSimulatedBigQueryReader([{ match: /./, rows: () => [] }]),
      config,
      logger: mockServices.logger.mock(),
      now: () => at,
    });
    expect(
      await store.dailyCosts('demo-project-002', '2026-01-01', '2026-12-31'),
    ).toHaveLength(4);
  });
});
