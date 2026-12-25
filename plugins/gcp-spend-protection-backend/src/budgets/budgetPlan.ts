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
  notificationChannelId,
  CloudBillingBudget,
  SPEND_CAP_SERVICES,
  spendCapDisplayName,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import type { BudgetsClient } from './budgetsClient';

export type BudgetDecision = {
  /** The other budgets the listing returns for the project (ids): left alone, their alerts may reach the same people. */
  others: string[];
  /** Among them, those doing the same job (this project alone, its whole monthly spend): two budgets alert. */
  doubles: string[];
} & (
  | /** No budget to write: the plugin creates one. */
  { current?: undefined }
  /** `link`: the budget is not recorded for the project yet. `created`: the plugin made it. */
  | { current: CloudBillingBudget; link: boolean; created: boolean }
);

export function alsoAlerting(
  others: string[],
  doubles: string[] = [],
): string | undefined {
  const rest = others.filter(id => !doubles.includes(id));
  const said = [
    ...(doubles.length
      ? [
          `${
            doubles.length === 1 ? 'two' : doubles.length + 1
          } budgets now send alerts: the plugin's and budget(s) ${doubles.join(
            ', ',
          )}, which do the same job and are left as they are (delete the one you do not want in the console; to have one taken over instead, delete the plugin's and name it in gcpSpendProtection.budgets.adopt)`,
        ]
      : []),
    ...(rest.length
      ? [
          `alerts may also come from budget(s) ${rest.join(
            ', ',
          )}, which also cover this project`,
        ]
      : []),
  ];
  return said.length ? said.join('; ') : undefined;
}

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

/** A sync that waits for somebody to choose (`budgets.adopt`, `budgets.allowSecond`): FinOps is mailed. */
export class BudgetChoice extends BudgetRefusal {}

const waitForChoice = (
  why: string,
  code: GcpCoreError['code'] = 'CONFLICT',
): never => {
  throw new BudgetChoice(`${why}. Nothing is written`, code);
};

/** Not a refusal for good: something needed to decide cannot be read now; asked again at the next sync. */
const cannotTell = (why: string): never => {
  throw new BudgetRefusal(
    `${why}. Nothing is created or written; checked again at the next sync`,
    'UPSTREAM_UNAVAILABLE',
  );
};

/** Whether the configuration asks for a budget of the plugin next to a recorded one it cannot prove its own. */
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

/** Whether a listed budget measures what the plugin's would: the whole monthly spend of this project alone. */
const doesTheSameJob = (
  b: CloudBillingBudget,
  owner: Parameters<typeof budgetIsOwnedBy>[1],
  currency: string,
) =>
  budgetIsOwnedBy(b, owner, { scopeListed: true }) &&
  budgetReadingProblems(b, b.amount?.specifiedAmount?.currencyCode ?? currency)
    .length === 0;

