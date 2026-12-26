/**
 * BigQuery queries on the standard usage cost export (ADR 0002). Columns per
 * https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage (read 2026-12-06):
 * `cost`, repeated `credits` (`amount`), `usage_start_time` (hourly windows), `project.id`, `export_time`,
 * `service.id` ("The ID of the service that the usage is associated with") and `service.description`.
 * Net cost = cost + sum of credit amounts, as in the official example queries (credits are shown as negative
 * amounts there). The table name comes from configuration only and is validated: identifiers cannot be bound.
 */
import {
  addDays,
  billingDay,
  billingDayStart,
  billingMonthStart,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { BigQueryQuery } from '@gcp-backstage/backstage-plugin-gcp-core-node';

const TABLE =
  /^[a-z][a-z0-9-]{4,28}[a-z0-9](?::[a-z0-9-]+)?\.[A-Za-z0-9_]{1,1024}\.[A-Za-z0-9_]{1,1024}$/;

export function quoteTable(name: string): string {
  if (!TABLE.test(name)) throw new Error('invalid billing export table name');
  return `\`${name}\``;
}

const NET_COST =
  'SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0))';
const HOUR = 3_600_000;

/**
 * Rows a scan query may return. Each query asks the reader for one row more (`maxRows`), so a result at the limit is
 * detected and the run fails instead of silently losing rows (review of LOT-001, finding 4; paging is not needed below
 * this size). gcp-core's reader also fails above `maxRows`.
 */
export const MAX_RESULT_ROWS = 100_000;

export interface CostQueries {
  daily: BigQueryQuery;
  hourly: BigQueryQuery;
  freshness: BigQueryQuery;
  /** Month-to-date net cost by service, top 3 per project (spec §4.1 "Top 3 Services/SKUs"). */
  services: BigQueryQuery;
}

export function buildCostQueries(options: {
  table: string;
  now: Date;
  baselineDays: number;
  location?: string;
  projectId?: string;
  /** `billingExport.maxBytesBilled`: a query above it fails without charge (`maximumBytesBilled`). */
  maxBytesBilled?: number;
}): CostQueries {
  const table = quoteTable(options.table);
  const nowMs = options.now.getTime();
  const monthStart = billingMonthStart(options.now);
  // Whole billing days: the baseline window and the day before it, or the month to date.
  const baselineStart = billingDayStart(
    addDays(billingDay(options.now), -(options.baselineDays + 1)),
  );
  const dailyFrom = new Date(
    Math.min(monthStart.getTime(), baselineStart.getTime()),
  );
  const hourlyFrom = new Date(Math.floor(nowMs / HOUR) * HOUR - 72 * HOUR);
  const common = {
    location: options.location,
    projectId: options.projectId,
    maxRows: MAX_RESULT_ROWS + 1,
    // Decimal string, as QueryRequest.maximumBytesBilled expects
    // (https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query).
    ...(options.maxBytesBilled !== undefined
      ? { maximumBytesBilled: String(options.maxBytesBilled) }
      : {}),
  };
  return {
    daily: {
      ...common,
      sql: `SELECT project.id AS project_id, FORMAT_DATE('%F', DATE(usage_start_time, 'America/Los_Angeles')) AS usage_date, ${NET_COST} AS net_cost
FROM ${table}
WHERE usage_start_time >= @from AND project.id IS NOT NULL
GROUP BY project_id, usage_date`,
      params: { from: dailyFrom },
    },
    hourly: {
      ...common,
      sql: `SELECT project.id AS project_id, TIMESTAMP_TRUNC(usage_start_time, HOUR) AS hour_start, ${NET_COST} AS net_cost
FROM ${table}
WHERE usage_start_time >= @from AND project.id IS NOT NULL
GROUP BY project_id, hour_start`,
      params: { from: hourlyFrom },
    },
    services: {
      ...common,
      sql: `SELECT project_id, service_id, service_description, net_cost FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY net_cost DESC) AS service_rank FROM (
    SELECT project.id AS project_id, service.id AS service_id, ANY_VALUE(service.description) AS service_description, ${NET_COST} AS net_cost
    FROM ${table}
    WHERE usage_start_time >= @from AND project.id IS NOT NULL
    GROUP BY project_id, service_id
  )
)
WHERE service_rank <= 3`,
      params: { from: monthStart },
    },
    freshness: {
      ...common,
      sql: `SELECT MAX(export_time) AS export_time FROM ${table} WHERE usage_start_time >= @from`,
      params: { from: hourlyFrom },
    },
  };
}

/**
 * What a hard-cap decision reads (ADR 0003, amendment of 2026-12-14): the same net cost as the scan, month to date per
 * project, with the export's currency, and the export's freshness.
 */
export function buildEnforcementQueries(options: {
  table: string;
  now: Date;
  location?: string;
  maxBytesBilled?: number;
}): { monthToDate: BigQueryQuery; freshness: BigQueryQuery } {
  const { freshness } = buildCostQueries({ ...options, baselineDays: 1 });
  const { sql: _, params: __, ...common } = freshness;
  return {
    freshness,
    monthToDate: {
      ...common,
      sql: `SELECT project.id AS project_id, ${NET_COST} AS month_to_date_net_cost, ANY_VALUE(currency) AS currency
FROM ${quoteTable(options.table)}
WHERE usage_start_time >= @from AND project.id IS NOT NULL
GROUP BY project_id`,
      // The billing month, as a cap counts it.
      params: { from: billingMonthStart(options.now) },
    },
  };
}

/** Month-to-date gross cost (credits not deducted) of the services a Google spend cap covers, per project. */
export function buildGrossServiceQuery(options: {
  table: string;
  now: Date;
  /** Cloud Billing service ids of `SPEND_CAP_SERVICES`, a fixed list. */
  services: readonly string[];
  location?: string;
  maxBytesBilled?: number;
}): BigQueryQuery {
  const { freshness } = buildCostQueries({ ...options, baselineDays: 1 });
  const { sql: _, params: __, ...common } = freshness;
  const ids = options.services
    .filter(s => /^[0-9A-F]{4}(-[0-9A-F]{4}){2}$/.test(s))
    .map(s => `'${s}'`)
    .join(', ');
  return {
    ...common,
    sql: `SELECT project.id AS project_id, service.id AS service_id, SUM(cost) AS gross_cost
FROM ${quoteTable(options.table)}
WHERE usage_start_time >= @from AND project.id IS NOT NULL AND service.id IN (${ids})
GROUP BY project_id, service_id`,
    params: { from: billingMonthStart(options.now) },
  };
}
