/**
 * Pure presentation helpers of the self-service page (issue #13): cap badge, share of the threshold, filters, money
 * and the wording of the backend's guardrail refusals. Kept out of the components so they are tested on their own.
 */
import type { ProjectSpend, HardCapStatus } from '../api/types';

/**
 * The words for every status of the page (pacing, alert level, budget sync, exception request, cap mode), one table
 * for all; the API keeps its codes.
 */
const STATUS_LABELS: Record<string, string> = {
  ON_TRACK: 'On track',
  AHEAD: 'Ahead of pace',
  WARNING: 'Warning',
  CRITICAL: 'Critical',
  INFO: 'Information',
  NONE: 'None',
  PENDING: 'Pending',
  SHADOW: 'Simulated (shadow mode)',
  SYNCED: 'Up to date',
  FAILED: 'Failed',
  REFUSED: 'Change refused',
  AWAITING_MERGE: 'Waiting for merge',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  SETTLED: 'Settled',
  SOFT: 'Soft',
  HARD: 'Hard',
};

/** A status in words; an unknown one is shown as is. */
export function statusLabel(status: string): string {
  return Object.prototype.hasOwnProperty.call(STATUS_LABELS, status)
    ? STATUS_LABELS[status]
    : status;
}

/** A text cut at its http(s) links, so that each can be drawn as one; closing punctuation stays outside. */
export function splitLinks(
  text: string,
): Array<{ text: string; href?: string }> {
  return text
    .split(/(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]}])/)
    .map((part, i) => {
      const href = i % 2 ? safeHref(part) : undefined;
      return href ? { text: part, href } : { text: part };
    })
    .filter(part => part.text);
}

const CHANGE_BADGE: Record<string, string> = {
  waiting: 'waits for merge',
  refused: 'not applied',
  differs: 'file differs',
};

type CapFigure = { capMode: 'SOFT' | 'HARD'; capAmount: number | null };

/** What the page says of a saved cap that is not in force, or of an open request that carries another (#96). */
export function capChangeText(
  p: ProjectSpend,
  currency: string | null,
): string | null {
  const change = p.capChange;
  if (!change) return null;
  const figure = ({ capMode, capAmount }: CapFigure) =>
    capMode === 'HARD' && capAmount !== null
      ? `a hard cap of ${formatMoney(capAmount, currency)}`
      : 'no hard cap';
  const { openRequest } = change;
  let other = '';
  if (openRequest) {
    const does =
      openRequest.onMerge === 'applies'
        ? 'merging it applies that'
        : 'merging it applies nothing, a later save cancelled it';
    other = `Another change request is still open and carries ${figure(
      openRequest.carries,
    )}: ${does}.`;
  }
  const held = figure(change.inForce);
  let text = '';
  if (change.state === 'refused') {
    text = `Not applied: the change request was closed without a merge. The cap stays: ${held}.`;
  } else if (change.state === 'differs') {
    text = `The budget file differs from what was saved (${change.detail}). The cap stays: ${held}.`;
  } else if (change.state === 'waiting') {
    let waits = 'Waits for a merge: its change request is not opened yet.';
    if (change.changeRequestUrl) {
      waits = 'Waits for the merge of the change request.';
    } else if (openRequest) {
      waits =
        'Waits for a merge: proposed once the open change request is merged or closed.';
    }
    text = `${waits} Until then: ${held}.`;
  }
  return [text, other].filter(Boolean).join(' ');
}

/**
 * Cap badge text: `Soft`, `Hard +N%`, `None`. A hard cap reads as active only when the backend says it is enforced:
 * otherwise `(shadow)` or `(not enforced)` (SUITE §5).
 */
export function capBadge(p: ProjectSpend, shadowMode: boolean): string {
  if (!p.policy) return 'None';
  const hard = p.policy.capMode === 'HARD';
  const label = hard ? `Hard +${p.hardCapMarginPct ?? 0}%` : 'Soft';
  // Saved, and not what is in force: never read as in force.
  const changed = p.capChange && CHANGE_BADGE[p.capChange.state];
  if (changed) return `${label} (${changed})`;
  if (hard && p.hardCap?.enforced) return label;
  if (shadowMode) return `${label} (shadow)`;
  return hard ? `${label} (not enforced)` : label;
}

