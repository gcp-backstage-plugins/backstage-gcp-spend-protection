/**
 * `spend-notify` job (issue #17): tells FinOps about each pending exception request, once, through gcp-core
 * notifications, with an optional ITSM ticket (gcp-core ITSM). The request is saved before any of this: a provider
 * outage only delays the notification, which is retried with a growing delay. A ticket already created is never
 * created again on a retry (the ITSM event is recorded as delivered on its own, with or without a ticket key), and a
 * mail already sent is never sent again.
 *
 * Each version of a request gets one mail and one ITSM event (issue #42): a requester update sends both again with
 * the new amount. The new event is `threshold_request.update` whenever an event was recorded for an earlier version,
 * with or without a ticket key, and names the earlier ticket when there is one; the request keeps that key until the
 * new event brings one, even when the update lands while the run is sending the earlier version. The mail names only
 * the ticket of its own version.
 *
 * A request is notified once every configured channel is done. A `skipped` answer (gcp-core `notifications.mode: log`,
 * gcp-core or ITSM in shadow mode), or no channel configured at all (no `finopsRecipients`, `itsm: false`), leaves the
 * request pending: it is counted `skipped` (not a failure of the run) and retried, so it is sent once a real channel
 * is configured. A mail that gcp-core skips for a reason a retry can never clear is the exception (issue #71): gcp-core
 * answers `skipped` with a `reason` (`NotificationSkipReason`, `NotificationResult.reason`, gcp-core-common
 * `src/types.ts` at the gcp-core commit pinned in `package.json`): `shadow` (shadow mode) and `log-only` (mode `log`)
 * end when the operator goes live, so they are retried; `no-recipient` (live, but no address passed the e-mail check
 * and no catalog user could be reached) is final for this version of the request, so the mail is recorded as skipped
 * for good (`mail_skipped_reason`), not sent again, and audited once (`threshold_request.notify_skipped`, in the same
 * transaction). A missing or unknown reason (an older gcp-core, a provider override) is read as transient. A requester
 * update clears it.
 *
 * An ITSM event that gcp-core refuses as invalid (`INVALID_REQUEST`, issue #50) is refused for good: the request
 * records the terminal `notify_failed` state with that reason and its audit row in one transaction, the run reports
 * it failed once, and the event is never sent again for this version of the request (a requester update clears it).
 * The mail does not wait for it and keeps its own retry. Any other failure is transient and retried.
 */
