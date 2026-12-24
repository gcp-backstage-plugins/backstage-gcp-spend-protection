/**
 * Work that leaves the database and must survive a provider outage (issues #15, #16, #17): the budget-sync queue and
 * the FinOps notification of exception requests. Both are retried with a growing delay; nothing is lost when Google,
 * the Git host or the mail provider is down.
 */
import type { GitOpsChangeRequestRef } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { Knex } from 'knex';

export type BudgetSyncStatus =
  | 'PENDING'
  | 'SYNCED'
  | 'FAILED'
  | 'SHADOW'
  | 'AWAITING_MERGE'
  /** Terminal: the GitOps change request was closed without merge; a new save queues the project again. */
  | 'REFUSED';

export interface BudgetSyncState {
  projectId: string;
  status: BudgetSyncStatus;
  /** Time of the save this row stands for: a result for an older save is discarded. */
  requestedAt: Date;
  attempts: number;
  lastError: string | null;
  changeRequest: GitOpsChangeRequestRef | null;
  /** The save (`requestedAt`) the change request was opened for; null on rows written before it was recorded. */
  changeRequestFor: Date | null;
  syncedAt: Date | null;
  updatedAt: Date;
}

export type BudgetSyncOutcome =
  /** `error`: a note shown with the status, the other budgets whose alerts may arrive too. */
  | { status: 'SYNCED'; error?: string }
  /** `error`: what the first live write would change (#117), shown with the status. */
  | { status: 'SHADOW'; error?: string }
  | { status: 'FAILED'; error: string }
  | { status: 'AWAITING_MERGE'; changeRequest: GitOpsChangeRequestRef }
  | { status: 'REFUSED'; error: string }
  /** Nothing to do this run (e.g. the GitOps provider is down): retried later, the attempt is counted. */
  | { status: 'PENDING'; error: string };

export interface PendingRequestNotification {
  id: number;
  projectId: string;
  requesterEmail: string;
  requestedThreshold: number;
  requestedCapMode: string;
  justification: string;
  createdAt: Date;
  notificationAttempts: number;
  /** Ticket of the latest ITSM event of this request, kept across a requester update (an earlier version's). */
  ticketKey: string | null;
  ticketUrl: string | null;
  /** The ticket key was created for this version of the request (false: an earlier version's, or none). */
  ticketIsCurrent: boolean;
  /**
   * An ITSM event was recorded for an earlier version of this request (with or without a ticket key): the event of
   * this version is an update.
   */
  earlierEventRecorded: boolean;
  /** The FinOps mail went out (the request may still wait for its ITSM event). */
  mailSent: boolean;
  /**
   * gcp-core skipped the mail for a reason a retry can never clear (`no-recipient`, issue #71): the mail is not sent
   * again for this version of the request. Null otherwise.
   */
  mailSkippedReason: string | null;
  /** The ITSM event of this version was recorded (with or without a ticket key): never recorded again. */
  itsmRecorded: boolean;
  /**
   * Why the notification failed for good (`notify_failed`), e.g. `INVALID_REQUEST` when gcp-core refused the ITSM
   * event as invalid: that event is never sent again for this version of the request. Null otherwise.
   */
  notifyFailedReason: string | null;
}

