/**
 * An approval given until a date (#21) ends the day after it: what was saved before is saved again, the same way as
 * any change (a hard cap still waits for its merge). A policy saved by anybody since the approval is left alone.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  billingDay,
  EnvironmentPolicy,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { Decision, RequestDecisions } from '../store/RequestDecisions';
import { savePolicy } from '../store/savePolicy';
import type { ProjectPolicy } from '../store/SpendStore';
import type { TransactionalWrites } from '../store/transactionalWrites';
import { errorSummary } from '../util/errorSummary';

export const EXPIRY_ACTOR = 'system:spend-notify';

export interface ExpiryDeps {
  decisions: RequestDecisions;
  writes: TransactionalWrites;
  environments: Readonly<Record<string, EnvironmentPolicy>>;
  capAppliesOn: 'save' | 'merge';
  logger: LoggerService;
  now: () => Date;
}

/** The policy to save back, or null when nothing can be said. */
function restored(
  d: Decision,
  current: ProjectPolicy,
  environments: ExpiryDeps['environments'],
  now: Date,
): ProjectPolicy | null {
  const next = {
    ...current,
    updatedBy: EXPIRY_ACTOR,
    updatedAt: now,
  };
  if (d.previous) return { ...next, ...d.previous };
  // No policy before the approval: the highest a team may set itself, without a hard cap.
  const ceiling =
    environments[current.environment ?? '']?.maxSelfServiceThreshold;
  if (ceiling === undefined) return null;
  return {
    ...next,
    monthlyThreshold: ceiling,
    capMode: 'SOFT',
    hardCapMarginPct: null,
    savedByAdmin: false,
  };
}

export async function expireApprovals(deps: ExpiryDeps): Promise<void> {
  const now = deps.now();
  for (const d of await deps.decisions.due(billingDay(now))) {
    try {
      await deps.writes(async tx => {
        await tx.capGate.lock(d.projectId);
        if (!(await tx.decisions.end(d.requestId, now))) return;
        const current = await tx.store.getPolicy(d.projectId);
        const saidSince =
          !current || current.updatedAt.getTime() !== d.savedAt?.getTime();
        const next = saidSince
          ? null
          : restored(d, current, deps.environments, now);
        if (next) {
          await savePolicy(tx, next, {
            capAppliesOn: deps.capAppliesOn,
            actor: EXPIRY_ACTOR,
            now,
          });
          await tx.outbox.queueBudgetSync(d.projectId, now);
        }
        await tx.audit.append({
          actor: EXPIRY_ACTOR,
          action: 'threshold_request.expire',
          target: d.projectId,
          dryRun: false,
          details: {
            requestId: d.requestId,
            expiresOn: d.expiresOn,
            restored: next ? next.monthlyThreshold : null,
          },
        });
        // A policy saved since is what its authors wanted: nothing to tell.
        if (saidSince) return;
        await tx.decisions.owe(d.requestId, {
          to: d.mail.to,
          subject: `Budget exception of ${d.projectId} has ended`,
          text: next
            ? `The exception on ${d.projectId} was given until ${
                d.expiresOn
              }. The monthly threshold is back to ${next.monthlyThreshold} ${
                next.currency ?? ''
              }.`
            : `The exception on ${d.projectId} was given until ${d.expiresOn}, and no ceiling is configured to go back to: the threshold is unchanged. Ask FinOps.`,
        });
      });
    } catch (e) {
      deps.logger.warn(
        `exception of request ${d.requestId} not ended: ${errorSummary(e)}`,
      );
    }
  }
}
