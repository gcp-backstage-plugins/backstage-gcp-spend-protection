/**
 * Which budget the sync may write for a project, and in words what a write changes (issue #117). The plugin writes the
 * budgets it created; another one only when `budgets.adopt` names it, and then only for what the user asked. Its reads
 * are the only Google calls here, so shadow mode runs the same decision.
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  billingAccountIdOf,
  budgetFieldsToWrite,
  budgetIsOwnedBy,
  budgetReadingProblems,
  CloudBillingBudget,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import type { BudgetsClient } from './budgetsClient';

export type BudgetDecision =
  /** No budget to write: the plugin creates one. `others` track the project too and are left alone. */
  | { current?: undefined; others: string[] }
  /** `link`: the budget is not recorded for the project yet. `created`: the plugin made it. */
  | { current: CloudBillingBudget; link: boolean; created: boolean };

/** What a status may show of a budget: its id, never the billing account. */
export const budgetId = (b: CloudBillingBudget | string) =>
  (typeof b === 'string' ? b : b.name ?? '').split('/').pop()!;

/**
 * A refusal of the plugin's own words: budget ids (UUIDs) and filter names, no provider text. So it is shown whole,
 * where `errorSummary` would redact the ids and cut the sentence.
 */
export class BudgetRefusal extends GcpCoreError {
  constructor(why: string) {
    super('CONFLICT', why);
  }
}

export const refusalText = (why: string) => `CONFLICT: ${why}`;

export const refuse = (why: string): never => {
  throw new BudgetRefusal(`${why}. Nothing is written`);
};

export const topicDiffers = (
  desired: CloudBillingBudget,
  actual: CloudBillingBudget,
) => {
  const ours = desired.notificationsRule?.pubsubTopic;
  const theirs = actual.notificationsRule?.pubsubTopic;
  return !!ours && !!theirs && ours !== theirs;
};

export const SPEND_CAP =
  'it has a spend cap, which the plugin never writes (its amount is the cap)';

/** Whether a listed budget is exactly the one an earlier run was creating when its answer was lost. */
const isTheCreation = (
  b: CloudBillingBudget,
  body: CloudBillingBudget,
  currency: string,
) =>
  !b.spendCap &&
  budgetReadingProblems(b, currency).length === 0 &&
  budgetFieldsToWrite(body, b, { created: true }).length === 0 &&
  b.notificationsRule?.pubsubTopic === body.notificationsRule?.pubsubTopic;

