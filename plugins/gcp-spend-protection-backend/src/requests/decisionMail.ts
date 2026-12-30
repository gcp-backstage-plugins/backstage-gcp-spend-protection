/**
 * Sends the requester the mail of a decision (#21); one that cannot leave now is tried again by `spend-notify`. What
 * holds when it leaves is what it says: a policy saved since it was written has it written again, and whether the
 * plugin runs in shadow mode is said as of now.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { NotificationProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Decision, RequestDecisions } from '../store/RequestDecisions';
import type { CapGateStore } from '../store/CapGateStore';
import type { SpendStore, ThresholdRequest } from '../store/SpendStore';
import { errorSummary } from '../util/errorSummary';
import { asSent, rewritten } from './exceptions';

export interface DecisionMailDeps {
  store: Pick<SpendStore, 'getPolicy' | 'listThresholdRequests' | 'dailyCosts'>;
  decisions: RequestDecisions;
  /** Where a saved cap may wait for the merge of its budget file (#96). */
  capGate: Pick<CapGateStore, 'get'>;
  capAppliesOn: 'save' | 'merge';
  notifications: NotificationProvider;
  shadow: boolean;
  logger: LoggerService;
  now: () => Date;
}

/** A refusal, and a closing with its reason, say nothing of the policy. */
const saysThePolicy = (r: ThresholdRequest) =>
  r.status === 'APPROVED' ||
  (r.status === 'SETTLED' && r.decisionReason === null);

async function current(deps: DecisionMailDeps, d: Decision) {
  const request = (await deps.store.listThresholdRequests()).find(
    r => r.id === d.requestId,
  );
  if (!request || !saysThePolicy(request)) return d.mail;
  const policy = await deps.store.getPolicy(d.projectId);
  // A row of an earlier version is dated by the decision: a later exception moves the date of its save.
  const written = d.mailWrittenAt ?? request.decidedAt!;
  return policy && policy.updatedAt > written
    ? rewritten(deps, d, request, policy)
    : d.mail;
}

export async function sendDecisionMails(deps: DecisionMailDeps): Promise<void> {
  for (const d of await deps.decisions.unsent()) {
    if (!(await deps.decisions.claimMail(d.requestId, deps.now()))) continue;
    let again = true;
    let problem = 'skipped';
    try {
      const mail = await current(deps, d);
      const sent = await deps.notifications.send({
        to: [mail.to, ...(mail.cc ?? [])],
        subject: mail.subject,
        text: asSent(mail.text, deps.shadow),
        topic: 'spend.request',
        severity: 'normal',
      });
      // Nobody to reach is final; shadow mode and `log` end when the operator goes live.
      again =
        sent.status === 'failed' ||
        (sent.status === 'skipped' && sent.reason !== 'no-recipient');
      if (sent.status === 'failed') problem = sent.error ?? 'unknown';
    } catch (e) {
      problem = errorSummary(e);
    }
    if (again) {
      await deps.decisions.releaseMail(d.requestId);
      deps.logger.warn(
        `mail of the decision on request ${d.requestId} not sent yet: ${problem}`,
      );
    }
  }
}
