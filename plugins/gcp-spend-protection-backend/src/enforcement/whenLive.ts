/**
 * What the first live runs would do to a project, asked while the plugin is in shadow mode (#21). Nothing is returned
 * only where it is known that nothing would be stopped; whatever keeps the plugin from knowing is said, with its reason.
 */
import {
  billingMonth,
  capInForce,
  CapValues,
  EnvironmentGap,
  planCap,
  stopsAt,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { MAX_ATTEMPTS } from './enforceJob';

/** Why it cannot be said whether a project would be stopped. */
export type WhenLiveUnknown =
  | 'google_spend_cap'
  | 'lift_unconfirmed'
  | 'cap_unconfirmed'
  | 'cap_failed'
  | 'configuration'
  | 'no_billing_export'
  | 'simulated_spend'
  | 'provider_unavailable'
  | 'environment_unknown'
  | 'stale_export'
  | 'read_failed'
  | 'enforce_caps_never_ran'
  | 'enforce_caps_failed'
  | 'enforce_caps_outdated'
  | 'spend_scan_never_ran'
  | 'spend_scan_failed'
  | 'spend_scan_outdated';

type Records = Parameters<typeof planCap>[0]['records'];

export type WhenLive =
  | { whenLive: 'stops' | 'stops_once_merged' }
  | { whenLive: 'unknown'; whenLiveReason: WhenLiveUnknown };

/** The finished runs of one job: how the last one ended, and when one last succeeded. */
export interface JobHistory {
  lastStatus?: string;
  succeededAt?: Date;
}

export interface LiveCap {
  values: CapValues;
  /** Why its environment keeps it from being applied, as read now. */
  environmentGap: EnvironmentGap | null;
}

export interface WhenLiveArgs {
  /** The cap a live run applies now; differs from `saved` while the saved one waits for its merge. */
  inForce: LiveCap;
  saved: LiveCap;
  records: Records;
  /** Month-to-date spend, as `spend-scan` last read it. */
  spend: number;
  providerId: string;
  /** Google enforces its spend caps itself, on its own figures. */
  googleSpendCap: boolean;
  providerReady: boolean;
  configurationProblem: boolean;
  billingExport: boolean;
  simulatedSpend: boolean;
  /** The provider's allow-list or label keeps it off this project. */
  outOfScope: boolean;
  /** The inventory could be read: without it the allow-list cannot be asked. */
  inventoryRead: boolean;
  currencyMismatch: boolean;
  /** What kept the last run of `enforce-caps` from using the billing export. */
  exportRefused: 'read_failed' | 'stale_export' | null;
  enforceCaps: JobHistory;
  spendScan: JobHistory;
  now: Date;
  maxAgeMs: number;
}

/** Why what a job last read says nothing of now. */
function jobGap(
  job: 'enforce_caps' | 'spend_scan',
  history: JobHistory,
  now: Date,
  maxAgeMs: number,
): WhenLiveUnknown | null {
  if (!history.lastStatus) return `${job}_never_ran`;
  if (history.lastStatus !== 'succeeded' || !history.succeededAt) {
    return `${job}_failed`;
  }
  // Too old, or read in the month before: the spend of a month starts at nothing.
  const old =
    now.getTime() - history.succeededAt.getTime() > maxAgeMs ||
    billingMonth(history.succeededAt) !== billingMonth(now);
  return old ? `${job}_outdated` : null;
}

type Verdict = 'stops' | 'no' | WhenLiveUnknown;

/** A time after any delay between two tries: what is tried later counts too. */
const LATER = new Date(8.64e15);

/** One cap, the one in force or the saved one. */
function verdict(cap: LiveCap, args: WhenLiveArgs): Verdict {
  const amount = stopsAt(cap.values);
  if (amount === null) return 'no';
  if (cap.environmentGap === 'environment_unknown') {
    return 'environment_unknown';
  }
  if (cap.environmentGap) return 'no';
  if (args.outOfScope || args.currencyMismatch) return 'no';
  // What the live run would do of this crossing, by the rules of the job: a lift that holds, a provider that answered
  // while live that it stops nothing, tries all spent.
  const plan = planCap({
    records: args.records,
    periodKey: billingMonth(args.now),
    capAmount: amount,
    provider: args.providerId,
    shadow: false,
    now: LATER,
    maxAttempts: MAX_ATTEMPTS,
  });
  if (plan.action === 'none' || args.spend < amount) return 'no';
  // A call that was refused is made again: it may be refused again.
  return plan.action === 'retry' && plan.record.status === 'failed'
    ? 'cap_failed'
    : 'stops';
}

/** What keeps anything from being said of any project, or of this one, whatever its figures. */
function cannotTell(args: WhenLiveArgs): WhenLiveUnknown | null {
  if (args.googleSpendCap) return 'google_spend_cap';
  if (args.configurationProblem) return 'configuration';
  if (!args.billingExport) return 'no_billing_export';
  if (args.simulatedSpend) return 'simulated_spend';
  if (!args.providerReady) return 'provider_unavailable';
  if (!args.inventoryRead) return 'environment_unknown';
  if (args.exportRefused) return args.exportRefused;
  return (
    jobGap('enforce_caps', args.enforceCaps, args.now, args.maxAgeMs) ??
    jobGap('spend_scan', args.spendScan, args.now, args.maxAgeMs)
  );
}

export function whenLive(args: WhenLiveArgs): WhenLive | undefined {
  const unknown = (whenLiveReason: WhenLiveUnknown) =>
    ({ whenLive: 'unknown', whenLiveReason } as const);
  // No hard cap, in force or saved: nothing can stop the project.
  if (
    stopsAt(args.inForce.values) === null &&
    stopsAt(args.saved.values) === null
  ) {
    return undefined;
  }
  const held = capInForce(args.records);
  if (held?.liftRequestedAt) return unknown('lift_unconfirmed');
  // Stopped already: a live run stops nothing more.
  if (held?.status === 'enforced') return undefined;
  if (held) return unknown('cap_unconfirmed');
  // A provider that only records stops nothing, whatever else is true.
  if (args.providerId === 'dry-run') return undefined;
  const gap = cannotTell(args);
  if (gap) return unknown(gap);
  const now = verdict(args.inForce, args);
  if (now === 'stops') return { whenLive: 'stops' };
  if (now !== 'no') return unknown(now);
  const merged = verdict(args.saved, args);
  if (merged === 'stops') return { whenLive: 'stops_once_merged' };
  return merged === 'no' ? undefined : unknown(merged);
}