export interface OutboxStore {
  /** Marks the project's budget as to be synced, for the save made at `at` (the latest save wins). */
  queueBudgetSync(projectId: string, at: Date): Promise<void>;
  dueBudgetSyncs(
    now: Date,
    limit: number,
    options?: { includeShadow?: boolean; refreshShadowBefore?: Date },
  ): Promise<BudgetSyncState[]>;
  /**
   * Counts an attempt of `due` and pushes its next attempt back by the retry delay, before any external write: an
   * attempt whose result is then never recorded backs off instead of being repeated every run. False (nothing
   * written) when the project was saved again in the meantime.
   */
  claimBudgetSync(
    due: Pick<BudgetSyncState, 'projectId' | 'requestedAt' | 'attempts'>,
    now: Date,
  ): Promise<boolean>;
  /** Records the outcome of `due`; false (and nothing written) when the project was saved again in the meantime. */
  finishBudgetSync(
    due: Pick<BudgetSyncState, 'projectId' | 'requestedAt' | 'attempts'>,
    outcome: BudgetSyncOutcome,
    now: Date,
  ): Promise<boolean>;
  budgetSyncStates(projectIds: string[]): Promise<BudgetSyncState[]>;
  /** At start: what failed or was listed is due now, the configuration may have changed (#117). */
  wakeBudgetSyncs(now: Date): Promise<void>;
  pendingRequestNotifications(
    now: Date,
    limit: number,
  ): Promise<PendingRequestNotification[]>;
  /**
   * Records the outcome of a notification of `request` as it was read. False, and nothing written, when its
   * requester changed it meanwhile (`created_at` moved): the newer version is notified on the next run.
   */
  recordRequestNotification(
    request: Pick<
      PendingRequestNotification,
      'id' | 'createdAt' | 'notificationAttempts'
    >,
    outcome: {
      /** Every configured channel is done: the request leaves the queue. */
      notified: boolean;
      /** The FinOps mail went out (recorded even when another channel is retried). */
      mailSent?: boolean;
      /** The mail was skipped for good (gcp-core `NotificationSkipReason`, issue #71): never sent again. */
      mailSkippedReason?: string;
      /** The ITSM event was recorded (recorded even when another channel is retried). */
      itsmRecorded?: boolean;
      /** The ITSM event was refused for good (terminal `notify_failed`, with this reason): never sent again. */
      notifyFailedReason?: string;
      /** A ticket created by this version's ITSM event; omitted when the event brought none. */
      ticketKey?: string | null;
      ticketUrl?: string | null;
    },
    now: Date,
  ): Promise<boolean>;
  /**
   * Records that an ITSM event was recorded for `version` (its `created_at`) of `requestId`, which changed during the
   * run, with the ticket it brought if any: the ticket is never orphaned, and the newer version's event is an update
   * that names it. Written whatever the request's version or status.
   */
  keepRequestEvent(
    requestId: number,
    version: Date,
    ticket: { key: string; url: string | null } | null,
  ): Promise<void>;
}

const MINUTE = 60_000;

/** Two timestamps of the same version (`created_at`), as the driver returns them. */
function sameTime(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return false;
  }
  return new Date(a as Date).getTime() === new Date(b as Date).getTime();
}
/** 5 min, 10, 20… capped at 6 h. */
export const retryDelayMs = (attempts: number) =>
  Math.min(5 * MINUTE * 2 ** Math.max(0, attempts - 1), 6 * 60 * MINUTE);
/** How often an open GitOps change request is polled. */
export const MERGE_POLL_MS = 10 * MINUTE;

const toState = (r: any): BudgetSyncState => ({
  projectId: r.project_id,
  status: r.status,
  requestedAt: new Date(r.requested_at),
  attempts: Number(r.attempts),
  lastError: r.last_error ?? null,
  changeRequest: r.change_request_json ?? null,
  changeRequestFor: r.change_request_for
    ? new Date(r.change_request_for)
    : null,
  syncedAt: r.synced_at ? new Date(r.synced_at) : null,
  updatedAt: new Date(r.updated_at),
});

