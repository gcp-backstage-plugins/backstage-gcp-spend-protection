/** `spend_native_caps`: the spend cap budgets the plugin armed (issue #25). */
import { Knex } from 'knex';

/**
 * `creating`: the call was about to be made, or its answer was lost. `disarmed`: turned back into an alerts-only
 * budget. `by_hand`: somebody changed or removed it; left alone until the policy is saved again. `dry_run`: shadow mode
 * recorded that it would be created.
 */
export type NativeCapState =
  | 'creating'
  | 'armed'
  | 'disarmed'
  | 'by_hand'
  | 'dry_run';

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
        })
        .onConflict(['project_id', 'service_id'])
        .merge();
    },
  };
}
