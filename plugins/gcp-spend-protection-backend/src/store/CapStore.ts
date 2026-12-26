/**
 * Cap records (`spend_caps`) and the enforcement log (spec §6.1). Every outcome is written with its log row and the
 * project's `is_capped` in one transaction.
 */
import type { CapRecord } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { PreCapState } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { Knex } from 'knex';

export interface Cap extends CapRecord {
  id: string;
  projectId: string;
  monthlyThreshold: number;
  marginPct: number;
  currentSpend: number;
  currency: string;
  preState?: PreCapState;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
  liftedAt: Date | null;
  liftedBy: string | null;
  liftRequestedAt?: Date | null;
  heldUpTo?: number | null;
  unanswered?: boolean;
  liftAttempts?: number;
  liftRequestedBy?: string | null;
  blockedPeriod?: string | null;
  /** What the last lift said to a person. */
  liftNote?: string | null;
}

export interface EnforcementLogEntry {
  action: 'enforce' | 'lift_requested' | 'lift' | 'release';
  status: string;
  actor: string;
  actions: string[];
  error?: string | null;
}

export interface CapStore {
  list(projectIds?: string[]): Promise<Cap[]>;
  /** Inserts the record, or updates the one of the same id. With `log`, the log row commits with it. */
  save(cap: Cap, log?: EnforcementLogEntry): Promise<void>;
  /** A log row of an action that changed no record. */
  log(cap: Cap, entry: EnforcementLogEntry, at: Date): Promise<void>;
}

const num = Number;
const date = (v: unknown) => (v ? new Date(v as string) : null);

const toCap = (r: any): Cap => ({
  id: r.id,
  projectId: r.project_id,
  periodKey: r.period_key,
  capAmount: num(r.cap_amount),
  monthlyThreshold: num(r.monthly_threshold),
  marginPct: r.margin_pct,
  currentSpend: num(r.current_spend),
  currency: r.currency,
  provider: r.provider,
  status: r.status,
  shadow: r.shadow,
  attempts: r.attempts,
  nextAttemptAt: date(r.next_attempt_at),
  ...(r.pre_state_json === null ? {} : { preState: r.pre_state_json.value }),
  error: r.error,
  createdAt: date(r.created_at)!,
  updatedAt: date(r.updated_at)!,
  liftedAt: date(r.lifted_at),
  liftedBy: r.lifted_by,
  liftRequestedAt: date(r.lift_requested_at),
  heldUpTo: r.held_up_to === null ? null : num(r.held_up_to),
  unanswered: r.unanswered,
  liftAttempts: r.lift_attempts,
  liftRequestedBy: r.lift_requested_by,
  blockedPeriod: r.blocked_period,
  liftNote: r.lift_note,
});

const logRow = (cap: Cap, e: EnforcementLogEntry, at: Date) => ({
  occurred_at: at,
  project_id: cap.projectId,
  provider: cap.provider,
  action: e.action,
  status: e.status,
  dry_run: cap.shadow,
  actor: e.actor,
  actions_json: JSON.stringify(e.actions),
  pre_state_json:
    cap.preState === undefined ? null : JSON.stringify({ value: cap.preState }),
  error: e.error ?? null,
});

export function createCapStore(knex: Knex): CapStore {
  return {
    async list(projectIds) {
      const q = knex('spend_caps').select('*').orderBy('created_at');
      if (projectIds) q.whereIn('project_id', projectIds);
      return (await q).map(toCap);
    },
    async save(cap, log) {
      await knex.transaction(async trx => {
        const row = {
          id: cap.id,
          project_id: cap.projectId,
          period_key: cap.periodKey,
          cap_amount: cap.capAmount,
          monthly_threshold: cap.monthlyThreshold,
          margin_pct: cap.marginPct,
          current_spend: cap.currentSpend,
          currency: cap.currency,
          provider: cap.provider,
          status: cap.status,
          shadow: cap.shadow,
          attempts: cap.attempts,
          next_attempt_at: cap.nextAttemptAt,
          // Wrapped: a JSON `null` or string stays what the provider returned.
          pre_state_json:
            cap.preState === undefined
              ? null
              : JSON.stringify({ value: cap.preState }),
          error: cap.error,
          created_at: cap.createdAt,
          updated_at: cap.updatedAt,
          lifted_at: cap.liftedAt,
          lifted_by: cap.liftedBy,
          lift_requested_at: cap.liftRequestedAt ?? null,
          held_up_to: cap.heldUpTo ?? null,
          unanswered: cap.unanswered ?? false,
          lift_attempts: cap.liftAttempts ?? 0,
          lift_requested_by: cap.liftRequestedBy ?? null,
          blocked_period: cap.blockedPeriod ?? null,
          lift_note: cap.liftNote ?? null,
        };
        await trx('spend_caps').insert(row).onConflict('id').merge();
        // `is_capped` only of a cap confirmed: not of one whose lift was asked and not answered.
        const confirmed = await trx('spend_caps')
          .where({ project_id: cap.projectId, status: 'enforced' })
          .whereNull('lift_requested_at')
          .first('id');
        const capped = !!confirmed;
        await trx('spend_project_policies')
          .where({ project_id: cap.projectId })
          .update({
            is_capped: capped,
            capped_at: capped ? cap.updatedAt : null,
          });
        if (log) {
          await trx('spend_enforcement_log').insert(
            logRow(cap, log, cap.updatedAt),
          );
        }
      });
    },
    async log(cap, entry, at) {
      await knex('spend_enforcement_log').insert(logRow(cap, entry, at));
    },
  };
}