export function createOutboxStore(knex: Knex): OutboxStore {
  return {
    async queueBudgetSync(projectId, at) {
      await knex('spend_budget_sync')
        .insert({
          project_id: projectId,
          status: 'PENDING',
          requested_at: at,
          attempts: 0,
          next_attempt_at: at,
          last_error: null,
          updated_at: at,
        })
        .onConflict('project_id')
        .merge([
          'status',
          'requested_at',
          'attempts',
          'next_attempt_at',
          'last_error',
          'updated_at',
        ]);
    },
    async dueBudgetSyncs(now, limit, options = {}) {
      const statuses = ['PENDING', 'FAILED', 'AWAITING_MERGE'];
      if (options.includeShadow) statuses.push('SHADOW');
      const refresh = options.refreshShadowBefore;
      const rows = await knex('spend_budget_sync')
        .where(q => {
          q.whereIn('status', statuses);
          if (refresh) {
            q.orWhere(s =>
              s.where('status', 'SHADOW').andWhere('updated_at', '<=', refresh),
            );
          }
        })
        .andWhere('next_attempt_at', '<=', now)
        .orderBy('next_attempt_at')
        .limit(limit);
      return rows.map(toState);
    },
    async claimBudgetSync(due, now) {
      const attempts = due.attempts + 1;
      const n = await knex('spend_budget_sync')
        .where({ project_id: due.projectId, requested_at: due.requestedAt })
        .update({
          attempts,
          next_attempt_at: new Date(now.getTime() + retryDelayMs(attempts)),
          updated_at: now,
        });
      return n > 0;
    },
    async finishBudgetSync(due, outcome, now) {
      const attempts =
        outcome.status === 'FAILED' ||
        outcome.status === 'PENDING' ||
        outcome.status === 'REFUSED'
          ? due.attempts + 1
          : 0;
      let next = now;
      if (outcome.status === 'FAILED' || outcome.status === 'PENDING') {
        next = new Date(now.getTime() + retryDelayMs(attempts));
      } else if (outcome.status === 'AWAITING_MERGE') {
        next = new Date(now.getTime() + MERGE_POLL_MS);
      }
      const patch: Record<string, unknown> = {
        status: outcome.status,
        attempts,
        next_attempt_at: next,
        last_error: 'error' in outcome ? outcome.error : null,
        updated_at: now,
      };
      if (outcome.status === 'AWAITING_MERGE') {
        patch.change_request_json = JSON.stringify(outcome.changeRequest);
        patch.change_request_for = due.requestedAt;
      }
      if (outcome.status === 'SYNCED') {
        patch.synced_at = now;
        patch.change_request_json = null;
        patch.change_request_for = null;
      }
      const n = await knex('spend_budget_sync')
        .where({ project_id: due.projectId, requested_at: due.requestedAt })
        .update(patch);
      return n > 0;
    },
    async budgetSyncStates(projectIds) {
      if (projectIds.length === 0) return [];
      const rows = await knex('spend_budget_sync').whereIn(
        'project_id',
        projectIds,
      );
      return rows.map(toState);
    },
    async wakeBudgetSyncs(now) {
      await knex('spend_budget_sync')
        .whereIn('status', ['PENDING', 'FAILED', 'SHADOW'])
        .update({ status: 'PENDING', next_attempt_at: now });
    },
    async pendingRequestNotifications(now, limit) {
      const rows = await knex('spend_threshold_requests')
        .where({ status: 'PENDING' })
        .whereNull('notified_at')
        .andWhere(q =>
          q
            .whereNull('notification_next_at')
            .orWhere('notification_next_at', '<=', now),
        )
        .orderBy('created_at')
        .limit(limit);
      return rows.map(r => ({
        id: Number(r.id),
        projectId: r.project_id,
        requesterEmail: r.requester_email,
        requestedThreshold: Number(r.requested_threshold),
        requestedCapMode: r.requested_cap_mode,
        justification: r.justification,
        createdAt: new Date(r.created_at),
        notificationAttempts: Number(r.notification_attempts),
        ticketKey: r.itsm_ticket_key ?? null,
        ticketUrl: r.itsm_ticket_url ?? null,
        ticketIsCurrent:
          Boolean(r.itsm_ticket_key) &&
          sameTime(r.itsm_ticket_for, r.created_at),
        earlierEventRecorded:
          r.itsm_recorded_for !== null &&
          r.itsm_recorded_for !== undefined &&
          !sameTime(r.itsm_recorded_for, r.created_at),
        mailSent: r.mail_sent_at !== null && r.mail_sent_at !== undefined,
        mailSkippedReason: r.mail_skipped_reason ?? null,
        // A requester update clears it and keeps the ticket key: the key alone no longer means "recorded".
        itsmRecorded:
          r.itsm_recorded_at !== null && r.itsm_recorded_at !== undefined,
        notifyFailedReason: r.notify_failed_reason ?? null,
      }));
    },
    async recordRequestNotification(request, outcome, now) {
      const patch: Record<string, unknown> = {};
      if (outcome.ticketKey !== undefined) {
        patch.itsm_ticket_key = outcome.ticketKey;
        patch.itsm_ticket_for = outcome.ticketKey ? request.createdAt : null;
      }
      if (outcome.ticketUrl !== undefined) {
        patch.itsm_ticket_url = outcome.ticketUrl;
      }
      if (outcome.mailSent) patch.mail_sent_at = now;
      if (outcome.mailSkippedReason) {
        patch.mail_skipped_at = now;
        patch.mail_skipped_reason = outcome.mailSkippedReason;
      }
      if (outcome.itsmRecorded) {
        patch.itsm_recorded_at = now;
        patch.itsm_recorded_for = request.createdAt;
      }
      if (outcome.notifyFailedReason) {
        patch.notify_failed_at = now;
        patch.notify_failed_reason = outcome.notifyFailedReason;
      }
      if (outcome.notified) {
        patch.notified_at = now;
      } else {
        const attempts = request.notificationAttempts + 1;
        patch.notification_attempts = attempts;
        patch.notification_next_at = new Date(
          now.getTime() + retryDelayMs(attempts),
        );
      }
      const n = await knex('spend_threshold_requests')
        .where({
          id: request.id,
          created_at: request.createdAt,
          status: 'PENDING',
        })
        .update(patch);
      return n > 0;
    },
    async keepRequestEvent(requestId, version, ticket) {
      await knex('spend_threshold_requests')
        .where({ id: requestId })
        .update({
          itsm_recorded_for: version,
          ...(ticket
            ? {
                itsm_ticket_key: ticket.key,
                itsm_ticket_url: ticket.url,
                itsm_ticket_for: version,
              }
            : {}),
        });
    },
  };
}
