/**
 * Decisions of hard-cap enforcement (ADR 0003, issue #23). Pure: whether a crossing needs a call to a provider, and
 * whether a hard cap can be shown as enforced.
 */

import { billingMonth } from './billingMonth';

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
  /** Billing month `YYYY-MM` of the crossing. */
  periodKey: string;
  /** `threshold × (1 + marginPct / 100)` of the crossing. */
  capAmount: number;
  provider: string;
  status: CapRecordStatus;
  /** Recorded while shadow mode was on. */
  shadow: boolean;
  attempts: number;
  nextAttemptAt: Date | null;
  /** A lift was asked: `enforce` is never sent again for this record. */
  liftRequestedAt?: Date | null;
  liftedAt?: Date | null;
  /** The cap amount of the policy when it was lifted, if higher than the record's: the lift holds up to it. */
  heldUpTo?: number | null;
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
 * Whether a lift holds a crossing: a cap of this month, or one lifted this month whatever its month, is not put back
 * unless the cap amount is raised above what it was at the lift.
 */
function liftHolds(
  records: readonly CapRecord[],
  periodKey: string,
  capAmount: number,
): boolean {
  return records.some(
    r =>
      r.status === 'lifted' &&
      (r.periodKey === periodKey ||
        (!!r.liftedAt && billingMonth(r.liftedAt) === periodKey)) &&
      Math.max(r.capAmount, r.heldUpTo ?? 0) >= capAmount,
  );
}

/**
 * One cap per crossing. A project holds at most one record in force; a crossing (month and cap amount) has at most one
 * record; a lift holds (see `liftHolds`); a record whose lift was asked is never sent to a provider again.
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
    record.liftRequestedAt ||
    // A provider was asked about it: shadow mode leaves it as it is.
    (args.shadow && !record.shadow) ||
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
  if (liftHolds(records, periodKey, capAmount)) return none;
  // A record whose lift was asked and that holds nothing is spent: its id is never enforced again.
  const month = records.filter(
    r => r.periodKey === periodKey && !r.liftRequestedAt,
  );
  const same = month.find(r => r.capAmount === capAmount);
  if (!same) return { action: 'create' };
  if (same.status === 'failed') return retry(same);
  if (same.status !== 'dry_run' || args.shadow) return none;
  // Recorded without acting: applied once shadow mode is off, or once another provider is chosen.
  return (same.shadow || same.provider !== provider) && !same.liftRequestedAt
    ? { action: 'retry', record: same }
    : none;
}

/**
 * Why the environment of a project, or a limit that moved since the save, keeps the plugin from capping it: a cap is
 * applied only at an amount the owner confirmed and that the configuration of today accepts.
 *
 * @public
 */
export type EnvironmentGap =
  | 'environment'
  | 'environment_changed'
  | 'environment_unknown'
  | 'margin_above_maximum'
  | 'below_minimum'
  | 'hard_admin_only';

/**
 * The environment of the project at the moment of the decision, against the one its policy was saved in and what the
 * configuration says of it now. Null: a hard cap may be applied.
 *
 * @public
 */
export function environmentGate(args: {
  saved: string | null;
  /** Undefined when it cannot be read. */
  current: string | undefined;
  environments: Readonly<
    Record<
      string,
      {
        allowedCapModes: string;
        maxHardCapMarginPct?: number;
        minSelfServiceThreshold?: number;
      }
    >
  >;
  /** The stored figures of the policy. */
  policy?: {
    monthlyThreshold: number;
    marginPct: number | null;
    /** FinOps saved it: the limits of self-service do not hold for it. */
    savedByAdmin: boolean;
  };
}): EnvironmentGap | null {
  const { saved, current, environments, policy } = args;
  if (!current) return 'environment_unknown';
  if (saved !== current) return 'environment_changed';
  if (!Object.prototype.hasOwnProperty.call(environments, current)) {
    return 'environment';
  }
  const env = environments[current];
  if (env.allowedCapModes === 'soft_only') return 'environment';
  if (!policy) return null;
  if ((policy.marginPct ?? 0) > (env.maxHardCapMarginPct ?? Infinity)) {
    return 'margin_above_maximum';
  }
  if (policy.savedByAdmin) return null;
  if (env.allowedCapModes === 'hard_admin_only') return 'hard_admin_only';
  return policy.monthlyThreshold < (env.minSelfServiceThreshold ?? 0)
    ? 'below_minimum'
    : null;
}

