/**
 * The decisions FinOps took on exception requests (#21). A decision is taken once: the row of the request changes only
 * while it is pending and still the version the approver read.
 */
import { Knex } from 'knex';
import type { CapMode } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';

const REQUESTS = 'spend_threshold_requests';
const DECISIONS = 'spend_request_decisions';

/** What was saved before an approval, restored when it expires. Null: the project had no policy. */
export type PreviousPolicy = {
  monthlyThreshold: number;
  capMode: CapMode;
  hardCapMarginPct: number | null;
  savedByAdmin: boolean;
} | null;

export interface DecisionMail {
  to: string;
  /** Others told the same: FinOps, when a hard cap comes back. */
  cc?: string[];
  subject: string;
  text: string;
}

export interface Decision {
  requestId: number;
  projectId: string;
  approvedThreshold: number | null;
  approvedCapMode: CapMode | null;
  approvedMarginPct: number | null;
  expiresOn: string | null;
  previous: PreviousPolicy;
  /** `updatedAt` of the policy the approval saved: another save since then ends the expiry. */
  savedAt: Date | null;
  remindedAt?: Date | null;
  /** When the owed mail was written; absent from a row of an earlier version. */
  mailWrittenAt?: Date | null;
  mail: DecisionMail;
}

export function createRequestDecisions(knex: Knex) {
  const toDecision = (r: any): Decision => ({
    requestId: Number(r.request_id),
    projectId: r.project_id,
    approvedThreshold:
      r.approved_threshold === null ? null : Number(r.approved_threshold),
    approvedCapMode: r.approved_cap_mode,
    approvedMarginPct:
      r.approved_margin_pct === null ? null : Number(r.approved_margin_pct),
    expiresOn: r.expires_on,
    remindedAt: r.reminded_at ? new Date(r.reminded_at) : null,
    mailWrittenAt: r.mail_written_at ? new Date(r.mail_written_at) : null,
    previous: r.previous_json ? JSON.parse(r.previous_json) : null,
    savedAt: r.saved_at ? new Date(r.saved_at) : null,
    mail: {
      to: r.mail_to,
      ...(r.mail_cc ? { cc: JSON.parse(r.mail_cc) as string[] } : {}),
      subject: r.mail_subject,
      text: r.mail_text,
    },
  });
  return {
    /** False when the request is no longer pending, or no longer the version read. */
    async decide(options: {
      requestId: number;
      createdAt: Date;
      status: 'APPROVED' | 'REJECTED' | 'SETTLED';
      by: string;
      reason: string | null;
      at: Date;
    }): Promise<boolean> {
      const changed = await knex(REQUESTS)
        .where({
          id: options.requestId,
          status: 'PENDING',
          created_at: options.createdAt,
        })
        .update({
          status: options.status,
          decided_by: options.by,
          decision_reason: options.reason,
          decided_at: options.at,
        });
      return changed === 1;
    },
    async record(d: Decision): Promise<void> {
      await knex(DECISIONS).insert({
        request_id: d.requestId,
        project_id: d.projectId,
        approved_threshold: d.approvedThreshold,
        approved_cap_mode: d.approvedCapMode,
        approved_margin_pct: d.approvedMarginPct,
        reminded_at: d.remindedAt ?? null,
        mail_written_at: d.mailWrittenAt ?? null,
        expires_on: d.expiresOn,
        previous_json: d.previous ? JSON.stringify(d.previous) : null,
        saved_at: d.savedAt,
        mail_to: d.mail.to,
        mail_cc: d.mail.cc?.length ? JSON.stringify(d.mail.cc) : null,
        mail_subject: d.mail.subject,
        mail_text: d.mail.text,
      });
    },
    /** The dated approvals of a project that are not ended, in the order they were given. */
    async active(projectId: string): Promise<Decision[]> {
      const rows = await knex(DECISIONS)
        .where({ project_id: projectId })
        .whereNotNull('expires_on')
        .whereNull('expired_at')
        .orderBy('request_id');
      return rows.map(toDecision);
    },
    /** Every dated approval that is not ended, whatever the project. */
    async running(): Promise<Decision[]> {
      const rows = await knex(DECISIONS)
        .whereNotNull('expires_on')
        .whereNull('expired_at')
        .orderBy('request_id');
      return rows.map(toDecision);
    },
    /** The policy saved at `at` is still the doing of these approvals. */
    async retouch(requestIds: number[], at: Date): Promise<void> {
      if (!requestIds.length) return;
      await knex(DECISIONS)
        .whereIn('request_id', requestIds)
        .update({ saved_at: at });
    },
    /** Takes the reminder of one approval; false when it is taken. */
    async claimReminder(requestId: number, at: Date): Promise<boolean> {
      const changed = await knex(DECISIONS)
        .where({ request_id: requestId })
        .whereNull('reminded_at')
        .update({ reminded_at: at });
      return changed === 1;
    },
    async releaseReminder(requestId: number): Promise<void> {
      await knex(DECISIONS)
        .where({ request_id: requestId })
        .update({ reminded_at: null });
    },
    /** Approvals whose last day is before `today` and which are not ended yet. */
    async due(today: string): Promise<Decision[]> {
      const rows = await knex(DECISIONS)
        .whereNotNull('expires_on')
        .whereNull('expired_at')
        .where('expires_on', '<', today)
        .orderBy('request_id');
      return rows.map(toDecision);
    },
    async end(requestId: number, at: Date): Promise<boolean> {
      const changed = await knex(DECISIONS)
        .where({ request_id: requestId })
        .whereNull('expired_at')
        .update({ expired_at: at });
      return changed === 1;
    },
    /**
     * Replaces the mail the requester is owed. Where one that others were to get has not left (the other approvers of
     * a decision on one's own request, FinOps for a hard cap that comes back), they are told of the new one, with the
     * decision in a line: not the amounts of the old one, which may not hold anymore.
     */
    async owe(requestId: number, mail: DecisionMail, at: Date): Promise<void> {
      const held = await knex(DECISIONS)
        .where({ request_id: requestId })
        .whereNull('mailed_at')
        .whereNotNull('mail_cc')
        .forUpdate()
        .first('mail_cc');
      const request = held
        ? await knex(REQUESTS).where({ id: requestId }).first()
        : undefined;
      const cc = [
        ...new Set([
          ...(held ? (JSON.parse(held.mail_cc) as string[]) : []),
          ...(mail.cc ?? []),
        ]),
      ];
      const before = request
        ? `Not sent earlier: ${request.decided_by} approved ${
            request.decided_by === request.requester_email ? 'their own' : 'the'
          } request of ${Number(request.requested_threshold)} on ${
            request.project_id
          }.\n\n`
        : '';
      await knex(DECISIONS)
        .where({ request_id: requestId })
        .update({
          mail_to: mail.to,
          mail_cc: cc.length ? JSON.stringify(cc) : null,
          mail_subject: mail.subject,
          mail_text: `${before}${mail.text}`,
          mail_written_at: at,
          mailed_at: null,
        });
    },
    async unsent(): Promise<Decision[]> {
      const rows = await knex(DECISIONS)
        .whereNull('mailed_at')
        .orderBy('request_id')
        .limit(50);
      return rows.map(toDecision);
    },
    /** Takes the mail for one sender; false when somebody else has it. */
    async claimMail(requestId: number, at: Date): Promise<boolean> {
      const changed = await knex(DECISIONS)
        .where({ request_id: requestId })
        .whereNull('mailed_at')
        .update({ mailed_at: at });
      return changed === 1;
    },
    async releaseMail(requestId: number): Promise<void> {
      await knex(DECISIONS)
        .where({ request_id: requestId })
        .update({ mailed_at: null });
    },
  };
}

export type RequestDecisions = ReturnType<typeof createRequestDecisions>;