/** A creation that was not confirmed is waited for this long before it is made again. */
const UNCONFIRMED_MS = 24 * 3_600_000;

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
    now: Date;
    /** Ids of the notification channels the plugin made (`userLabels.managed_by`), when contacts are on. */
    pluginChannels?: () => Promise<Set<string>>;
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

  let listing: Promise<CloudBillingBudget[]> | undefined;
  const listForProject = () =>
    (listing ??= deps.budgets.listForScope(account, scope));
  /** Named in the state and the audit row; a listing that fails names none and stops nothing. */
  // The plugin's spend caps of the project (#128), armed or disarmed, keep their name: not somebody else's budget.
  const caps = new Set(
    Object.keys(SPEND_CAP_SERVICES).map(service =>
      spendCapDisplayName(
        input.installation,
        service as keyof typeof SPEND_CAP_SERVICES,
        owner.projectId,
      ),
    ),
  );
  const beside = async (current?: CloudBillingBudget) => {
    const found = (await listForProject().catch(() => [])).filter(
      b => b.name !== current?.name && !caps.has(b.displayName),
    );
    const others = found.map(budgetId);
    if (others.length) details.alsoAlerting = others;
    return {
      others,
      doubles: found
        .filter(b => doesTheSameJob(b, owner, currency))
        .map(budgetId),
    };
  };

  /** Whether `budget` tracks this project alone; without the number, the listing of the project may vouch for it. */
  const tracksOnlyThisProject = async (budget: CloudBillingBudget) => {
    let ownership = budgetOwnership(budget, owner);
    if (
      ownership === 'unknown' &&
      (await listForProject()).some(b => b.name === budget.name)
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
      return {
        current,
        link: false,
        created: !proof!.adopted,
        ...(await beside(current)),
      };
    }
    // Recorded without proof (an older version, a GitOps notification, another installation). It may be the plugin's
    // own, so it is not a hand-made budget next to which a second one is made unasked: only the configuration says
    // which, `adopt` for this one to be written, `allowSecond` for a second one.
    if (configured === current.name) {
      return {
        current,
        link: true,
        created: false,
        ...(await beside(current)),
      };
    }
    if (!secondAllowed(deps.config, owner.projectId)) {
      const second =
        'add the project to gcpSpendProtection.budgets.allowSecond for a second budget of the plugin';
      // Naming a spend cap budget would not get it written: not suggested.
      waitForChoice(
        current.spendCap
          ? `budget ${budgetId(
              current,
            )} is recorded for this project and ${SPEND_CAP}; no second budget is made: ${second}`
          : `budget ${budgetId(
              current,
            )} is recorded for this project, but nothing shows that this installation created or adopted it, and no second budget is made: add it to gcpSpendProtection.budgets.adopt to have it written, or ${second}`,
      );
    }
    current = undefined;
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
    return {
      current: found,
      link: true,
      created: false,
      ...(await beside(found)),
    };
  }

  const listed = await listForProject();
  const named = listed.filter(
    b =>
      b.displayName === desired.displayName &&
      budgetIsOwnedBy(b, owner, { scopeListed: true }),
  );
  // A budget created by an earlier run whose name could not be recorded is taken back, never created twice.
  const mine = named.filter(
    b =>
      proof &&
      (proof.name
        ? proof.name === b.name
        : isTheCreation(b, proof.body, currency)),
  );
  if (mine.length === 1) {
    return {
      current: mine[0],
      link: true,
      created: !proof!.adopted,
      ...(await beside(mine[0])),
    };
  }
  if (input.lookupFailed) {
    cannotTell("gcp-core could not give the project's data");
  }
  // A budget of this project that carries something of the plugin, and that nothing shows this installation made, may
  // be its own (a lost or replaced database, a Terraform apply in `gitops` mode, a lost answer): never a second one
  // unasked. A budget that carries nothing of the plugin never stands in the way.
  const ofProject = listed.filter(b =>
    budgetIsOwnedBy(b, owner, { scopeListed: true }),
  );
  const channels = ofProject.length
    ? await input.pluginChannels?.()
    : undefined;
  // Not its Pub/Sub topic: budgets made by hand may publish to the same one.
  const marked = ofProject.filter(
    b =>
      b.displayName === desired.displayName ||
      !!b.notificationsRule?.monitoringNotificationChannels?.some(n =>
        channels?.has(notificationChannelId(n)),
      ),
  );
  if (!secondAllowed(deps.config, owner.projectId)) {
    const second =
      'add the project to gcpSpendProtection.budgets.allowSecond for a second budget';
    if (marked.length) {
      const adoptable = marked.filter(
        b =>
          !b.spendCap &&
          budgetReadingProblems(b, currency).length === 0 &&
          !topicDiffers(desired, b),
      );
      waitForChoice(
        `budget(s) ${marked
          .map(budgetId)
          .join(
            ', ',
          )} carry the plugin's name or channel and may be its own. No second budget is made: ${
          adoptable.length
            ? `name it in gcpSpendProtection.budgets.adopt, or ${second}`
            : second
        }`,
      );
    }
    if (
      proof &&
      !proof.name &&
      input.now.getTime() - (proof.at?.getTime() ?? 0) < UNCONFIRMED_MS
    ) {
      waitForChoice(
        `an earlier creation was not confirmed and its budget is not listed: name it in gcpSpendProtection.budgets.adopt once the console shows it, ${second}, or wait a day`,
        'UPSTREAM_UNAVAILABLE',
      );
    }
  }
  return { ...(await beside()) };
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
