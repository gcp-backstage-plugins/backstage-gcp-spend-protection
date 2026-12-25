/**
 * Pure rules of the `gcp-native-spend-cap` provider (ADR 0003, decision `enforcement.native-cap-scope`): one Google
 * spend cap budget per project and eligible service, of the full hard-cap amount. Google enforces it by itself, so the
 * plugin arms it before the crossing and reads its state.
 *
 * Fields and restrictions: "Using the Cloud Billing Budget API for spend cap budgets"
 * (https://docs.cloud.google.com/billing/docs/how-to/budget-api-spend-cap) and the `v1` discovery document revision
 * 20261214, read 2026-12-25.
 */
import type { NativeSpendCapConfig } from '../config/nativeSpendCap';
import { SPEND_CAP_SERVICES } from '../config/nativeSpendCap';
import { CloudBillingBudget, toMoney } from './budget';

/** @public */
export type SpendCapOutputState =
  | 'STATE_UNSPECIFIED'
  | 'CONFIGURED'
  | 'ENFORCED'
  | 'AWAITING_NEXT_PERIOD';

/**
 * The display name, at most 60 characters: the installation, the service, the project. Never the name of a threshold
 * budget (`budgetDisplayName`), so neither is taken for the other.
 *
 * @public
 */
export function spendCapDisplayName(
  installation: string,
  serviceId: keyof typeof SPEND_CAP_SERVICES,
  projectId: string,
): string {
  return `spend-cap ${installation.slice(0, 8)} ${
    SPEND_CAP_SERVICES[serviceId].key
  } ${projectId}`.slice(0, 60);
}

/** The body of `budgets.create` for a spend cap budget; every other filter and rule is refused by the API. @public */
export function buildSpendCapBudget(args: {
  displayName: string;
  projectId: string;
  serviceId: string;
  amount: number;
  currency: string;
}): CloudBillingBudget {
  return {
    displayName: args.displayName,
    budgetFilter: {
      projects: [`projects/${args.projectId}`],
      services: [`services/${args.serviceId}`],
      creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
      calendarPeriod: 'MONTH',
    },
    amount: { specifiedAmount: toMoney(args.amount, args.currency) },
    thresholdRules: [0.5, 0.8, 1].map(thresholdPercent => ({
      thresholdPercent,
      spendBasis: 'CURRENT_SPEND' as const,
    })),
    notificationsRule: { enableProjectLevelRecipients: true },
    spendCap: { inputState: 'CONFIGURED' },
  } as CloudBillingBudget;
}

/** The output state of a budget's spend cap; undefined when the budget is not (or no longer) a spend cap. @public */
export function spendCapState(
  budget: CloudBillingBudget,
): SpendCapOutputState | undefined {
  const cap = budget.spendCap as { outputState?: string } | undefined;
  if (!cap) return undefined;
  return (cap.outputState ?? 'STATE_UNSPECIFIED') as SpendCapOutputState;
}

/**
 * Whether the budget is a spend cap of exactly this project (id or number: the API answers with either) and service.
 *
 * @public
 */
export function isSpendCapOf(
  budget: CloudBillingBudget,
  target: { projectId: string; projectNumber?: string; serviceId: string },
): boolean {
  const projects = budget.budgetFilter?.projects ?? [];
  const services = (budget.budgetFilter?.services ?? []) as string[];
  return (
    !!budget.spendCap &&
    projects.length === 1 &&
    (projects[0] === `projects/${target.projectId}` ||
      (!!target.projectNumber &&
        projects[0] === `projects/${target.projectNumber}`)) &&
    services.length === 1 &&
    services[0] === `services/${target.serviceId}`
  );
}

/** Whether the budget's amount is this one, to the cent. @public */
export function budgetAmountIs(
  budget: CloudBillingBudget,
  amount: number,
): boolean {
  const have = budget.amount?.specifiedAmount;
  if (!have) return false;
  const want = toMoney(amount, have.currencyCode ?? 'XXX');
  return (
    String(have.units ?? '0') === want.units && (have.nanos ?? 0) === want.nanos
  );
}

/**
 * Whether the plugin may have a spend cap on the project: `in`, `out` (a definite statement that it must not), or
 * `unknown`, which changes nothing. `out` names why.
 *
 * @public
 */
export type ProviderScope =
  | { scope: 'in' }
  | { scope: 'out'; reason: 'not_allowed' | 'excluded' }
  | { scope: 'unknown' };

/** The allow-list and the exclusion label of a Google provider, against the project as the inventory says it now. @public */
export function providerScope(
  config: Pick<
    NativeSpendCapConfig,
    'environments' | 'projects' | 'excludeLabel'
  >,
  project:
    | {
        projectId: string;
        environment?: string;
        labels?: Readonly<Record<string, string>>;
      }
    | undefined,
): ProviderScope {
  if (!project) return { scope: 'unknown' };
  if (
    Object.prototype.hasOwnProperty.call(
      project.labels ?? {},
      config.excludeLabel,
    )
  ) {
    return { scope: 'out', reason: 'excluded' };
  }
  return config.projects.includes(project.projectId) ||
    (!!project.environment &&
      config.environments.includes(project.environment))
    ? { scope: 'in' }
    : { scope: 'out', reason: 'not_allowed' };
}