import { LoggerService } from '@backstage/backend-plugin-api';
import type { NotificationSkipReason } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type {
  GcpItsmHook,
  NotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { OutboxStore } from '../store/OutboxStore';
import type { SpendStore } from '../store/SpendStore';
import type { TransactionalWrites } from '../store/transactionalWrites';
import { errorSummary } from '../util/errorSummary';

export const SPEND_NOTIFY_JOB = 'spend-notify';
const BATCH = 50;
const ACTOR = `system:${SPEND_NOTIFY_JOB}`;
/**
 * gcp-core error codes that a retry can never clear: the ITSM event is refused for good. Only `INVALID_REQUEST` counts.
 * Source (gcp-core commit pinned in `package.json`, 4be78d5): the bare code `INVALID_REQUEST` reaches the hook result
 * only from the trusted-field checks, `trusted()` of `plugins/gcp-core-node/src/itsm/real.ts` (`trustedField` of
 * `helpers/trustedFields.ts`: `plugin`, `action`, `projectId`, `actorEmail`), which refuse a value before any call.
 * An answer of the ITSM provider itself, a HTTP 400 included, arrives as `UPSTREAM_ERROR (HTTP 400)` (same file, the
 * `failed` result of the create call; `itsm/real.test.ts`) and is retried like any other failure.
 */
const FINAL_ITSM_ERRORS: ReadonlySet<string> = new Set(['INVALID_REQUEST']);
/**
 * gcp-core `NotificationSkipReason` values (gcp-core-common `src/types.ts`) that a retry can never clear: nobody could be
 * reached. `shadow` and `log-only` are not final: they end when the operator goes live.
 */
const FINAL_SKIP_REASONS: ReadonlySet<NotificationSkipReason> = new Set([
  'no-recipient',
]);

export interface RequestNotificationDeps {
  store: Pick<SpendStore, 'startJobRun' | 'finishJobRun'>;
  outbox: Pick<
    OutboxStore,
    | 'pendingRequestNotifications'
    | 'recordRequestNotification'
    | 'keepRequestEvent'
  >;
  notifications: NotificationProvider;
  itsm: GcpItsmHook;
  /** A final refusal and its audit row are written in one transaction. */
  writes: TransactionalWrites;
  /** `gcpSpendProtection.notifications`. */
  settings: { finopsRecipients: string[]; itsm: boolean };
  /** HTTPS link to the plugin page, from `app.baseUrl`; omitted when unknown. */
  link?: string;
  logger: LoggerService;
  now: () => Date;
}

export type RequestNotificationSummary =
  | {
      status: 'succeeded' | 'failed';
      notified: number;
      skipped: number;
      failed: number;
    }
  | { status: 'failed'; error: string };

export async function runRequestNotifications(
  deps: RequestNotificationDeps,
): Promise<RequestNotificationSummary> {
  const runId = await deps.store.startJobRun(SPEND_NOTIFY_JOB, deps.now());
  try {
    const pending = await deps.outbox.pendingRequestNotifications(
      deps.now(),
      BATCH,
    );
    let notified = 0;
    let skipped = 0;
    let failed = 0;
    for (const r of pending) {
      // The ticket of this version only: an earlier version's ticket is named by the update event, never by the mail.
      let ticketKey = r.ticketIsCurrent ? r.ticketKey : null;
      let ticketUrl = r.ticketIsCurrent ? r.ticketUrl : null;
      let mailSent = r.mailSent;
      // A mail skipped for good in an earlier run (the other channel is still retried): never sent again.
      const mailSkippedBefore = r.mailSkippedReason !== null;
      let mailSkipped: NotificationSkipReason | undefined;
      let itsmRecorded = r.itsmRecorded;
      // ok: no channel failed in a way a retry can clear; done: every configured channel delivered, or refused for
      // good (a final refusal is reported as a failure of this run, once).
      let ok = true;
      let refusal: string | undefined;
      let mayMail = true;
      let newTicket = false;
      let done =
        deps.settings.itsm || deps.settings.finopsRecipients.length > 0;
      try {
        if (
          deps.settings.itsm &&
          !itsmRecorded &&
          r.notifyFailedReason === null
        ) {
          // An event already recorded for an earlier version (a requester update), with or without a ticket key: this
          // version gets its own event, an update, which names that version's ticket when there is one.
          const isUpdate = r.earlierEventRecorded;
          const previous = isUpdate ? r.ticketKey : null;
          let note = '';
          if (isUpdate) {
            note = previous
              ? ` (updated; previous ticket ${previous})`
              : ' (updated)';
          }
          const t = await deps.itsm.recordEvent({
            plugin: 'gcp-spend-protection',
            action: isUpdate
              ? 'threshold_request.update'
              : 'threshold_request.create',
            actorEmail: r.requesterEmail,
            projectId: r.projectId,
            summary: `Budget exception request for ${r.projectId}: ${r.requestedThreshold}${note}`,
            details: {
              requestId: r.id,
              requestedThreshold: r.requestedThreshold,
              requestedCapMode: r.requestedCapMode,
              ...(previous ? { previousTicketKey: previous } : {}),
            },
          });
          const final =
            t.status === 'failed' && FINAL_ITSM_ERRORS.has(t.error ?? '');
          if (t.status === 'failed') {
            deps.logger.warn(
              `${SPEND_NOTIFY_JOB}: ITSM event of request ${r.id} failed: ${
                t.error ?? 'unknown'
              }${final ? ' (refused for good, not retried)' : ''}`,
            );
          }
          if (t.status === 'recorded') itsmRecorded = true;
          else if (final) refusal = t.error;
          else {
            done = false;
            if (t.status === 'failed') ok = false;
          }
          if (t.ticketKey) {
            ticketKey = t.ticketKey;
            ticketUrl = t.ticketUrl ?? null;
            newTicket = true;
          }
          // The mail waits for the ticket on a failure that a retry can clear; an event refused for good never gets
          // one, so the mail goes out without it.
          mayMail = t.status !== 'failed' || final;
        }
        if (
          mayMail &&
          !mailSent &&
          !mailSkippedBefore &&
          deps.settings.finopsRecipients.length > 0
        ) {
          const ticket = ticketKey ? `\nTicket: ${ticketKey}` : '';
          const sent = await deps.notifications.send({
            to: deps.settings.finopsRecipients,
            subject: `Budget exception request for ${r.projectId}`,
            text: `${r.requesterEmail} asks for a monthly threshold of ${r.requestedThreshold} (${r.requestedCapMode}) on ${r.projectId}, above the self-service ceiling.\nJustification: ${r.justification}${ticket}`,
            ...(deps.link ? { link: deps.link } : {}),
            topic: 'spend.exception',
            severity: 'normal',
          });
          if (sent.status === 'failed') {
            ok = false;
            deps.logger.warn(
              `${SPEND_NOTIFY_JOB}: mail of request ${r.id} failed: ${
                sent.error ?? 'unknown'
              }`,
            );
          }
          if (sent.status === 'sent') mailSent = true;
          else if (
            sent.status === 'skipped' &&
            sent.reason &&
            FINAL_SKIP_REASONS.has(sent.reason)
          ) {
            mailSkipped = sent.reason;
            deps.logger.info(
              `${SPEND_NOTIFY_JOB}: mail of request ${r.id} skipped for good (${sent.reason}), not retried`,
            );
          } else done = false;
        }
      } catch (e) {
        ok = false;
        deps.logger.warn(
          `${SPEND_NOTIFY_JOB}: request ${r.id} not notified: ${errorSummary(
            e,
          )}`,
        );
      }
      const complete = ok && done;
      const outcome = {
        notified: complete,
        mailSent,
        itsmRecorded,
        ...(mailSkipped ? { mailSkippedReason: mailSkipped } : {}),
        ...(newTicket ? { ticketKey, ticketUrl } : {}),
      };
      let recorded: boolean;
      try {
        recorded =
          refusal || mailSkipped
            ? await deps.writes(async tx => {
                const written = await tx.outbox.recordRequestNotification(
                  r,
                  {
                    ...outcome,
                    ...(refusal ? { notifyFailedReason: refusal } : {}),
                  },
                  deps.now(),
                );
                if (written && refusal) {
                  await tx.audit.append({
                    actor: ACTOR,
                    action: 'threshold_request.notify_failed',
                    target: r.projectId,
                    reason: refusal,
                    dryRun: false,
                    details: { requestId: r.id, channel: 'itsm' },
                  });
                }
                if (written && mailSkipped) {
                  await tx.audit.append({
                    actor: ACTOR,
                    action: 'threshold_request.notify_skipped',
                    target: r.projectId,
                    reason: mailSkipped,
                    dryRun: false,
                    details: { requestId: r.id, channel: 'mail' },
                  });
                }
                return written;
              })
            : await deps.outbox.recordRequestNotification(
                r,
                outcome,
                deps.now(),
              );
      } catch (e) {
        // The refusal, or the skip, and its audit row are one transaction: both rolled back. Only this request fails;
        // the others of the run go on. What this run did is still recorded (the mail sent is never sent again), but
        // neither the refusal nor the skip: a skip stored without its audit row would never be audited, so the next
        // run skips again (no mail goes out, the send is a skip) and audits it once, and refuses the event again.
        failed++;
        deps.logger.warn(
          `${SPEND_NOTIFY_JOB}: request ${r.id} outcome not recorded${
            refusal ? ' (refusal and audit row rolled back)' : ''
          }${
            mailSkipped ? ' (skip and audit row rolled back)' : ''
          }: ${errorSummary(e)}`,
        );
        try {
          const { mailSkippedReason: _skip, ...partial } = outcome;
          await deps.outbox.recordRequestNotification(
            r,
            { ...partial, notified: false },
            deps.now(),
          );
        } catch (e2) {
          deps.logger.warn(
            `${SPEND_NOTIFY_JOB}: request ${
              r.id
            } partial outcome not recorded: ${errorSummary(e2)}`,
          );
        }
        continue;
      }
      if (!recorded) {
        // Changed by its requester (or decided) during the run: the newer version is notified on the next run. An event
        // recorded in this run is still kept on the request, with its ticket if any, so the ticket is not orphaned and
        // the next version's event is an update that names it.
        if (itsmRecorded && !r.itsmRecorded) {
          await deps.outbox.keepRequestEvent(
            r.id,
            r.createdAt,
            newTicket && ticketKey ? { key: ticketKey, url: ticketUrl } : null,
          );
        }
        deps.logger.info(
          `${SPEND_NOTIFY_JOB}: request ${r.id} changed during the run; its current version is notified next run`,
        );
        skipped++;
      } else if (refusal) failed++;
      else if (complete && (mailSent || itsmRecorded)) notified++;
      // Nothing was delivered and nothing is left to retry (the mail was skipped for good): not a failure.
      else if (ok) skipped++;
      else failed++;
    }
    const status: 'succeeded' | 'failed' = failed > 0 ? 'failed' : 'succeeded';
    const summary = { status, notified, skipped, failed };
    await deps.store.finishJobRun(runId, status, deps.now(), summary);
    return summary;
  } catch (e) {
    const error = errorSummary(e);
    deps.logger.error(`${SPEND_NOTIFY_JOB} failed: ${error}`);
    await deps.store.finishJobRun(runId, 'failed', deps.now(), { error });
    return { status: 'failed', error };
  }
}
