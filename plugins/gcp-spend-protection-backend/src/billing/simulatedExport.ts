/**
 * Simulated billing export for the dev app and tests (SUITE.md §5 "Simulators"): handlers for gcp-core's
 * `createSimulatedBigQueryReader` that answer the four queries of `queries.ts` from the seeded cost simulator.
 */
import type { BigQueryParam } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  simulateProjectCosts,
  SimulationScenario,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';

const DAY = 86_400_000;

export interface SimulatedExportProject {
  projectId: string;
  scenario: SimulationScenario;
  monthlyThreshold: number;
}

export function simulatedBillingExportHandlers(options: {
  projects: SimulatedExportProject[];
  now: Date;
  seed: string;
  /** Currency of the simulated export (default EUR). */
  currency?: string;
}): Array<{
  match: RegExp;
  rows: (params: Record<string, BigQueryParam>) => Record<string, unknown>[];
}> {
  const sims = options.projects.map(p =>
    simulateProjectCosts({
      ...p,
      now: options.now,
      seed: options.seed,
      historyDays: 40,
    }),
  );
  const today = Math.floor(options.now.getTime() / DAY) * DAY;
  const from = (params: Record<string, BigQueryParam>) =>
    params.from instanceof Date ? params.from.getTime() : 0;

  // Month-to-date cost split over three fixed demo services (ids and names are placeholders).
  const SERVICES = [
    { id: 'SIM-SERVICE-A', description: 'Simulated service A', share: 0.6 },
    { id: 'SIM-SERVICE-B', description: 'Simulated service B', share: 0.3 },
    { id: 'SIM-SERVICE-C', description: 'Simulated service C', share: 0.1 },
  ];

  return [
    {
      match: /month_to_date_net_cost/,
      rows: params =>
        sims.map(sim => ({
          project_id: sim.projectId,
          month_to_date_net_cost: sim.hourly
            .filter(h => h.hourStart.getTime() >= from(params))
            .reduce((sum, h) => sum + h.netCost, 0),
          currency: options.currency ?? 'EUR',
        })),
    },
    {
      match: /service_rank/,
      rows: params =>
        sims.flatMap(sim => {
          const since = from(params);
          const mtd = sim.hourly
            .filter(h => h.hourStart.getTime() >= since)
            .reduce((s, h) => s + h.netCost, 0);
          return SERVICES.map(svc => ({
            project_id: sim.projectId,
            service_id: svc.id,
            service_description: svc.description,
            net_cost: mtd * svc.share,
          }));
        }),
    },
    {
      match: /MAX\(export_time\)/,
      rows: () => [
        {
          export_time: new Date(
            options.now.getTime() - 3_600_000,
          ).toISOString(),
        },
      ],
    },
    {
      match: /DATE\(usage_start_time\)/,
      rows: params =>
        sims.flatMap(sim => {
          const days = sim.dailyNetCosts.map((netCost, i) => ({
            day: today - (sim.dailyNetCosts.length - i) * DAY,
            netCost,
          }));
          const partial = sim.hourly
            .filter(h => h.hourStart.getTime() >= today)
            .reduce((s, h) => s + h.netCost, 0);
          days.push({ day: today, netCost: partial });
          return days
            .filter(d => d.day >= from(params))
            .map(d => ({
              project_id: sim.projectId,
              usage_date: new Date(d.day).toISOString().slice(0, 10),
              net_cost: d.netCost,
            }));
        }),
    },
    {
      match: /TIMESTAMP_TRUNC\(usage_start_time, HOUR\)/,
      rows: params =>
        sims.flatMap(sim =>
          sim.hourly
            .filter(h => h.hourStart.getTime() >= from(params))
            .map(h => ({
              project_id: sim.projectId,
              hour_start: h.hourStart.toISOString(),
              net_cost: h.netCost,
            })),
        ),
    },
  ];
}
