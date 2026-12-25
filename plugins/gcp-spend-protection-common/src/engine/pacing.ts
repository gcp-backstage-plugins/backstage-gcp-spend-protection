/**
 * Pacing engine (spec §5.1, ADR 0005): compares month-to-date net spend with the elapsed share of the calendar
 * month Google bills (`billingMonth`). Pure: the clock is an argument, no I/O.
 */

import {
  addDays,
  billingDay,
  billingDayStart,
  billingMonth,
} from './billingMonth';

/** @public */
export type PacingMode = 'proportional' | 'weekly';

/** @public */
export interface PacingConfig {
  enabled: boolean;
  mode: PacingMode;
  /** Proportional rule: alert when spendRatio \> elapsedRatio * multiplier. */
  multiplier: number;
  /** Weekly rule: alert when spendRatio \> weekOfMonth * maxWeeklySharePct / 100. */
  maxWeeklySharePct: number;
  /** No alert while month-to-date net cost is below this floor (inclusive floor: at the floor, rules apply). */
  minCostFloor: number;
}

/** Pacing indicator shown in the UI (spec §4.1). @public */
export type PacingIndicator = 'ON_TRACK' | 'AHEAD' | 'WARNING' | 'CRITICAL';

/** @public */
export interface MonthProgress {
  /** `YYYY-MM` of the billing month (US Pacific time). */
  periodKey: string;
  daysInMonth: number;
  /** elapsedHoursInMonth / totalHoursInMonth, in [0, 1). */
  elapsedRatio: number;
  /** 1 for days 1–7, 2 for days 8–14, … 5 for days 29–31. */
  weekOfMonth: number;
}

/** Position of `now` in its billing month. @public */
export function monthProgress(now: Date): MonthProgress {
  const periodKey = billingMonth(now);
  const [year, month] = periodKey.split('-').map(Number);
  const start = billingDayStart(`${periodKey}-01`).getTime();
  // 32 days after its first day is in the next month, whatever the length.
  const end = billingDayStart(
    `${addDays(`${periodKey}-01`, 32).slice(0, 7)}-01`,
  ).getTime();
  const elapsedRatio = (now.getTime() - start) / (end - start);
  return {
    periodKey,
    daysInMonth: new Date(Date.UTC(year, month, 0)).getUTCDate(),
    elapsedRatio,
    weekOfMonth: Math.ceil(Number(billingDay(now).slice(8)) / 7),
  };
}

/** @public */
export interface PacingInput {
  now: Date;
  monthToDateNetCost: number;
  monthlyThreshold: number;
  config: PacingConfig;
}

/** @public */
export type PacingResult =
  | {
      ok: true;
      periodKey: string;
      alert: boolean;
      indicator: PacingIndicator;
      rule: PacingMode;
      spendRatio: number;
      elapsedRatio: number;
      /** The spend ratio above which the active rule fires. */
      limitRatio: number;
      belowFloor: boolean;
    }
  | {
      ok: false;
      error: 'invalid_threshold' | 'invalid_cost' | 'invalid_clock';
    };

/**
 * Evaluates the pacing rule of a project for the month that contains `now`.
 *
 * @public
 */
export function evaluatePacing(input: PacingInput): PacingResult {
  const { now, monthToDateNetCost, monthlyThreshold, config } = input;
  if (!Number.isFinite(now.getTime()))
    return { ok: false, error: 'invalid_clock' };
  if (!Number.isFinite(monthlyThreshold) || monthlyThreshold <= 0) {
    return { ok: false, error: 'invalid_threshold' };
  }
  if (!Number.isFinite(monthToDateNetCost))
    return { ok: false, error: 'invalid_cost' };

  const progress = monthProgress(now);
  const spendRatio = monthToDateNetCost / monthlyThreshold;
  const limitRatio =
    config.mode === 'weekly'
      ? (progress.weekOfMonth * config.maxWeeklySharePct) / 100
      : progress.elapsedRatio * config.multiplier;
  const belowFloor = monthToDateNetCost < config.minCostFloor;
  const ruleFires = spendRatio > limitRatio;
  const alert = config.enabled && ruleFires && !belowFloor;

  let indicator: PacingIndicator;
  if (spendRatio <= progress.elapsedRatio) indicator = 'ON_TRACK';
  // WARNING and CRITICAL mean "an alert fires": with pacing disabled or below the floor, ahead of pace is AHEAD.
  else if (!alert) indicator = 'AHEAD';
  else indicator = spendRatio >= 1 ? 'CRITICAL' : 'WARNING';

  return {
    ok: true,
    periodKey: progress.periodKey,
    alert,
    indicator,
    rule: config.mode,
    spendRatio,
    elapsedRatio: progress.elapsedRatio,
    limitRatio,
    belowFloor,
  };
}
