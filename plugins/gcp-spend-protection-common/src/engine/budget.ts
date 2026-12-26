/**
 * The Cloud Billing budget that mirrors a project's monthly threshold (spec §4.1, ADR 0002), as a pure value: the body
 * the Budgets API receives in `mutationMode: api`, and the budget file a merge request carries in `mutationMode: gitops`.
 *
 * Fields, from the Cloud Billing Budget API v1 reference
 * (https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets):
 * - `displayName`: at most 60 characters;
 * - `budgetFilter.projects`: `projects/{project}`; `creditTypesTreatment` (default `INCLUDE_ALL_CREDITS`);
 *   `calendarPeriod` `MONTH`;
 * - `amount.specifiedAmount`: a `google.type.Money`
 *   (https://docs.cloud.google.com/billing/docs/reference/budget/rest/Shared.Types/Money): `units` an int64 string,
 *   `nanos` between -999,999,999 and +999,999,999 with the sign of `units`;
 * - `thresholdRules[]`: `thresholdPercent` where 1.0 is 100 %, `spendBasis` `CURRENT_SPEND` | `FORECASTED_SPEND`;
 * - `notificationsRule.pubsubTopic` `projects/{projectId}/topics/{topic_id}` with `schemaVersion` "1.0", required when a
 *   topic is set.
 */
import { MAX_ALERT_CHANNELS } from './contacts';
import { z } from 'zod';

/** @public */
export interface BudgetThresholdRule {
  thresholdPercent: number;
  spendBasis: 'CURRENT_SPEND' | 'FORECASTED_SPEND';
}

/** Spec §4.1: 50 %, 90 %, 100 %, 150 % actual and 100 % forecast. @public */
export const BUDGET_THRESHOLD_RULES: readonly BudgetThresholdRule[] = [
  { thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
  { thresholdPercent: 0.9, spendBasis: 'CURRENT_SPEND' },
  { thresholdPercent: 1.0, spendBasis: 'CURRENT_SPEND' },
  { thresholdPercent: 1.5, spendBasis: 'CURRENT_SPEND' },
  { thresholdPercent: 1.0, spendBasis: 'FORECASTED_SPEND' },
];

/** @public */
export interface Money {
  currencyCode: string;
  units: string;
  nanos: number;
}

/** Budget body as sent to and read from the Budgets API (fields this plugin manages; others are kept as read). @public */
export interface CloudBillingBudget {
  name?: string;
  etag?: string;
  displayName: string;
  budgetFilter: {
    projects: string[];
    creditTypesTreatment?: string;
    calendarPeriod?: string;
    [other: string]: unknown;
  };
  amount: { specifiedAmount?: Money; [other: string]: unknown };
  thresholdRules: BudgetThresholdRule[];
  notificationsRule?: {
    pubsubTopic?: string;
    schemaVersion?: string;
    disableDefaultIamRecipients?: boolean;
    /** `projects/<project>/notificationChannels/<id>`, e-mail channels, at most 5. */
    monitoringNotificationChannels?: string[];
    [other: string]: unknown;
  };
  /** A spend cap budget accepts no notification channel and no topic ("must be empty", NotificationsRule). */
  spendCap?: unknown;
}

/** @public */
export interface BudgetTarget {
  projectId: string;
  /** Used in the filter when gcp-core knows it (the Terraform provider documents `projects/{project_number}`). */
  projectNumber?: string;
  amount: number;
  currency: string;
  /** `projects/<project>/topics/<topic>`; no notifications rule without it. */
  topic?: string;
  /** `gitops` only: the addresses to warn, written in the budget file (#99). */
  alertContacts?: readonly string[];
  /** `gitops` only: the hard cap, written in the budget file (#96). Absent for a soft budget. */
  hardCap?: BudgetFileCap;
}

const NANOS = 1_000_000_000;

/** A non-negative amount as `google.type.Money`, rounded to the cent first (no float noise in `nanos`). @public */
export function toMoney(amount: number, currencyCode: string): Money {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('a budget amount must be a finite, non-negative number');
  }
  const cents = Math.round(amount * 100);
  const units = Math.floor(cents / 100);
  return {
    currencyCode,
    units: String(units),
    nanos: (cents - units * 100) * (NANOS / 100),
  };
}

/** Project id syntax (Resource Manager: 6 to 30 lowercase letters, digits, hyphens, starting with a letter). */
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