/** Why a hard cap is not enforced. @public */
export type HardCapGap =
  | 'shadow'
  | 'no_billing_export'
  | 'simulated_spend'
  | 'provider_unavailable'
  | 'dry_run_provider'
  | EnvironmentGap
  | 'configuration'
  | 'currency'
  | 'not_checked'
  | 'stale_export'
  | 'cap_unconfirmed'
  | 'lift_unconfirmed'
  | 'cap_failed'
  | 'lifted'
  /** The saved cap waits for the merge of the budget file (#96). */
  | 'waits_for_merge'
  /** Its change request was closed without a merge. */
  | 'merge_refused'
  | NativeArmingGap;

/** Why a Google spend cap is not armed (issue #25). @public */
export type NativeArmingGap =
  /** Neither the project nor its environment is allow-listed. */
  | 'not_allowed'
  | 'excluded'
  | 'not_armed'
  /** Somebody changed or removed it in Google: left as it is. */
  | 'by_hand';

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
  /** Why the project's environment, read now, keeps it from being capped. */
  environmentGap?: EnvironmentGap | null;
  /** A mistake in `enforcement`: no new cap. */
  configurationProblem?: boolean;
  /** The billing export's currency is not the policy's. */
  currencyMismatch?: boolean;
  check: EnforcementCheck | undefined;
  now: Date;
  /** A check older than this no longer says anything. */
  maxCheckAgeHours: number;
  /**
   * For a provider that arms a cap ahead of the crossing (Google spend caps): whether it is armed, or why not. The
   * billing export is then not asked about: Google measures the spend.
   */
  standing?: 'armed' | HardCapGap;
  /** The provider's allow-list or label keeps it off this project. */
  scopeGap?: 'not_allowed' | 'excluded';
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
  // A lift asked and not answered: whether anything is stopped is not known.
  if (held?.liftRequestedAt) return gap('lift_unconfirmed');
  if (held?.status === 'enforced') return { enforced: true };
  if (held) return gap('cap_unconfirmed');
  if (args.configurationProblem) return gap('configuration');
  if (args.shadowMode) return gap('shadow');
  if (args.standing) {
    if (args.simulatedSpend) return gap('simulated_spend');
    if (!args.provider.ready) return gap('provider_unavailable');
    if (args.environmentGap) return gap(args.environmentGap);
    return args.standing === 'armed' ? { enforced: true } : gap(args.standing);
  }
  if (!args.billingExport) return gap('no_billing_export');
  if (args.simulatedSpend) return gap('simulated_spend');
  if (!args.provider.ready) return gap('provider_unavailable');
  if (args.provider.id === 'dry-run') return gap('dry_run_provider');
  if (args.environmentGap) return gap(args.environmentGap);
  if (args.scopeGap) return gap(args.scopeGap);
  if (args.currencyMismatch) return gap('currency');
  const age = args.check
    ? args.now.getTime() - args.check.checkedAt.getTime()
    : Number.POSITIVE_INFINITY;
  if (age > args.maxCheckAgeHours * 3_600_000) return gap('not_checked');
  if (args.check!.refused) return gap('stale_export');
  if (args.crossing) {
    const { periodKey, capAmount } = args.crossing;
    const month = records.filter(
      r => r.periodKey === periodKey && !r.liftRequestedAt,
    );
    if (liftHolds(records, periodKey, capAmount)) return gap('lifted');
    // The provider was asked while active and stopped nothing.
    if (
      month.some(
        r =>
          r.status === 'dry_run' &&
          !r.shadow &&
          r.provider === args.provider.id,
      )
    ) {
      return gap('dry_run_provider');
    }
    if (month.some(r => r.status === 'failed' && r.capAmount === capAmount)) {
      return gap('cap_failed');
    }
  }
  return { enforced: true };
}
