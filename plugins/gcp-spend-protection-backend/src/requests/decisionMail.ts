/** Sends the requester the mail of a decision (#21); one that cannot leave now is tried again by `spend-notify`. */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { NotificationProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { RequestDecisions } from '../store/RequestDecisions';
import { errorSummary } from '../util/errorSummary';

export interface DecisionMailDeps {
  decisions: RequestDecisions;
  notifications: NotificationProvider;
  logger: LoggerService;
  now: () => Date;
}

export async function sendDecisionMails(deps: DecisionMailDeps): Promise<void> {
  for (const d of await deps.decisions.unsent()) {
    if (!(await deps.decisions.claimMail(d.requestId, deps.now()))) continue;
    let again = true;
    let problem = 'skipped';
    try {
      const sent = await deps.notifications.send({
        to: [d.mail.to, ...(d.mail.cc ?? [])],
        subject: d.mail.subject,
        text: d.mail.text,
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
