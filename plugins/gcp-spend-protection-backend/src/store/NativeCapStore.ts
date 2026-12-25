/** `spend_native_caps`: the spend cap budgets the plugin armed (issue #25). */
import { Knex } from 'knex';

/**
 * `creating`: the call was about to be made, or its answer was lost. `disarmed`: turned back into an alerts-only
 * budget. `by_hand`: somebody changed or removed it; left alone until the policy is saved again. `dry_run`: shadow mode
 * recorded that it would be created. `refused`: Google refused to create it.
 */
export type NativeCapState =
  | 'creating'
  | 'armed'
  | 'disarmed'
  | 'by_hand'
  | 'dry_run'
  | 'refused';

export interface NativeCap {
  projectId: string;
  serviceId: string;
  billingAccountId: string;
  budgetName: string | null;
  amount: number;
  currency: string;
  state: NativeCapState;
  /** `spendCap.outputState` as last read. */
  outputState: string | null;
  checkedAt: Date | null;
  /** When the plugin last changed what it wants of the budget: a later policy save re-arms one changed by hand. */
  updatedAt: Date;
  /** The amount read in Google, when the budget is a spend cap. */
  googleAmount?: number | null;
  liftAmount?: number | null;
  liftPeriod?: string | null;
  lostRuns?: number;
  /** The lift of the current pause is recorded. */
  pauseLifted?: boolean;
  /** Code of the last refused creation. */
  refusal?: string | null;
}

export interface NativeCapStore {
  list(projectId?: string): Promise<NativeCap[]>;
  save(cap: NativeCap): Promise<void>;
}

export function createNativeCapStore(knex: Knex): NativeCapStore {
  return {
    async list(projectId) {
      const q = knex('spend_native_caps')
        .select('*')
        .orderBy(['project_id', 'service_id']);
      if (projectId) q.where({ project_id: projectId });
      return (await q).map(r => ({
        projectId: r.project_id,
        serviceId: r.service_id,
        billingAccountId: r.billing_account_id,
        budgetName: r.budget_name,
        amount: Number(r.amount),
        currency: r.currency,
        state: r.state,
        outputState: r.output_state,
        checkedAt: r.checked_at ? new Date(r.checked_at) : null,
        updatedAt: new Date(r.updated_at),
        googleAmount:
          r.google_amount === null ? null : Number(r.google_amount),
        liftAmount: r.lift_amount === null ? null : Number(r.lift_amount),
        liftPeriod: r.lift_period,
        lostRuns: r.lost_runs,
        pauseLifted: r.pause_lifted,
        refusal: r.refusal,
      }));
    },
    async save(cap) {
      await knex('spend_native_caps')
        .insert({
          project_id: cap.projectId,
          service_id: cap.serviceId,
          billing_account_id: cap.billingAccountId,
          budget_name: cap.budgetName,
          amount: cap.amount,
          currency: cap.currency,
          state: cap.state,
          output_state: cap.outputState,
          checked_at: cap.checkedAt,
          updated_at: cap.updatedAt,
          google_amount: cap.googleAmount ?? null,
          lift_amount: cap.liftAmount ?? null,
          lift_period: cap.liftPeriod ?? null,
          lost_runs: cap.lostRuns ?? 0,
          pause_lifted: cap.pauseLifted ?? false,
          refusal: cap.refusal ?? null,
        })
        .onConflict(['project_id', 'service_id'])
        .merge();
    },
  };
}
