/**
 * Decisions of hard-cap enforcement (ADR 0003, issue #23). Pure: whether a crossing needs a call to a provider, and
 * whether a hard cap can be shown as enforced.
 */

/**
 * State of a cap record. `applying`: claimed, the provider's answer not recorded (lost, or the replica stopped).
 * `unknown`: the provider may or may not have acted. `failed`: nothing was applied. `dry_run`: nothing was asked to
 * stop.
 *
 * @public
 */
export type CapRecordStatus =
  | 'applying'
  | 'enforced'
  | 'unknown'
  | 'failed'
  | 'dry_run'
  | 'lifted';

/** One cap of one project, as the decisions read it. @public */
export interface CapRecord {
  /** UTC month `YYYY-MM` of the crossing. */
  periodKey: string;
  /** `threshold × (1 + marginPct / 100)` of the crossing. */
  capAmount: number;
  provider: string;
  status: CapRecordStatus;
  /** Recorded while shadow mode was on. */
  shadow: boolean;
  attempts: number;
  nextAttemptAt: Date | null;
}

/** What to do for a project whose spend reached its cap amount. @public */
export type CapPlan<R extends CapRecord = CapRecord> =
  | { action: 'none' }
  | { action: 'create' }
  | { action: 'retry'; record: R };

/** Records that hold the project: a provider acted, or may have. */
const IN_FORCE: CapRecordStatus[] = ['applying', 'enforced', 'unknown'];

/** The record of a project that is, or may be, stopping something. @public */
export function capInForce<R extends CapRecord>(
  records: readonly R[],
): R | undefined {
  return records.find(r => IN_FORCE.includes(r.status));
}

/**
 * One cap per crossing. A project holds at most one record in force; a crossing (month and cap amount) has at most one
 * record; a lifted cap is not put back in the same month unless the cap amount rose.
 *
 * @public
 */
export function planCap<R extends CapRecord>(args: {
  records: readonly R[];
  periodKey: string;
  capAmount: number;
  provider: string;
  shadow: boolean;
  now: Date;
  maxAttempts: number;
}): CapPlan<R> {
  const { records, periodKey, capAmount, provider, now } = args;
  const none = { action: 'none' } as const;
  const retry = (record: R): CapPlan<R> =>
    record.attempts >= args.maxAttempts ||
    (record.nextAttemptAt && record.nextAttemptAt > now)
      ? none
      : { action: 'retry', record };
  const held = capInForce(records);
  if (held) {
    // In doubt: the same call again, never another one.
    return held.status !== 'enforced' &&
      held.periodKey === periodKey &&
      held.capAmount === capAmount &&
      held.provider === provider &&
      !args.shadow
      ? retry(held)
      : none;
  }
  const month = records.filter(r => r.periodKey === periodKey);
  if (month.some(r => r.status === 'lifted' && r.capAmount >= capAmount)) {
    return none;
  }
  const same = month.find(r => r.capAmount === capAmount);
  if (!same) return { action: 'create' };
  if (same.status === 'failed') return retry(same);
  if (same.status !== 'dry_run' || args.shadow) return none;
  // Recorded without acting: applied once shadow mode is off, or once another provider is chosen.
  return same.shadow || same.provider !== provider
    ? { action: 'retry', record: same }
    : none;
}

/** Why a hard cap is not enforced. @public */
export type HardCapGap =
  | 'shadow'
  | 'no_billing_export'
  | 'simulated_spend'
  | 'provider_unavailable'
  | 'dry_run_provider'
  | 'environment'
  | 'currency'
  | 'not_checked'
  | 'stale_export'
  | 'cap_unconfirmed'
  | 'cap_failed'
  | 'lifted';

/** @public */
export type HardCapStatus =
  | { enforced: true }
  | { enforced: false; reason: HardCapGap };

/** The last evaluation of the enforcement job. @public */
export interface EnforcementCheck {
  checkedAt: Date;
  /** Why the whole run enforced nothing; null when the billing export was read and fresh. */
  refused: 'stale_export' | 'read_failed' | null;
}

/**
 * Whether a hard cap is enforced: it is in force, or the next crossing would call a provider that stops something.
 * Anything missing or unknown reads as not enforced.
 *
 * @public
 */
export function hardCapStatus(args: {
  shadowMode: boolean;
  billingExport: boolean;
  /** gcp-core's clients are simulated: the spend read is not real. */
  simulatedSpend: boolean;
  provider: { id: string; ready: boolean };
  /** False: the project's environment does not allow a hard cap any more. */
  environmentAllows?: boolean;
  /** The billing export's currency is not the policy's. */
  currencyMismatch?: boolean;
  check: EnforcementCheck | undefined;
  now: Date;
  /** A check older than this no longer says anything. */
  maxCheckAgeHours: number;
  /** The project's records and current crossing; omitted for the status of the installation. */
  crossing?: {
    records: readonly CapRecord[];
    periodKey: string;
    capAmount: number;
  };
}): HardCapStatus {
  const gap = (reason: HardCapGap) => ({ enforced: false, reason } as const);
  const records = args.crossing?.records ?? [];
  const held = capInForce(records);
  if (held?.status === 'enforced') return { enforced: true };
  if (held) return gap('cap_unconfirmed');
  if (args.shadowMode) return gap('shadow');
  if (!args.billingExport) return gap('no_billing_export');
  if (args.simulatedSpend) return gap('simulated_spend');
  if (!args.provider.ready) return gap('provider_unavailable');
  if (args.provider.id === 'dry-run') return gap('dry_run_provider');
  if (args.environmentAllows === false) return gap('environment');
  if (args.currencyMismatch) return gap('currency');
  const age = args.check
    ? args.now.getTime() - args.check.checkedAt.getTime()
    : Number.POSITIVE_INFINITY;
  if (age > args.maxCheckAgeHours * 3_600_000) return gap('not_checked');
  if (args.check!.refused) return gap('stale_export');
  if (args.crossing) {
    const { periodKey, capAmount } = args.crossing;
    const month = records.filter(r => r.periodKey === periodKey);
    if (month.some(r => r.status === 'lifted' && r.capAmount >= capAmount)) {
      return gap('lifted');
    }
    if (month.some(r => r.status === 'failed' && r.capAmount === capAmount)) {
      return gap('cap_failed');
    }
  }
  return { enforced: true };
}
