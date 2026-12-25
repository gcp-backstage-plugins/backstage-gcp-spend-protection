/**
 * Synthetic cost simulator (spec §7): deterministic hourly net costs for one project, from which the daily series,
 * the 6 h / 24 h windows and the month-to-date cost are derived, so every view is consistent. Used by the tests, the
 * dev app and the backend's simulated billing reader (SUITE.md §5 "Simulators"). No Math.random: a seeded PRNG.
 */

import {
  addDays,
  billingDay,
  billingDayStart,
  billingMonthStart,
} from '../engine/billingMonth';
import { monthProgress } from '../engine/pacing';

/** @public */
export type SimulationScenario = 'normal' | 'pacing-violation' | 'explosion';

/** @public */
export const SIMULATION_SCENARIOS: readonly SimulationScenario[] = [
  'normal',
  'pacing-violation',
  'explosion',
];

/** @public */
export interface SimulationInput {
  projectId: string;
  scenario: SimulationScenario;
  /** Monthly threshold the scenario is shaped against. */
  monthlyThreshold: number;
  now: Date;
  seed: string;
  /** Complete days of history before today (default 35, at least the 28-day baseline). */
  historyDays?: number;
  /** Relative noise of each hour, default 0.05. */
  noise?: number;
}

/** @public */
export interface SimulatedCosts {
  projectId: string;
  scenario: SimulationScenario;
  /** Complete billing days (US Pacific time) before today, oldest first. */
  dailyNetCosts: number[];
  /** The 72 complete hours before the current hour, oldest first. */
  hourly: Array<{ hourStart: Date; netCost: number }>;
  last24h: number;
  last6h: number;
  prev6h: number;
  monthToDateNetCost: number;
}

const HOUR = 3_600_000;

/** FNV-1a 32-bit hash of the seed. */
function hashSeed(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: small, fast, deterministic PRNG in [0, 1). */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** @public */
export function simulateProjectCosts(input: SimulationInput): SimulatedCosts {
  if (!SIMULATION_SCENARIOS.includes(input.scenario)) {
    throw new Error(`unknown scenario: ${String(input.scenario)}`);
  }
  const historyDays = Math.max(input.historyDays ?? 35, 28);
  const noise = input.noise ?? 0.05;
  const random = prng(
    hashSeed(`${input.seed}|${input.projectId}|${input.scenario}`),
  );

  const nowMs = input.now.getTime();
  const currentHour = Math.floor(nowMs / HOUR) * HOUR;
  const today = billingDay(input.now);
  const dayStart = (ago: number) =>
    billingDayStart(addDays(today, -ago)).getTime();
  const start = dayStart(historyDays);
  const monthStart = billingMonthStart(input.now).getTime();
  const { daysInMonth } = monthProgress(input.now);

  // Daily level, relative to the even share of the threshold: 0.8 stays on pace, 1.6 runs ahead without growing.
  const share = input.scenario === 'pacing-violation' ? 1.6 : 0.8;
  const hourlyLevel = ((input.monthlyThreshold / daysInMonth) * share) / 24;

  const hours: Array<{ hourStart: number; netCost: number }> = [];
  for (let t = start; t < currentHour; t += HOUR) {
    let cost = hourlyLevel * (1 + noise * (2 * random() - 1));
    if (input.scenario === 'explosion') {
      // The last 12 complete hours double every 2 hours (a runaway workload or a leaked key).
      const hoursAgo = (currentHour - t) / HOUR; // 1 for the latest complete hour
      if (hoursAgo <= 12) cost *= 2 ** ((12 - hoursAgo) / 2);
    }
    hours.push({ hourStart: t, netCost: Math.max(0, cost) });
  }

  const sum = (from: number, to: number) =>
    hours
      .filter(h => h.hourStart >= from && h.hourStart < to)
      .reduce((s, h) => s + h.netCost, 0);

  const dailyNetCosts: number[] = [];
  for (let ago = historyDays; ago > 0; ago--) {
    dailyNetCosts.push(sum(dayStart(ago), dayStart(ago - 1)));
  }

  const hourly = hours
    .slice(-72)
    .map(h => ({ hourStart: new Date(h.hourStart), netCost: h.netCost }));
  return {
    projectId: input.projectId,
    scenario: input.scenario,
    dailyNetCosts,
    hourly,
    last24h: sum(currentHour - 24 * HOUR, currentHour),
    last6h: sum(currentHour - 6 * HOUR, currentHour),
    prev6h: sum(currentHour - 12 * HOUR, currentHour - 6 * HOUR),
    monthToDateNetCost: sum(monthStart, currentHour),
  };
}