const DISPLAY_NAME_MAX = 60;
const DISPLAY_NAME_PREFIX = 'gcp-spend-protection ';

/** The budget's display name: the prefix and the project id (at most 51 characters, never truncated). @public */
export function budgetDisplayName(projectId: string): string {
  return `${DISPLAY_NAME_PREFIX}${projectId}`.slice(0, DISPLAY_NAME_MAX);
}

/**
 * The project id a budget display name written by {@link budgetDisplayName} stands for, or undefined. Lets a budget
 * notification of a budget the plugin did not create itself (`mutationMode: gitops`, applied by the adopter's IaC from
 * the budget file's `displayName`) be tied to its project.
 * @public
 */
export function projectIdFromBudgetDisplayName(
  displayName: string | undefined,
): string | undefined {
  if (!displayName?.startsWith(DISPLAY_NAME_PREFIX)) return undefined;
  const projectId = displayName.slice(DISPLAY_NAME_PREFIX.length);
  return PROJECT_ID.test(projectId) ? projectId : undefined;
}

/** @public */
export function buildBudget(target: BudgetTarget): CloudBillingBudget {
  return {
    displayName: budgetDisplayName(target.projectId),
    budgetFilter: {
      projects: [`projects/${target.projectNumber ?? target.projectId}`],
      creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
      calendarPeriod: 'MONTH',
    },
    amount: { specifiedAmount: toMoney(target.amount, target.currency) },
    thresholdRules: BUDGET_THRESHOLD_RULES.map(r => ({ ...r })),
    ...(target.topic
      ? {
          notificationsRule: {
            pubsubTopic: target.topic,
            schemaVersion: '1.0',
          },
        }
      : {}),
  };
}

const ACCOUNT_ID = /^[A-Za-z0-9-]+$/;
const BUDGET_NAME =
  /^billingAccounts\/([A-Za-z0-9-]+)\/budgets\/[A-Za-z0-9_-]+$/;

/**
 * The bare billing account id of `<id>`, `billingAccounts/<id>` or a budget name `billingAccounts/<id>/budgets/<b>`,
 * or undefined when the value is none of these.
 * @public
 */
export function billingAccountIdOf(
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  const budget = BUDGET_NAME.exec(value);
  if (budget) return budget[1];
  const id = value.startsWith('billingAccounts/')
    ? value.slice('billingAccounts/'.length)
    : value;
  return ACCOUNT_ID.test(id) ? id : undefined;
}

/** `unknown`: it filters on one project number, and the project's own number is not known. @public */
export type BudgetOwnership = 'yes' | 'no' | 'unknown';

/**
 * Whether `budget` tracks exactly the project, on the project's billing account (`projects/<id>` or
 * `projects/<number>`). A budget recorded or found for a project is checked with this before any update, so a budget of
 * another account or another scope is never rewritten. `scopeListed`: the budget came from `budgets.list` with the
 * project's `scope`, which vouches for the project when its number is unknown (the API may report the filter by
 * number); never for the account or for a wider filter. Without either, a filter by number is `unknown`, never `no`.
 * @public
 */
export function budgetOwnership(
  budget: CloudBillingBudget,
  owner: {
    billingAccountId: string;
    projectId: string;
    projectNumber?: string;
  },
  options: { scopeListed?: boolean } = {},
): BudgetOwnership {
  const name = budget.name ? BUDGET_NAME.exec(budget.name) : null;
  if (!name || name[1] !== billingAccountIdOf(owner.billingAccountId)) {
    return 'no';
  }
  const projects = budget.budgetFilter?.projects ?? [];
  if (projects.length !== 1) return 'no';
  const scopes = [`projects/${owner.projectId}`];
  if (owner.projectNumber) scopes.push(`projects/${owner.projectNumber}`);
  if (scopes.includes(projects[0])) return 'yes';
  if (owner.projectNumber) return 'no';
  if (options.scopeListed) return 'yes';
  return /^projects\/\d+$/.test(projects[0]) ? 'unknown' : 'no';
}

/** {@link budgetOwnership} is `yes`. @public */
export function budgetIsOwnedBy(
  budget: CloudBillingBudget,
  owner: Parameters<typeof budgetOwnership>[1],
  options: { scopeListed?: boolean } = {},
): boolean {
  return budgetOwnership(budget, owner, options) === 'yes';
}

