/**
 * Pure presentation helpers of the self-service page (issue #13): cap badge, share of the threshold, filters, money
 * and the wording of the backend's guardrail refusals. Kept out of the components so they are tested on their own.
 */
import type { ProjectSpend } from '../api/types';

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

/** Cap badge text: `Soft`, `Hard +N%`, `None`; suffixed `(shadow)` when writes are simulated (spec §4.1, SUITE §5). */
export function capBadge(p: ProjectSpend, shadowMode: boolean): string {
  if (!p.policy) return 'None';
  const label =
    p.policy.capMode === 'HARD' ? `Hard +${p.hardCapMarginPct ?? 0}%` : 'Soft';
  return shadowMode ? `${label} (shadow)` : label;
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
      return `Each eligible service of the project (Gemini API, Cloud Run, Cloud Run functions…) gets its own Google spend cap of ${amount}: the cap stops that service when its own gross cost reaches ${amount}. The project total is not capped: several services can each spend up to ${amount}.${never}`;
    case 'reversible-workload-stop':
      return `When the month-to-date spend reaches ${amount}, the project's Cloud Run services are scaled to zero instances (manual scaling) until the cap is lifted; requests fail meanwhile.${never}`;
    case 'webhook':
      return `When the month-to-date spend reaches ${amount}, your organization's enforcement webhook is called to stop the project's workloads.${never}`;
    case 'dry-run':
      return `When the month-to-date spend reaches ${amount}, the cap is recorded and audited but nothing is stopped (dry run).${never}`;
    default:
      return `When the month-to-date spend reaches ${amount}, the enforcement provider ${provider} stops the project's workloads.${never}`;
  }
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
