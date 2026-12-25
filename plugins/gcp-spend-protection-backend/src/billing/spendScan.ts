/**
 * `spend-scan` job (spec §5.1–§5.2, ADR 0002): reads the billing export, caches daily and hourly slices, runs the
 * pacing and growth engines, applies their signals through the alert state machine, purges old slices and records
 * the export freshness. Stale alerts are resolved by their own job (`alert-resolve`), so BUDGET alerts also resolve
 * without a billing export. The caller holds the advisory lock.
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { errorSummary } from '../util/errorSummary';
import { LoggerService } from '@backstage/backend-plugin-api';
import type { BigQueryReader } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  AlertSignal,
  detectGrowth,
  evaluatePacing,
  addDays,
  billingDay,
  monthProgress,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { SpendStore } from '../store/SpendStore';
import { buildCostQueries, MAX_RESULT_ROWS } from './queries';

export const SPEND_SCAN_JOB = 'spend-scan';
export const FRESHNESS_STATE_KEY = 'billingExport.freshness';

const HOUR = 3_600_000;

export interface SpendScanDeps {
  store: SpendStore;
  bigQuery: BigQueryReader;
  config: SpendProtectionConfig;
  logger: LoggerService;
  now: () => Date;
}

export type SpendScanSummary =
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string }
  | {
      status: 'succeeded';
      projects: number;
      signals: number;
      exportTime: string | null;
    };

const toNumber = (v: unknown) => {
  const n = Number(v);
  if (!Number.isFinite(n))
    throw new Error('non-numeric cost in the billing export result');
  return n;
};
const toDateKey = (v: unknown) =>
  (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);
const toTime = (v: unknown) => {
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  if (!Number.isFinite(t))
    throw new Error('invalid timestamp in the billing export result');
  return t;
};

export async function runSpendScan(
  deps: SpendScanDeps,
): Promise<SpendScanSummary> {
  const { config, store, logger } = deps;
  if (!config.billingExport.enabled || !config.billingExport.bigqueryTable) {
    return { status: 'skipped', reason: 'billing export disabled' };
  }
  const now = deps.now();
  const runId = await store.startJobRun(SPEND_SCAN_JOB, now);
  try {
    const q = buildCostQueries({
      table: config.billingExport.bigqueryTable,
      now,
      baselineDays: config.growthDetection.baselineDays,
      location: config.billingExport.location,
      maxBytesBilled: config.billingExport.maxBytesBilled,
    });
    const [dailyRows, hourlyRows, freshRows, serviceRows] = await Promise.all([
      deps.bigQuery.query<Record<string, unknown>>(q.daily),
      deps.bigQuery.query<Record<string, unknown>>(q.hourly),
      deps.bigQuery.query<Record<string, unknown>>(q.freshness),
      deps.bigQuery.query<Record<string, unknown>>(q.services),
    ]);
    for (const [name, rows] of [
      ['daily', dailyRows],
      ['hourly', hourlyRows],
      ['services', serviceRows],
    ] as const) {
      if (rows.length > MAX_RESULT_ROWS) {
        throw new GcpCoreError(
          'INTERNAL',
          `the ${name} billing export query reached the row limit (${MAX_RESULT_ROWS}); nothing was cached`,
        );
      }
    }
    const daily = dailyRows.map(r => ({
      projectId: String(r.project_id),
      usageDate: toDateKey(r.usage_date),
      netCost: toNumber(r.net_cost),
    }));
    const hourly = hourlyRows.map(r => ({
      projectId: String(r.project_id),
      hourStart: new Date(toTime(r.hour_start)),
      netCost: toNumber(r.net_cost),
    }));
    const today = billingDay(now);
    // What was cached for the days read again is replaced: a cost that left a day leaves it in the cache too.
    await store.replaceDailyCosts(
      billingDay(q.daily.params!.from as Date),
      today,
      daily,
    );
    await store.upsertHourlyCosts(hourly);
    // Month-to-date top services, stored as today's snapshot (sku_id '*' = the whole service).
    await store.upsertTopSkus(
      serviceRows.map(r => ({
        projectId: String(r.project_id),
        usageDate: today,
        serviceId: String(r.service_id),
        skuId: '*',
        serviceDescription:
          r.service_description === null || r.service_description === undefined
            ? null
            : String(r.service_description),
        skuDescription: null,
        netCost: toNumber(r.net_cost),
      })),
    );

    const policies = new Map(
      (await store.listPolicies()).map(p => [p.projectId, p]),
    );
    const projectIds = new Set<string>([
      ...policies.keys(),
      ...daily.map(d => d.projectId),
    ]);
    const progress = monthProgress(now);
    const currentHour = Math.floor(now.getTime() / HOUR) * HOUR;

    let signals = 0;
    for (const projectId of projectIds) {
      const days = daily.filter(d => d.projectId === projectId);
      const hours = hourly.filter(h => h.projectId === projectId);
      const raised: AlertSignal[] = [];

      // Growth: complete days only (the latest partial day is excluded, spec §5.2), zero-filled from the first
      // day with data, so a day without cost counts as 0 and not as missing history.
      const complete = days
        .filter(d => d.usageDate < today)
        .sort((a, b) => a.usageDate.localeCompare(b.usageDate));
      const series: number[] = [];
      if (complete.length > 0) {
        const byDate = new Map(complete.map(d => [d.usageDate, d.netCost]));
        for (let d = complete[0].usageDate; d < today; d = addDays(d, 1)) {
          series.push(byDate.get(d) ?? 0);
        }
      }
      const window = (from: number, to: number) =>
        hours
          .filter(
            h => h.hourStart.getTime() >= from && h.hourStart.getTime() < to,
          )
          .reduce((s, h) => s + h.netCost, 0);
      const growth = detectGrowth({
        dailyNetCosts: series,
        last24h: window(currentHour - 24 * HOUR, currentHour),
        last6h: window(currentHour - 6 * HOUR, currentHour),
        prev6h: window(currentHour - 12 * HOUR, currentHour - 6 * HOUR),
        config: config.growthDetection,
      });
      if (config.growthDetection.enabled && growth.severity !== 'NONE') {
        raised.push({
          projectId,
          signalType: 'GROWTH',
          severity: growth.severity,
          periodKey: progress.periodKey,
          currentCost: window(currentHour - 24 * HOUR, currentHour),
          observedAt: now,
          details: {
            reason: growth.reason,
            growthFactor: growth.growthFactor,
            robustZ: growth.robustZ,
            doublingTimeHours: growth.doublingTimeHours,
            baselineMedian: growth.baselineMedian,
            historyDays: growth.historyDays,
          },
        });
      }

      const policy = policies.get(projectId);
      if (policy && policy.pacingEnabled && config.pacing.enabled) {
        const monthToDate = days
          .filter(d => d.usageDate.startsWith(progress.periodKey))
          .reduce((s, d) => s + d.netCost, 0);
        const pacing = evaluatePacing({
          now,
          monthToDateNetCost: monthToDate,
          monthlyThreshold: policy.monthlyThreshold,
          config: { ...config.pacing, ...(policy.pacingConfig ?? {}) },
        });
        if (pacing.ok && pacing.alert) {
          raised.push({
            projectId,
            signalType: 'PACING',
            severity: pacing.indicator === 'CRITICAL' ? 'CRITICAL' : 'WARNING',
            periodKey: pacing.periodKey,
            currentCost: monthToDate,
            observedAt: now,
            details: {
              rule: pacing.rule,
              spendRatio: pacing.spendRatio,
              limitRatio: pacing.limitRatio,
            },
          });
        }
      }
      for (const s of raised) await store.applyAlertSignal(s);
      signals += raised.length;
    }

    await store.purgeRetention(now);
    const exportTime = freshRows[0]?.export_time
      ? new Date(toTime(freshRows[0].export_time)).toISOString()
      : null;
    await store.setState(
      FRESHNESS_STATE_KEY,
      { exportTime, scannedAt: now.toISOString() },
      now,
    );
    const summary = {
      status: 'succeeded' as const,
      projects: projectIds.size,
      signals,
      exportTime,
    };
    await store.finishJobRun(runId, 'succeeded', deps.now(), summary);
    return summary;
  } catch (e) {
    const error = errorSummary(e);
    logger.error(`${SPEND_SCAN_JOB} failed: ${error}`);
    await store.finishJobRun(runId, 'failed', deps.now(), { error });
    return { status: 'failed', error };
  }
}