export async function decideBudget(
  deps: {
    budgets: BudgetsClient;
    store: Pick<SpendStore, 'budgetCreation'>;
    config: SpendProtectionConfig;
  },
  input: {
    policy: ProjectPolicy;
    desired: CloudBillingBudget;
    currency: string;
    owner: {
      billingAccountId: string;
      projectId: string;
      projectNumber?: string;
    };
    details: Record<string, unknown>;
  },
): Promise<BudgetDecision> {
  const { policy, desired, currency, owner, details } = input;
  const account = billingAccountIdOf(owner.billingAccountId)!;
  const known = policy.budgetResourceName;
  const configured = deps.config.budgets.adopt.find(
    a => a.projectId === owner.projectId,
  )?.budget;
  // Only a budget of the resolved billing account that tracks this project alone is ever written.
  let current =
    known && billingAccountIdOf(known) === account
      ? await deps.budgets.get(known)
      : undefined;
  if (known && current && !budgetIsOwnedBy(current, owner)) {
    if (configured === known) {
      refuse(
        `budget ${budgetId(
          known,
        )} of budgets.adopt no longer tracks exactly this project`,
      );
    }
    details.notOwned = true; // never written; the project gets its own budget
    current = undefined;
  } else if (known && !current) {
    details.recreated = true; // deleted outside the plugin, or on another billing account
  }
  if (current) {
    if (configured && configured !== current.name) {
      refuse(
        `the project already has budget ${budgetId(
          current,
        )} and budgets.adopt names ${budgetId(
          configured,
        )}: delete the one you do not want in the console, or remove the entry`,
      );
    }
    const creation = await deps.store.budgetCreation(owner.projectId);
    return {
      current,
      link: false,
      created: creation?.name === current.name,
    };
  }

  const scope = desired.budgetFilter.projects[0];
  if (configured) {
    const id = budgetId(configured);
    if (billingAccountIdOf(configured) !== account) {
      refuse(
        `budget ${id} of budgets.adopt is not on the billing account of the project`,
      );
    }
    const found =
      (await deps.budgets.get(configured)) ??
      refuse(`budget ${id} of budgets.adopt does not exist`);
    if (found.spendCap) refuse(`budget ${id} is not adopted: ${SPEND_CAP}`);
    // Without the project number, the server-side scope of the list vouches for a filter by number.
    const scopeListed =
      !owner.projectNumber &&
      (await deps.budgets.listForScope(account, scope)).some(
        b => b.name === configured,
      );
    if (!budgetIsOwnedBy(found, owner, { scopeListed })) {
      refuse(
        `budget ${id} is not adopted: it does not track exactly this project`,
      );
    }
    const problems = budgetReadingProblems(found, currency);
    if (topicDiffers(desired, found)) {
      problems.push(
        'it publishes to another Pub/Sub topic (configure the plugin with that topic, or remove it from the budget)',
      );
    }
    if (problems.length) {
      refuse(
        `budget ${id} is not adopted, the plugin would not read the whole monthly spend of the project: ${problems.join(
          ', ',
        )}`,
      );
    }
    return { current: found, link: true, created: false };
  }

  const listed = await deps.budgets.listForScope(account, scope);
  const named = listed.filter(
    b =>
      b.displayName === desired.displayName &&
      budgetIsOwnedBy(b, owner, { scopeListed: true }),
  );
  if (named.length === 0) return { others: listed.map(budgetId) };
  // A budget created by an earlier run whose name could not be recorded is taken back, never created twice.
  const creation = await deps.store.budgetCreation(owner.projectId);
  const mine = named.filter(
    b =>
      creation &&
      (creation.name
        ? creation.name === b.name
        : isTheCreation(b, creation.body, currency)),
  );
  if (mine.length === 1) return { current: mine[0], link: true, created: true };
  return refuse(
    `budget ${named
      .map(budgetId)
      .join(
        ', ',
      )} carries the plugin's display name and was not created by this installation: the name alone never adopts it. Name the one to take over in gcpSpendProtection.budgets.adopt, or rename it`,
  );
}

const money = (amount: CloudBillingBudget['amount'] | undefined) => {
  const m = amount?.specifiedAmount;
  if (!m) return "last period's spend";
  const value = Number(m.units ?? 0) + (m.nanos ?? 0) / 1e9;
  return `${value} ${m.currencyCode}`;
};

const thresholds = (rules: CloudBillingBudget['thresholdRules'] | undefined) =>
  rules?.length
    ? rules
        .map(
          r =>
            `${Math.round(r.thresholdPercent * 100)} %${
              r.spendBasis === 'FORECASTED_SPEND' ? ' forecast' : ''
            }`,
        )
        .join(', ')
    : 'none';

/** The changes of a write of `fields` and of the topic on an existing budget, and what stays as it is. */
export function describeWrite(
  desired: CloudBillingBudget,
  actual: CloudBillingBudget,
  fields: string[],
  addsTopic: boolean,
): { changes: string[]; kept: string[] } {
  const changes: string[] = [];
  if (fields.includes('amount')) {
    changes.push(`amount ${money(actual.amount)} → ${money(desired.amount)}`);
  }
  if (fields.includes('displayName')) changes.push('restores its name');
  if (fields.includes('thresholdRules')) {
    changes.push(
      `thresholds ${thresholds(actual.thresholdRules)} → ${thresholds(
        desired.thresholdRules,
      )}`,
    );
  }
  if (addsTopic) changes.push('adds the Pub/Sub topic of the plugin');
  const channels =
    actual.notificationsRule?.monitoringNotificationChannels?.length ?? 0;
  const kept = [
    ...(fields.includes('displayName') ? [] : ['name']),
    'filter',
    'period',
    ...(fields.includes('thresholdRules')
      ? []
      : [`thresholds (${thresholds(actual.thresholdRules)})`]),
    ...(actual.notificationsRule?.pubsubTopic && !addsTopic
      ? ['Pub/Sub topic']
      : []),
    ...(channels ? [`${channels} notification channel(s)`] : []),
  ];
  return { changes, kept };
}
