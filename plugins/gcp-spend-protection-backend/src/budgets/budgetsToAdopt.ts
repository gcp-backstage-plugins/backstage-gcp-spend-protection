/**
 * The budgets recorded for a project that are written only once `budgets.adopt` names them: no proof that this
 * installation created or adopted them (recorded by an earlier version, or from a GitOps notification). Listed at
 * start, with the entries to paste; one that `adopt` would still not get written is left out. Read only.
 */
import {
  billingAccountIdOf,
  budgetOwnership,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { SpendStore } from '../store/SpendStore';
import type { BudgetsClient } from './budgetsClient';

export interface BudgetToAdopt {
  projectId: string;
  /** `billingAccounts/<id>/budgets/<id>`. */
  budget: string;
}

/** The lines of `gcpSpendProtection.budgets.adopt`. */
export const adoptLines = (entries: readonly BudgetToAdopt[]) =>
  entries
    .map(e => `- projectId: ${e.projectId}\n  budget: ${e.budget}`)
    .join('\n');

export async function findBudgetsToAdopt(deps: {
  store: Pick<
    SpendStore,
    'knownProjectIds' | 'listPolicies' | 'budgetCreation'
  >;
  budgets: Pick<BudgetsClient, 'get'>;
  config: SpendProtectionConfig;
  installation: string;
  lookupProject(
    projectId: string,
  ): Promise<{ projectNumber?: string } | undefined>;
}): Promise<BudgetToAdopt[]> {
  const ids = await deps.store.knownProjectIds();
  const policies = ids.length ? await deps.store.listPolicies(ids) : [];
  const configured = new Set(deps.config.budgets.adopt.map(a => a.projectId));
  const account = billingAccountIdOf(deps.config.billingAccountId);
  const found: BudgetToAdopt[] = [];
  for (const { projectId, budgetResourceName: name } of policies) {
    if (!name || configured.has(projectId)) continue;
    const proof = await deps.store.budgetCreation(projectId);
    if (proof?.installation === deps.installation && proof.name === name) {
      continue;
    }
    if (account && billingAccountIdOf(name) !== account) continue;
    // Unreadable now: listed all the same, the sync says what it finds.
    const budget = await deps.budgets.get(name).catch(() => null);
    if (budget === undefined || budget?.spendCap) continue;
    if (budget) {
      const project = await deps
        .lookupProject(projectId)
        .catch(() => undefined);
      const owner = {
        billingAccountId: billingAccountIdOf(name)!,
        projectId,
        projectNumber: project?.projectNumber,
      };
      if (budgetOwnership(budget, owner) === 'no') continue;
    }
    found.push({ projectId, budget: name });
  }
  return found;
}
