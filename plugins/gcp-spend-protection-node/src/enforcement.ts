/**
 * The enforcement provider contract (spec §5.3, ADR 0003): what a hard cap does is a provider's business, when it is
 * applied and lifted is the plugin's. Built in: `dry-run` and `webhook`; a backend module adds its own.
 */
import { createExtensionPoint } from '@backstage/backend-plugin-api';

/** A JSON value a provider asks the plugin to keep with a cap and to give back on lift. @public */
export type PreCapState =
  | string
  | number
  | boolean
  | null
  | PreCapState[]
  | { [key: string]: PreCapState };

/** What `enforceCap` is told. @public */
export interface SpendCapContext {
  /**
   * Identifies this cap. A provider is called again with the same `capId` when its answer was not recorded (lost,
   * timeout, a stopped replica): it has to act once per `capId`.
   */
  capId: string;
  projectId: string;
  /** Billing month `YYYY-MM` of the crossing: from midnight US Pacific time. */
  periodKey: string;
  monthlyThreshold: number;
  hardCapMarginPct: number;
  /** `monthlyThreshold × (1 + hardCapMarginPct / 100)`. */
  capAmount: number;
  /** Month-to-date net cost read from the billing export for this decision. */
  currentSpend: number;
  currency: string;
  triggerReason: string;
  /** Always false: in shadow mode the plugin records the cap and calls no provider. */
  dryRun: boolean;
  /** Aborted at the deadline of the call: stop what is not done yet. See `GcpSpendEnforcementProvider`. */
  signal: AbortSignal;
}

/** @public */
export interface EnforceCapResult {
  /** `dry_run`: nothing was asked to stop. */
  status: 'enforced' | 'dry_run' | 'failed';
  actions: string[];
  error?: string;
  /**
   * With `failed`: true when nothing was changed for sure. Otherwise the plugin reads the cap as possibly applied:
   * shown as not confirmed, and liftable.
   */
  nothingApplied?: boolean;
  /** Kept by the plugin and given back to `liftCap`; at most 16 KiB of JSON. */
  preState?: PreCapState;
}

/** What `liftCap` is told about the cap it lifts. @public */
export interface LiftCapContext {
  capId: string;
  /** What `enforceCap` returned; absent when its answer was lost. */
  preState?: PreCapState;
  /** Aborted at the deadline of the call. */
  signal: AbortSignal;
}

/** @public */
export interface LiftCapResult {
  status: 'lifted' | 'failed';
  actions: string[];
  error?: string;
  /**
   * With `failed`: nothing went wrong, the lift is under way. The plugin asks again within minutes, without counting
   * an attempt.
   */
  pending?: boolean;
}

/**
 * A way to stop a project's spend and to start it again. It never unlinks billing (spec §5.3).
 *
 * The contract, which the plugin relies on (README of this package):
 *
 * - `capId` is the idempotency key: `enforceCap` acts once per `capId`, however often it is asked.
 * - Once `liftCap` was called for a `capId`, an `enforceCap` of that `capId`, late or still running, stops nothing.
 *   The plugin never sends one again.
 * - `liftCap` is safe to repeat, and also asked for a cap that stopped nothing. It answers `lifted` only once the
 *   project runs again.
 * - A call has a deadline (90 seconds), signalled by `signal`: past it the plugin no longer waits, reads the cap as
 *   not confirmed, and a provider should stop. An `enforced` that arrives later is still recorded.
 *
 * @public
 */
export interface GcpSpendEnforcementProvider {
  readonly id: string;
  /** Only reversible providers are accepted: a cap can always be lifted. */
  readonly reversible: boolean;
  enforceCap(ctx: SpendCapContext): Promise<EnforceCapResult>;
  /** Also called for a cap whose outcome is not known, and possibly again: it has to be safe to repeat. */
  liftCap(
    projectId: string,
    actorEmail: string,
    context: LiftCapContext,
  ): Promise<LiftCapResult>;
}

/** @public */
export interface GcpSpendEnforcementExtensionPoint {
  /** The id starts with `custom-`; select it with `gcpSpendProtection.enforcement.defaultProvider`. */
  addProvider(provider: GcpSpendEnforcementProvider): void;
}

/** @public */
export const gcpSpendEnforcementExtensionPoint =
  createExtensionPoint<GcpSpendEnforcementExtensionPoint>({
    id: 'gcp-spend-protection.enforcement',
  });