/** What the page says of a cap that holds the project, or may hold it; null for none. */
export function capState(p: ProjectSpend): string | null {
  if (p.cap?.status === 'lift_unconfirmed') return 'lift not confirmed';
  if (p.cap?.status === 'enforced') {
    const paused = p.cap.pausedServices;
    if (paused?.length) return `capped: ${paused.join(', ')} paused`;
    const kept = p.cap.keptRunning;
    return kept ? `capped: ${kept} resource(s) left running` : 'capped';
  }
  if (p.cap?.status === 'unknown' || p.cap?.status === 'applying') {
    return 'cap not confirmed';
  }
  if (p.armedAtGoogle?.length) return 'a cap is still armed at Google';
  if (p.changedInGoogle?.length) return 'a cap was changed in Google';
  return null;
}

const NOT_ENFORCED: Record<string, string> = {
  shadow: 'the plugin is in shadow mode',
  no_billing_export: 'the billing export is not configured',
  simulated_spend: 'the spend is simulated',
  provider_unavailable: 'the enforcement provider is not available',
  dry_run_provider: 'the enforcement provider is a dry run',
  environment: 'the environment does not allow a hard cap',
  environment_changed:
    'the environment of the project changed since the cap was saved; save it again',
  environment_unknown: 'the environment of the project cannot be read',
  configuration: 'the enforcement configuration has a mistake',
  margin_above_maximum:
    "the saved margin is above today's maximum; save it again",
  below_minimum: "the saved amount is below today's minimum; save it again",
  hard_admin_only:
    'the environment now keeps hard caps to FinOps; FinOps has to save it',
  lift_unconfirmed: 'the lift of the last cap is not confirmed',
  currency: 'the billing export is in another currency',
  not_checked: 'the billing export has not been read yet',
  stale_export: 'the billing export is out of date or could not be read',
  not_allowed: 'the project is not in the list of projects that may be capped',
  excluded: 'the project is excluded from caps by a label',
  not_armed: 'the Google spend caps of this project are not set up yet',
  waits_for_merge: 'it waits for the merge of its change request',
  merge_refused: 'its change request was closed without a merge',
  by_hand:
    'a Google spend cap was changed or removed outside this page; save again to set it up',
};

/** The warning that goes before the impact text while nothing enforces hard caps; null when something does. */
export function notEnforcedWarning(
  status: HardCapStatus | undefined,
): string | null {
  if (status?.enforced) return null;
  const why = status?.reason && NOT_ENFORCED[status.reason];
  return `Not enforced today${why ? `: ${why}` : ''}.`;
}

/** Month-to-date spend as a percentage of the effective threshold; null without a positive threshold. */
export function percentOfThreshold(p: ProjectSpend): number | null {
  const t = p.effectiveThreshold;
  if (t === null || !(t > 0)) return null;
  return (p.monthToDateNetCost / t) * 100;
}

export interface ProjectFilters {
  environment?: string;
  pacing?: string;
  /** An alert level, or `NONE` for projects without an open alert. */
  alertLevel?: string;
}

export function filterProjects(
  projects: ProjectSpend[],
  f: ProjectFilters,
): ProjectSpend[] {
  return projects.filter(
    p =>
      (!f.environment || p.environment === f.environment) &&
      (!f.pacing || p.pacing?.indicator === f.pacing) &&
      (!f.alertLevel ||
        (f.alertLevel === 'NONE'
          ? p.alertLevel === null
          : p.alertLevel === f.alertLevel)),
  );
}

