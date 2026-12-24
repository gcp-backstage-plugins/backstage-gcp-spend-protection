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
  budgetOwnership,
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
 * A refusal of the plugin's own words: budget ids (UUIDs), project ids and key names, no provider text. So it is shown
 * whole, where `errorSummary` would redact the ids and cut the sentence.
 */
export class BudgetRefusal extends GcpCoreError {
  constructor(why: string, code: GcpCoreError['code'] = 'CONFLICT') {
    super(code, why);
  }
}

export const refusalText = (
  why: string,
  code: GcpCoreError['code'] = 'CONFLICT',
) => `${code}: ${why}`;

export const refuse = (why: string): never => {
  throw new BudgetRefusal(`${why}. Nothing is written`);
};

/** Not a refusal for good: something needed to decide cannot be read now; asked again at the next sync. */
const cannotTell = (why: string): never => {
  throw new BudgetRefusal(
    `${why}. Nothing is created or written; checked again at the next sync`,
    'UPSTREAM_UNAVAILABLE',
  );
};

/** Whether the configuration lets the plugin make its own budget next to another one of the project. */
export const secondAllowed = (
  config: SpendProtectionConfig,
  projectId: string,
) =>
  config.budgets.allowSecond === true ||
  (Array.isArray(config.budgets.allowSecond) &&
    config.budgets.allowSecond.includes(projectId));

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
    /** This installation's label (#95): a proof recorded under another one does not count. */
    installation: string;
    /** gcp-core failed to give the project's data: nothing is created on what is missing. */
    lookupFailed: boolean;
    details: Record<string, unknown>;
  },
): Promise<BudgetDecision> {
  const { policy, desired, currency, owner, details } = input;
  const account = billingAccountIdOf(owner.billingAccountId)!;
  const scope = `projects/${owner.projectId}`;
  const known = policy.budgetResourceName;
  const configured = deps.config.budgets.adopt.find(
    a => a.projectId === owner.projectId,
  )?.budget;
  const recordedProof = await deps.store.budgetCreation(owner.projectId);
  const proof =
    recordedProof?.installation === input.installation
      ? recordedProof
      : undefined;

  /** Whether `budget` tracks this project alone; without the number, the listing of the project may vouch for it. */
  const tracksOnlyThisProject = async (budget: CloudBillingBudget) => {
    let ownership = budgetOwnership(budget, owner);
    if (
      ownership === 'unknown' &&
      (await deps.budgets.listForScope(account, scope)).some(
        b => b.name === budget.name,
      )
    ) {
      ownership = 'yes';
    }
    if (ownership === 'unknown') {
      cannotTell(
        `cannot tell yet whether budget ${budgetId(
          budget,
        )} tracks this project: it filters on a project number and gcp-core gives no project number`,
      );
    }
    return ownership === 'yes';
  };

  // Only a budget of the resolved billing account that tracks this project alone is ever written.
  let current =
    known && billingAccountIdOf(known) === account
      ? await deps.budgets.get(known)
      : undefined;
  if (known && current && !(await tracksOnlyThisProject(current))) {
    if (configured === known) {
      refuse(
        `budget ${budgetId(
          known,
        )} of budgets.adopt no longer tracks exactly this project`,
      );
    }
    details.notOwned = true; // never written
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
    if (proof?.name === current.name) {
      return { current, link: false, created: !proof!.adopted };
    }
    // Recorded without proof (an older version, a GitOps notification, another installation): only the
    // configuration makes it one the plugin writes.
    if (configured !== current.name) {
      refuse(
        `budget ${budgetId(
          current,
        )} is recorded for this project, but nothing shows that this installation created or adopted it: add it to gcpSpendProtection.budgets.adopt to have it written`,
      );
    }
    return { current, link: true, created: false };
  }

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
    if (!(await tracksOnlyThisProject(found))) {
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
  if (named.length === 0) {
    if (input.lookupFailed) {
      cannotTell("gcp-core could not give the project's data");
    }
    // Never a second budget on the plugin's own initiative: its e-mails would add to the other's.
    if (listed.length && !secondAllowed(deps.config, owner.projectId)) {
      refuse(
        `the project already has budget(s) ${listed
          .map(budgetId)
          .join(
            ', ',
          )}: name the one to take over in gcpSpendProtection.budgets.adopt, or add the project to gcpSpendProtection.budgets.allowSecond for a second budget of the plugin`,
      );
    }
    return { others: listed.map(budgetId) };
  }
  // A budget created by an earlier run whose name could not be recorded is taken back, never created twice.
  const mine = named.filter(
    b =>
      proof &&
      (proof.name
        ? proof.name === b.name
        : isTheCreation(b, proof.body, currency)),
  );
  if (mine.length === 1) {
    return { current: mine[0], link: true, created: !proof!.adopted };
  }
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