const sameMoney = (a?: Money, b?: Money) =>
  !!a &&
  !!b &&
  a.currencyCode === b.currencyCode &&
  String(a.units ?? '0') === String(b.units ?? '0') &&
  (a.nanos ?? 0) === (b.nanos ?? 0);

const FILTER_KEYS = new Set([
  'projects',
  'calendarPeriod',
  'creditTypesTreatment',
]);

const isSet = (v: unknown) =>
  v !== undefined &&
  v !== null &&
  !(typeof v === 'object' && Object.keys(v).length === 0);

/**
 * Why the plugin's reading of this budget would not be the project's monthly spend in the policy's currency: a filter
 * on part of the spend (services, labels, subaccounts, folders, or a filter this version does not know), another period,
 * another credit treatment or another currency. Only the names are returned, never the values.
 * @public
 */
export function budgetReadingProblems(
  budget: CloudBillingBudget,
  currency: string,
): string[] {
  const filter = budget.budgetFilter;
  const problems = Object.keys(filter)
    .filter(k => !FILTER_KEYS.has(k) && isSet(filter[k]))
    .map(k => `it has a filter on ${k}`);
  // Unset is the month, unless a custom period replaces it (already reported above).
  const period = filter.calendarPeriod ?? 'MONTH';
  if (period !== 'MONTH') problems.push(`its calendarPeriod is ${period}`);
  const credits = filter.creditTypesTreatment ?? 'INCLUDE_ALL_CREDITS';
  if (credits !== 'INCLUDE_ALL_CREDITS') {
    problems.push(`its creditTypesTreatment is ${credits}`);
  }
  const other = budget.amount?.specifiedAmount?.currencyCode;
  if (other && other !== currency) problems.push(`its amount is in ${other}`);
  return problems;
}

/** A field of an existing budget the sync may write, the notification rule apart. @public */
export type BudgetField = 'displayName' | 'amount' | 'thresholdRules';

/**
 * The fields of an existing budget that differ from what the plugin would write. On a budget it did not create, only the
 * amount (the saved threshold); on its own, the name and the thresholds too. The filter is never rewritten.
 * @public
 */
export function budgetFieldsToWrite(
  desired: CloudBillingBudget,
  actual: CloudBillingBudget,
  options: { created: boolean },
): BudgetField[] {
  const rules = (b: CloudBillingBudget) =>
    JSON.stringify(
      (b.thresholdRules ?? []).map(r => [
        r.thresholdPercent,
        r.spendBasis ?? 'CURRENT_SPEND',
      ]),
    );
  const fields: BudgetField[] = [];
  if (options.created && actual.displayName !== desired.displayName) {
    fields.push('displayName');
  }
  if (
    !sameMoney(actual.amount?.specifiedAmount, desired.amount.specifiedAmount)
  ) {
    fields.push('amount');
  }
  if (options.created && rules(actual) !== rules(desired)) {
    fields.push('thresholdRules');
  }
  return fields;
}

/**
 * The budget file of `mutationMode: gitops`: one JSON file per project, read by the adopter's IaC (for example the
 * `google_billing_budget` resource of `templates/terraform/budgets.tf`) and validated by `templates/ci/`. Its JSON
 * Schema is `schemas/budget-file.schema.json`, generated from this definition (`yarn schemas:generate`).
 * @public
 */