export function formatMoney(amount: number, currency: string | null): string {
  if (!currency) {
    return amount.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  return amount.toLocaleString('en-US', { style: 'currency', currency });
}

const GUARDRAIL_MESSAGES: Record<string, string> = {
  unknown_environment:
    'The environment of this project has no policy in the configuration; ask FinOps.',
  invalid_threshold: 'The threshold must be a positive amount.',
  below_minimum:
    'The threshold is below the minimum allowed for this environment.',
  justification_required:
    'A justification is required above the self-service ceiling.',
  hard_cap_not_allowed: 'A hard cap is not allowed in this environment.',
  confirmation_required: 'Confirm that you understand the hard-cap impact.',
  invalid_margin: 'The hard-cap margin is outside the allowed range.',
};

/** Text for a `POLICY_REJECTED` reason (common `GuardrailError`); an unknown reason is shown as is. */
export function guardrailMessage(reason: string): string {
  return GUARDRAIL_MESSAGES[reason] ?? `The change was refused (${reason}).`;
}

/**
 * Impact warning of a hard cap, after the configured enforcement provider (ADR 0003; decisions
 * `enforcement.native-cap-scope` and `enforcement.cloud-run-zero`). `amount` is the formatted cap amount.
 */
export function hardCapImpact(provider: string, amount: string): string {
  const never = ' Billing is never unlinked.';
  switch (provider) {
    case 'gcp-native-spend-cap':
      return `Each eligible service of the project that your organization selected (among Gemini API, Gemini Enterprise Agent Platform, Cloud Run, Cloud Run functions) gets its own Google spend cap of ${amount}: Google pauses that service when its own gross cost (before discounts and credits) reaches ${amount}, until the next month or a lift. The project total is not capped: several services can each spend up to ${amount}. Other services, such as virtual machines and storage, keep running and accruing charges.${never}`;
    case 'reversible-workload-stop':
      return `When the month-to-date spend reaches ${amount}, the project's running virtual machines are stopped and its Cloud Run services are scaled to zero instances, as far as your organization switched each on, until the cap is lifted; requests fail meanwhile. Resources that cannot be restored exactly (managed groups and Kubernetes nodes, Local SSD, Spot, temporary external address…) keep running, and so does everything else, storage included. Nothing is deleted.${never}`;
    case 'webhook':
      return `When the month-to-date spend reaches ${amount}, your organization's enforcement webhook is called to stop the project's workloads.${never}`;
    case 'dry-run':
      return `When the month-to-date spend reaches ${amount}, the cap is recorded and audited but nothing is stopped (dry run).${never}`;
    default:
      return `When the month-to-date spend reaches ${amount}, the enforcement provider ${provider} stops the project's workloads.${never}`;
  }
}

/** The services Google would pause at once with a spend cap of this amount (gross cost already there). */
export function pausedAtOnce(p: ProjectSpend, amount: number): string[] {
  return (p.serviceGross ?? [])
    .filter(s => amount > 0 && s.gross >= amount)
    .map(s => s.service);
}

/** The URL when it is http(s), else undefined: a link from another system never runs script (`javascript:`, `data:`). */
export function safeHref(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:'
      ? u.href
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One reading of a typed amount for the whole plugin: digits, with a decimal point. A comma is refused: "10,000" reads
 * as ten in one country and ten thousand in another.
 */
export function readAmount(
  text: string,
): { amount: number; error?: undefined } | { amount?: number; error?: string } {
  if (text.trim() === '') return {};
  if (!/^\s*(\d+(\.\d*)?|\.\d+)\s*$/.test(text)) {
    return { error: 'Enter an amount in digits, for example 1500.50.' };
  }
  if (/\.\d{3}\s*$/.test(text)) {
    const typed = text.trim();
    const thousands = Number(typed.replace('.', ''));
    return {
      error: `"${typed}" can be read two ways: write ${thousands} for the larger amount, ${Number(
        typed,
      ).toFixed(2)} for the smaller.`,
    };
  }
  const amount = Number(text);
  if (amount <= 0) return { error: 'Enter an amount above 0.' };
  if (!Number.isFinite(amount)) return { error: 'This amount is too large.' };
  return { amount };
}

/** An amount as the fields write it, so that `readAmount` reads it back: never three digits after the point. */
export function amountText(amount: number): string {
  const text = String(amount);
  return /\.\d{3}$/.test(text) ? `${text}0` : text;
}
