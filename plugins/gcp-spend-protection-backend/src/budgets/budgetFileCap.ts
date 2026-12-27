/**
 * What a budget file says of a project's hard cap (#96): the stored mode and margin, and the provider that would act as
 * configured now, or `none`. It never claims that the cap is enforced: the page does. Shadow mode is left out on
 * purpose: nothing is written in it, and its preview says what the live change request would say.
 */
import {
  environmentGate,
  providerScope,
  SpendProtectionConfig,
  BudgetFileCap,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { availableProvider, ProviderRegistry } from '../enforcement/providers';
import {
  armedAmount,
  InventoryProject,
  NATIVE_PROVIDER,
  nativeProblem,
} from '../enforcement/nativeSpendCap';
import {
  WORKLOAD_STOP_PROVIDER,
  workloadStopProblem,
} from '../enforcement/workloadStop';
import type { ProjectPolicy } from '../store/SpendStore';

export interface BudgetFileCapDeps {
  config: SpendProtectionConfig;
  providers: ProviderRegistry;
  /** gcp-core's clients are simulated. */
  simulated: boolean;
}

/** The provider that would act on a hard cap of this project; `none` when anything keeps it from being capped. */
function actingProvider(
  deps: BudgetFileCapDeps,
  policy: ProjectPolicy,
  project: InventoryProject | undefined,
): string {
  const { config } = deps;
  const { enforcement } = config;
  const id = enforcement.defaultProvider;
  if (
    enforcement.problems ||
    deps.simulated ||
    id === 'dry-run' ||
    !availableProvider(deps.providers, id)
  ) {
    return 'none';
  }
  let section;
  if (id === NATIVE_PROVIDER) {
    if (nativeProblem(config)) return 'none';
    section = enforcement.nativeSpendCap;
  } else {
    // Google measures its own spend; every other provider is called on what the billing export says.
    if (!config.billingExport.enabled) return 'none';
    if (id === WORKLOAD_STOP_PROVIDER) {
      if (workloadStopProblem(config)) return 'none';
      section = enforcement.reversibleWorkloadStop;
    }
  }
  if (section && providerScope(section, project).scope !== 'in') return 'none';
  const gap = environmentGate({
    saved: policy.environment,
    current: project?.environment,
    environments: config.environments,
    policy: {
      monthlyThreshold: policy.monthlyThreshold,
      marginPct: policy.hardCapMarginPct,
      savedByAdmin: policy.savedByAdmin ?? false,
    },
  });
  return gap ? 'none' : id;
}

/** Undefined for a soft budget: its file is what it was before. */
export const budgetFileCap = (
  deps: BudgetFileCapDeps,
  policy: ProjectPolicy,
  project: InventoryProject | undefined,
): BudgetFileCap | undefined =>
  policy.capMode === 'HARD' && policy.hardCapMarginPct !== null
    ? {
        marginPct: policy.hardCapMarginPct,
        provider: actingProvider(deps, policy, project),
      }
    : undefined;

const whoActs = (provider: string): string => {
  if (provider === 'none') return 'As configured now, nothing enforces it.';
  if (provider === NATIVE_PROVIDER) {
    return `The plugin's ${provider} acts on it, per service: each configured service is capped at that amount, the project total is not.`;
  }
  return `The plugin's ${provider} acts on it.`;
};

/** The sentence of the change request: the cap in words. */
export function capWords(
  cap: BudgetFileCap | undefined,
  amount: number,
  currency: string,
): string {
  if (!cap) {
    return 'No hard cap: a soft budget. A hard cap in force stays until this change request is merged.';
  }
  // Google arms its own rounding, never below what was asked.
  const exact = Math.round(amount * (100 + cap.marginPct)) / 100;
  const at =
    cap.provider === NATIVE_PROVIDER
      ? armedAmount((amount * (100 + cap.marginPct)) / 100, currency)
      : exact;
  const asked = `Hard cap asked: ${at} ${currency} (the budget + ${cap.marginPct} %).`;
  return `${asked} ${whoActs(
    cap.provider,
  )} The cap takes effect when this change request is merged; closed without a merge, the cap in force before stays. A lift needs no merge.`;
}