export const budgetFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: z.string().regex(PROJECT_ID),
    projectNumber: z
      .string()
      .regex(/^[0-9]{1,20}$/)
      .optional(),
    displayName: z.string().min(1).max(DISPLAY_NAME_MAX),
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    amount: z
      .object({
        units: z.string().regex(/^[0-9]{1,18}$/),
        nanos: z.number().int().min(0).max(999_999_999),
      })
      .strict(),
    thresholdRules: z
      .array(
        z
          .object({
            thresholdPercent: z.number().positive(),
            spendBasis: z.enum(['CURRENT_SPEND', 'FORECASTED_SPEND']),
          })
          .strict(),
      )
      .min(1),
    pubsubTopic: z
      .string()
      .regex(/^projects\/[^/]+\/topics\/[^/]+$/)
      .optional(),
    /** E-mail addresses the IaC creates notification channels for; absent when there is none (#99). */
    alertContacts: z
      .array(
        z
          .string()
          .max(320)
          .regex(/^[^@\s]+@[^@\s]+$/),
      )
      .min(1)
      .max(MAX_ALERT_CHANNELS)
      .refine(a => new Set(a).size === a.length, { message: 'must be unique' })
      // A refinement does not reach the JSON Schema: said for the validators of the adopter's repository.
      .meta({ uniqueItems: true })
      .optional(),
    /**
     * The cap mode and margin stored for the project (#96), written for a hard cap only: absent means a soft budget,
     * or a file written before. Information: the plugin enforces, never the IaC that reads this file.
     */
    capMode: z.enum(['SOFT', 'HARD']).optional(),
    hardCapMarginPct: z.number().min(0).optional(),
    /** Who would act on the cap, as configured when the file was written; `none`: nothing would. */
    capEnforcement: z
      .object({
        provider: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
        /** The day this was written: a snapshot of the configuration of that day, not of now. */
        asOf: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/),
        appliesTo: z.enum(['project', 'each-service']).optional(),
        note: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** @public */
export type BudgetFile = z.infer<typeof budgetFileSchema>;

/** A hard cap as the budget file says it (#96). @public */
export interface BudgetFileCap {
  marginPct: number;
  /** The provider that would act, or `none`. */
  provider: string;
  /** The day (UTC, `YYYY-MM-DD`) of this snapshot. */
  asOf: string;
}

const CAP_NOTE =
  'Not enforced by this file: a snapshot of the day in asOf. The plugin acts, and its page says whether the cap is enforced now.';
const NO_CAP_NOTE =
  'Nothing enforces this cap as configured on the day in asOf.';

/** @public */
export function buildBudgetFile(target: BudgetTarget): BudgetFile {
  const money = toMoney(target.amount, target.currency);
  return {
    schemaVersion: 1,
    projectId: target.projectId,
    ...(target.projectNumber ? { projectNumber: target.projectNumber } : {}),
    displayName: budgetDisplayName(target.projectId),
    currencyCode: money.currencyCode,
    amount: { units: money.units, nanos: money.nanos },
    thresholdRules: BUDGET_THRESHOLD_RULES.map(r => ({ ...r })),
    ...(target.topic ? { pubsubTopic: target.topic } : {}),
    ...(target.alertContacts?.length
      ? { alertContacts: [...target.alertContacts] }
      : {}),
    ...(target.hardCap
      ? {
          capMode: 'HARD' as const,
          hardCapMarginPct: target.hardCap.marginPct,
          capEnforcement: {
            provider: target.hardCap.provider,
            asOf: target.hardCap.asOf,
            ...(target.hardCap.provider === 'none'
              ? {}
              : {
                  appliesTo:
                    target.hardCap.provider === 'gcp-native-spend-cap'
                      ? ('each-service' as const)
                      : ('project' as const),
                }),
            note: target.hardCap.provider === 'none' ? NO_CAP_NOTE : CAP_NOTE,
          },
        }
      : {}),
  };
}

/** Path of a project's budget file; the project id is checked so it can never leave the template's directory. @public */
export function budgetPath(template: string, projectId: string): string {
  if (!PROJECT_ID.test(projectId)) {
    throw new Error('not a Google Cloud project id');
  }
  return template.split('{projectId}').join(projectId);
}

/** File names of the committed JSON Schemas, in the `schemas/` folder of the repository. @public */
export const CONTRACT_SCHEMA_FILES = {
  budgetFile: 'budget-file.schema.json',
} as const;

// `$id` holds the major version: an identifier of this project, not a promise that the file is served there.
const SCHEMA_ID_BASE =
  'https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/schemas/v1/';

/**
 * The public JSON Schemas (draft 2020-12), generated from the Zod contracts: file name to file content. Pure and
 * deterministic; `yarn schemas:generate` writes them to `schemas/`, `yarn schemas:check` fails when they differ.
 * @public
 */
export function generateContractSchemas(): Record<string, string> {
  const file = CONTRACT_SCHEMA_FILES.budgetFile;
  // `unrepresentable` stays 'throw': a construct JSON Schema cannot express fails the generation, never becomes `{}`.
  const { $schema, ...rest } = z.toJSONSchema(budgetFileSchema, {
    target: 'draft-2020-12',
    io: 'input',
  }) as Record<string, unknown>;
  return {
    [file]: `${JSON.stringify(
      {
        $schema,
        $id: `${SCHEMA_ID_BASE}${file}`,
        title: 'gcp-spend-protection budget file',
        description:
          'One Cloud Billing budget per project, written by gcp-spend-protection in mutationMode gitops (HOW_TO_INTEGRATE.md).',
        ...rest,
      },
      null,
      2,
    )}\n`,
  };
}
