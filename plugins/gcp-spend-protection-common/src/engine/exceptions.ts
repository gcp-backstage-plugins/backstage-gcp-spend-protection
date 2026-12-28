/**
 * What the exceptions FinOps gave until a date (#21) make apply over time. The one reading of it: the approval dialog,
 * the mails and the restoration itself ask here.
 */
import type { CapMode } from './guardrails';
import { addDays } from './billingMonth';
import { hardCapAmount } from './guardrails';

/** What of a policy decides where a project is stopped. @public */
export interface CapValues {
  monthlyThreshold: number;
  capMode: CapMode | null;
  hardCapMarginPct: number | null;
}

/** An exception that runs: its last day, and the values it gives. @public */
export interface DatedException<V extends CapValues = CapValues> {
  expiresOn: string;
  values: V;
}

/** The amount at which a project with these values is stopped; null: nothing stops it. @public */
export function stopsAt(v: CapValues): number | null {
  return v.capMode !== 'HARD' || v.hardCapMarginPct === null
    ? null
    : Math.round(
        hardCapAmount(v.monthlyThreshold, v.hardCapMarginPct) * 1e4,
      ) / 1e4;
}

/**
 * What applies on `day`: the last given of the exceptions that still run (`chain` is in the order they were given),
 * else what applied before the first of them.
 * @public
 */
export function appliesOn<V extends CapValues>(
  day: string,
  chain: ReadonlyArray<DatedException<V>>,
  base: V | null,
): V | null {
  for (let i = chain.length - 1; i >= 0; i--) {
    if (chain[i].expiresOn >= day) return chain[i].values;
  }
  return base;
}

/** A hard cap comes back: `after` stops the project, and sooner than `before`. @public */
export function bringsHardCapBack(
  before: CapValues | null,
  after: CapValues,
): boolean {
  const to = stopsAt(after);
  const from = before ? stopsAt(before) : null;
  return to !== null && (from === null || to < from);
}

/**
 * The days from tomorrow on which the end of an exception brings back a hard cap that stops sooner than the day before:
 * whatever brings it back, what applied before or an earlier exception that takes over.
 * @public
 */
export function hardCapReturns<V extends CapValues>(
  chain: ReadonlyArray<DatedException<V>>,
  base: V | null,
  today: string,
): Array<{ day: string; values: V }> {
  const ends = [...new Set(chain.map(c => c.expiresOn))]
    .filter(d => d >= today)
    .sort();
  const returns: Array<{ day: string; values: V }> = [];
  for (const last of ends) {
    const day = addDays(last, 1);
    const before = appliesOn(last, chain, base);
    const values = appliesOn(day, chain, base);
    if (values && bringsHardCapBack(before, values)) {
      returns.push({ day, values });
    }
  }
  return returns;
}
