/**
 * Reader of the `gcpSpendProtection` configuration section (spec §6.3, SUITE.md §3 "Zod on every payload"). Each
 * section is validated on its own: an invalid one is reported by path (never by value) and switched off or dropped,
 * and the rest of the plugin keeps working.
 */
import { z } from 'zod';
import { NativeSpendCapConfig, nativeSpendCapSchema } from './nativeSpendCap';
import { WorkloadStopConfig, workloadStopSchema } from './workloadStop';
import {
  configBoolean,
  configNumber,
  isValidEmail,
  normalizeEmail,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GrowthConfig } from '../engine/growth';
import type { PacingConfig } from '../engine/pacing';
import type { EnvironmentPolicy } from '../engine/guardrails';
import { GCP_SPEND_PROTECTION_CONFIG_ROOT } from '../constants';
import { DEFAULT_GROWTH_CONFIG, DEFAULT_PACING_CONFIG } from './defaults';

/** Built-in enforcement providers (ADR 0003). Billing unlinking is deliberately absent. @public */
export const ENFORCEMENT_PROVIDER_IDS = [
  'gcp-native-spend-cap',
  'reversible-workload-stop',
  'webhook',
  'dry-run',
] as const;
/** A built-in provider, or one a backend module adds (`custom-<name>`). @public */
export type EnforcementProviderId =
  | (typeof ENFORCEMENT_PROVIDER_IDS)[number]
  | `custom-${string}`;

/** Ids an adopter's module may register: never one of the built-in ids. @public */
export const CUSTOM_PROVIDER_ID = /^custom-[a-z0-9][a-z0-9-]{0,56}$/;

/** @public */
export interface SpendProtectionConfig {
  mode: 'shadow' | 'active';
  mutationMode: 'api' | 'gitops';
  currency?: string;
  billingAccountId?: string;
  pubsub: {
    enabled: boolean;
    expectedAudience?: string;
    expectedServiceAccount?: string;
    /** Pub/Sub topic the Cloud Billing budgets publish to: `projects/<project>/topics/<topic>`. */
    topic?: string;
    /**
     * gitops: read a budget back from the Budgets API (`budgets.list`) before tying it to a project by its display
     * name; false trusts every publisher on the topic. Default true.
     */
    verifyBudget: boolean;
  };
  /**
   * `api` mode: the existing budgets the plugin may take over, one per project, named by their resource name (#117).
   * No other budget it did not create is ever written.
   */
  budgets: {
    adopt: { projectId: string; budget: string }[];
    /**
     * Projects (or `true`: all) for which the plugin makes its own budget although the one recorded for them has no
     * proof of origin.
     */
    allowSecond: boolean | string[];
    /** Why the section cannot be read, by key path. Any entry stops every budget write of the plugin. */
    problems: string[];
  };
  /** The budget-sync job (Cloud Billing budgets in `api` mode, merge requests in `gitops` mode). */
  budgetSync: { scheduleCron: string };
  /** Where `gitops` mode writes one budget file per project, through gcp-core GitOps. */
  gitops: {
    repository?: string;
    pathTemplate: string;
    baseBranch?: string;
    writeHardCap?: boolean;
  };
  /** Who hears about exception requests: FinOps e-mails (lowercased), and an optional ITSM ticket. */
  notifications: { finopsRecipients: string[]; itsm: boolean };
  /** Exception requests decided by FinOps (#21). */
  exceptions: {
    /** A hard cap that comes back with the end of an exception is told again this many days before. */
    capReturnReminderDays: number;
    /** The furthest last day an approval can be given, in days from today. */
    maxDays: number;
  };
  billingExport: {
    enabled: boolean;
    bigqueryTable?: string;
    location?: string;
    scanScheduleCron: string;
    maxBytesBilled: number;
  };
  environments: Record<string, EnvironmentPolicy>;
  pacing: PacingConfig;
  growthDetection: GrowthConfig & { enabled: boolean };
  alerts: {
    quietHoursToResolve: number;
    /** E-mail contacts of a budget's alerts (issue #95); absent or empty: the feature is off. */
    contacts?: {
      channelProject?: string;
      allowedDomains: string[];
      /** `gitops` only (#99): write the typed addresses in the budget files. Absent: not offered. */
      writeToGit?: boolean;
    };
  };
  enforcement: {
    defaultProvider: EnforcementProviderId;
    /** Oldest billing export row a cap may be decided on, in hours (default 24). */
    maxExportAgeHours?: number;
    /** Most provider calls of one run of the job (default 5). */
    maxCapsPerRun?: number;
    scheduleCron?: string;
    /** Key paths of the section that are wrong: no new cap while there is one. Absent: none. */
    problems?: string[];
    webhook?: {
      url?: string;
      /** Exact host names the url may name. Empty: the webhook provider is not available. */
      allowedHosts?: string[];
      /** HMAC key of the request signature. */
      signingSecret?: string;
      bearerToken?: string;
      timeoutSeconds?: number;
    };
    /** `gcp-native-spend-cap`; absent: the provider is not available. */
    nativeSpendCap?: NativeSpendCapConfig;
    /** `reversible-workload-stop`; absent: the provider is not available. */
    reversibleWorkloadStop?: WorkloadStopConfig;
  };
}

/** @public */
export interface ConfigIssue {
  /** Full key path, e.g. `gcpSpendProtection.pacing.multiplier`. */
  path: string;
  message: string;
  /** A malformed boolean or number, or an unknown enum value: the backend refuses to start. */
  fatal?: boolean;
}

/** @public */
export type ReadConfigResult =
  | { configured: false }
  | { configured: true; config: SpendProtectionConfig; issues: ConfigIssue[] };

const ROOT = GCP_SPEND_PROTECTION_CONFIG_ROOT;
/**
 * Booleans and numbers go through gcp-core's strict helpers (`configBoolean`, `configNumber`): Backstage substitutes
 * `${ENV_VAR}` as a string, so "true"/"false" and plain decimal strings are accepted, and any other value of a boolean
 * or number key is a **fatal** issue (a switch must never fall back to its default because of a typo: it would fail
 * open). A well-typed value out of range is an ordinary issue (default applies, warning logged).
 */
const bool = configBoolean;
const nonNeg = (d: number) => configNumber(d, { min: 0 });
const pos = (d: number) =>
  configNumber(d).refine(v => v > 0, { message: 'must be positive' });
const int = (min: number, d: number) => configNumber(d, { min, int: true });
/** A required number: absent is reported (NaN is not a number for zod), like a malformed value. */
const REQUIRED = Number.NaN;

const pacingSchema = z.object({
  enabled: bool(DEFAULT_PACING_CONFIG.enabled),
  mode: z.enum(['proportional', 'weekly']).default(DEFAULT_PACING_CONFIG.mode),
  multiplier: pos(DEFAULT_PACING_CONFIG.multiplier),
  maxWeeklySharePct: configNumber(DEFAULT_PACING_CONFIG.maxWeeklySharePct, {
    max: 100,
  }).refine(v => v > 0, { message: 'must be positive' }),
  minCostFloor: nonNeg(DEFAULT_PACING_CONFIG.minCostFloor),
});

const g = DEFAULT_GROWTH_CONFIG;
const growthSchema = z.object({
  baselineDays: int(1, g.baselineDays),
  minBaselineDays: int(1, g.minBaselineDays),
  minCost24h: nonNeg(g.minCost24h),
  criticalMinCost24h: nonNeg(g.criticalMinCost24h),
  criticalGrowthFactor: pos(g.criticalGrowthFactor),
  warningGrowthFactor: pos(g.warningGrowthFactor),
  infoGrowthFactor: pos(g.infoGrowthFactor),
  minRobustZ: nonNeg(g.minRobustZ),
  criticalDoublingHours: pos(g.criticalDoublingHours),
  baselineFloor: pos(g.baselineFloor),
});

const environmentSchema = z
  .object({
    defaultThreshold: pos(1).optional(),
    minSelfServiceThreshold: nonNeg(0),
    maxSelfServiceThreshold: pos(REQUIRED),
    allowHardCap: bool(false).optional(),
    allowedCapModes: z
      .enum(['soft_only', 'soft_or_hard', 'hard_admin_only'])
      .optional(),
    defaultHardCapMarginPct: int(0, 20),
    maxHardCapMarginPct: int(0, 100),
  })
  .superRefine((e, ctx) => {
    if (e.allowHardCap !== undefined && e.allowedCapModes !== undefined) {
      const fromFlag = e.allowHardCap
        ? ['soft_or_hard', 'hard_admin_only']
        : ['soft_only'];
      if (!fromFlag.includes(e.allowedCapModes)) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedCapModes'],
          message: 'contradicts allowHardCap',
        });
      }
    }
    if (e.minSelfServiceThreshold > e.maxSelfServiceThreshold) {
      ctx.addIssue({
        code: 'custom',
        path: ['minSelfServiceThreshold'],
        message: 'is above maxSelfServiceThreshold',
      });
    }
    if (e.defaultHardCapMarginPct > e.maxHardCapMarginPct) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultHardCapMarginPct'],
        message: 'is above maxHardCapMarginPct',
      });
    }
  });

const pubsubSchema = z
  .object({
    enabled: bool(false),
    expectedAudience: z.string().min(1).optional(),
    expectedServiceAccount: z.string().min(1).optional(),
    // https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets#NotificationsRule
    topic: z
      .string()
      .regex(
        /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/[A-Za-z][A-Za-z0-9\-_.~+%]{2,254}$/,
        'must be projects/<project>/topics/<topic>',
      )
      .optional(),
    verifyBudget: bool(true),
  })
  .superRefine((p, ctx) => {
    if (!p.enabled) return;
    if (!p.expectedAudience)
      ctx.addIssue({
        code: 'custom',
        path: ['expectedAudience'],
        message: 'is required when pubsub is enabled',
      });
    if (!p.expectedServiceAccount)
      ctx.addIssue({
        code: 'custom',
        path: ['expectedServiceAccount'],
        message: 'is required when pubsub is enabled',
      });
  });

// `<project>.<dataset>.<table>`: project ids (letters, digits, hyphens, optional `domain:` prefix), dataset and table
// names (letters, digits, underscores). Validated because the name is placed in SQL (identifiers cannot be bound).
const TABLE =
  /^[a-z][a-z0-9-]{4,28}[a-z0-9](?::[a-z0-9-]+)?\.[A-Za-z0-9_]{1,1024}\.[A-Za-z0-9_]{1,1024}$/;
const billingExportSchema = z
  .object({
    enabled: bool(false),
    bigqueryTable: z
      .string()
      .regex(TABLE, 'must be <project>.<dataset>.<table>')
      .optional(),
    location: z.string().min(1).optional(),
    scanScheduleCron: z.string().min(1).default('20 */2 * * *'),
    maxBytesBilled: int(1, 1073741824),
  })
  .superRefine((b, ctx) => {
    if (b.enabled && !b.bigqueryTable)
      ctx.addIssue({
        code: 'custom',
        path: ['bigqueryTable'],
        message: 'is required when billingExport is enabled',
      });
  });

const projectId = z
  .string()
  .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'must be a project id');

/** Strict: a mistyped key ignored in silence could give a project a second budget. */
const budgetsSchema = z.strictObject({
  adopt: z
    .array(
      z.strictObject({
        projectId,
        budget: z
          .string()
          .regex(
            /^billingAccounts\/[A-Za-z0-9-]+\/budgets\/[A-Za-z0-9_-]+$/,
            'must be billingAccounts/<id>/budgets/<id>',
          ),
      }),
    )
    .default([])
    .refine(
      list =>
        new Set(list.map(e => e.projectId)).size === list.length &&
        new Set(list.map(e => e.budget)).size === list.length,
      { message: 'names a project or a budget twice' },
    ),
  allowSecond: z.union([z.array(projectId), bool(false)]),
});

/** The keys of the section; another one is reported, it is most likely a typo. */
const ROOT_KEYS = [
  'mode',
  'mutationMode',
  'currency',
  'billingAccountId',
  'pubsub',
  'budgets',
  'budgetSync',
  'gitops',
  'notifications',
  'exceptions',
  'billingExport',
  'environments',
  'pacing',
  'growthDetection',
  'alerts',
  'enforcement',
];

const budgetSyncSchema = z.object({
  scheduleCron: z.string().min(1).default('*/10 * * * *'),
});

const gitopsSchema = z.object({
  repository: z.string().min(1).optional(),
  pathTemplate: z
    .string()
    .min(1)
    .refine(t => t.includes('{projectId}') && !t.startsWith('/'), {
      message: 'must be a relative path containing {projectId}',
    })
    .default('gcp-spend-budgets/{projectId}.json'),
  baseBranch: z.string().min(1).optional(),
  /** Write the hard cap in the budget files (#96). Off: the adopter's copy of the schema may not know the fields. */
  writeHardCap: bool(false).optional(),
});

const notificationsSchema = z.object({
  finopsRecipients: z
    .array(
      z
        .string()
        .refine(isValidEmail, { message: 'must be an e-mail address' })
        .transform(normalizeEmail),
    )
    .default([]),
  itsm: bool(false),
});

const exceptionsSchema = z.object({
  capReturnReminderDays: z.coerce.number().int().min(0).max(31).default(3),
  maxDays: z.coerce.number().int().min(1).max(3660).default(366),
});

const defaultProviderSchema = z
  .union([
    z.enum(ENFORCEMENT_PROVIDER_IDS),
    z.custom<`custom-${string}`>(
      v => typeof v === 'string' && CUSTOM_PROVIDER_ID.test(v),
    ),
  ])
  .default('gcp-native-spend-cap');

/** Each key of `enforcement` is read on its own: a mistake in one never takes the webhook, hence the lifts, with it. */
const enforcementKeys = {
  maxExportAgeHours: configNumber(24, { min: 1 }).optional(),
  maxCapsPerRun: configNumber(5, { min: 1, int: true }).optional(),
  scheduleCron: z.string().min(1).optional(),
  nativeSpendCap: nativeSpendCapSchema,
  reversibleWorkloadStop: workloadStopSchema,
};
const webhookKeys = {
  url: z.string().url().startsWith('https://').optional(),
  allowedHosts: z
    .array(
      z
        .string()
        .min(1)
        .transform(h => h.toLowerCase()),
    )
    .optional(),
  signingSecret: z.string().min(1).optional(),
  bearerToken: z.string().min(1).optional(),
  timeoutSeconds: configNumber(10, { min: 1, max: 60 }).optional(),
};
/** Below this the signature is too weak for new caps; the key still signs a lift. */
const MIN_SIGNING_SECRET = 32;

const contactsSchema = z.object({
  /** Project the Cloud Monitoring notification channels are created in. */
  channelProject: z
    .string()
    .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'must be a project id')
    .optional(),
  allowedDomains: z
    .array(
      z
        .string()
        .regex(
          /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i,
          'must be a domain name (no address, no wildcard)',
        )
        .transform(d => d.toLowerCase()),
    )
    .default([]),
  /** gitops: offer the contacts; the addresses are published in the budget files' repository. Off by default. */
  writeToGit: bool(false).optional(),
});

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const STRICT_TYPE_MESSAGE: Record<string, string> = {
  boolean: 'must be true or false',
  number: 'must be a number',
};

const issueMessage = (i: z.core.$ZodIssue): string => {
  if (i.code === 'custom') return i.message;
  if (i.code === 'unrecognized_keys')
    return `unknown key: ${i.keys.join(', ')}`;
  return `invalid (${i.code})`;
};

const valueAt = (input: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>(
    (v, k) =>
      typeof v === 'object' && v !== null
        ? (v as Record<PropertyKey, unknown>)[k]
        : undefined,
    input,
  );

function readEnforcement(
  raw: unknown,
  issues: ConfigIssue[],
): SpendProtectionConfig['enforcement'] {
  const problems: string[] = [];
  // Never fatal: the backend starts, lifts keep working, and no new cap is applied until it is corrected.
  const problem = (path: string, message: string) => {
    problems.push(`${ROOT}.${path}`);
    issues.push({ path: `${ROOT}.${path}`, message });
  };
  const object = (value: unknown, path: string): Record<string, unknown> => {
    if (value === undefined || value === null) return {};
    if (isObject(value)) return value;
    problem(path, 'must be an object');
    return {};
  };
  const read = (
    source: Record<string, unknown>,
    path: string,
    keys: Record<string, z.ZodType>,
    nested: string[] = [],
  ) => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      if (!(key in keys) && !nested.includes(key)) {
        problem(`${path}.${key}`, 'unknown key');
      }
    }
    for (const [key, schema] of Object.entries(keys)) {
      const r = schema.safeParse(source[key]);
      // The message names the key, never the value.
      if (!r.success) problem(`${path}.${key}`, 'invalid value');
      else if (r.data !== undefined) out[key] = r.data;
    }
    return out;
  };
  const section = object(raw, 'enforcement');
  const provider = defaultProviderSchema.safeParse(section.defaultProvider);
  if (!provider.success) {
    problem('enforcement.defaultProvider', 'is not one of the allowed values');
  }
  const own = read(section, 'enforcement', enforcementKeys, [
    'defaultProvider',
    'webhook',
  ]);
  let webhook: SpendProtectionConfig['enforcement']['webhook'];
  if (section.webhook !== undefined) {
    webhook = read(
      object(section.webhook, 'enforcement.webhook'),
      'enforcement.webhook',
      webhookKeys,
    );
    const secret = webhook?.signingSecret;
    if (secret && secret.length < MIN_SIGNING_SECRET) {
      problem(
        'enforcement.webhook.signingSecret',
        `must hold at least ${MIN_SIGNING_SECRET} characters`,
      );
    }
  }
  return {
    ...own,
    defaultProvider: provider.success ? provider.data : 'dry-run',
    ...(webhook ? { webhook } : {}),
    ...(problems.length ? { problems } : {}),
  };
}

/** @public */
export function readSpendProtectionConfig(raw: unknown): ReadConfigResult {
  if (raw === undefined || raw === null) return { configured: false };
  const issues: ConfigIssue[] = [];
  const report = (prefix: string, error: z.ZodError, input: unknown) => {
    for (const i of error.issues) {
      const path = [prefix, ...i.path.map(String)].filter(Boolean).join('.');
      // The message names the expectation, never the received value (no secret in logs).
      // A present but malformed boolean or number is fatal; an absent required one is an ordinary issue.
      const expected = String((i as { expected?: unknown }).expected);
      const present = valueAt(input, i.path) !== undefined;
      const badType =
        i.code === 'invalid_type' && expected in STRICT_TYPE_MESSAGE && present;
      // An unknown enum value (mode, cap modes, provider…) never falls back to a default: it could be the permissive one.
      const badEnum = i.code === 'invalid_value' && present;
      const fatal = badType || badEnum;
      let message = issueMessage(i);
      if (badType) message = STRICT_TYPE_MESSAGE[expected];
      else if (badEnum) message = 'is not one of the allowed values';
      issues.push({
        path,
        message,
        ...(fatal ? { fatal: true } : {}),
      });
    }
  };
  if (!isObject(raw)) issues.push({ path: ROOT, message: 'must be an object' });
  const section: Record<string, unknown> = isObject(raw) ? raw : {};

  // Scalars parse `undefined` to their default; object sections parse a missing value as `{}`.
  const OBJECT_SECTIONS = [
    'pubsub',
    'billingExport',
    'pacing',
    'growthDetection',
    'alerts',
    'enforcement',
    'budgets',
    'budgetSync',
    'gitops',
    'notifications',
    'exceptions',
  ];
  function parse<T>(key: string, schema: z.ZodType<T>, fallback: T): T {
    const value =
      section[key] ?? (OBJECT_SECTIONS.includes(key) ? {} : undefined);
    const r = schema.safeParse(value);
    if (r.success) return r.data;
    report(`${ROOT}.${key}`, r.error, value);
    return fallback;
  }

  const mode = parse(
    'mode',
    z.enum(['shadow', 'active']).default('shadow'),
    'shadow',
  );
  const mutationMode = parse(
    'mutationMode',
    z.enum(['api', 'gitops']).default('api'),
    'api',
  );
  const currency = parse(
    'currency',
    z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    undefined,
  );
  const billingAccountId = parse(
    'billingAccountId',
    z.string().min(1).optional(),
    undefined,
  );
  const pubsub = parse('pubsub', pubsubSchema, {
    enabled: false,
    verifyBudget: true,
  });
  const billingExport = parse('billingExport', billingExportSchema, {
    enabled: false,
    scanScheduleCron: '20 */2 * * *',
    maxBytesBilled: 1073741824,
  });
  const pacing = parse('pacing', pacingSchema, {
    ...DEFAULT_PACING_CONFIG,
    enabled: false,
  });
  const growth = parse<GrowthConfig & { enabled: boolean }>(
    'growthDetection',
    growthSchema.transform(v => ({ enabled: true, ...v })),
    { enabled: false, ...DEFAULT_GROWTH_CONFIG },
  );
  const alerts: SpendProtectionConfig['alerts'] = parse(
    'alerts',
    z.object({ quietHoursToResolve: pos(48) }),
    { quietHoursToResolve: 48 },
  );
  // Read on its own: a mistake here switches the contacts off (nothing accepted), never the rest of `alerts`.
  const rawContacts = (section.alerts as { contacts?: unknown } | undefined)
    ?.contacts;
  if (rawContacts !== undefined && rawContacts !== null) {
    const r = contactsSchema.safeParse(rawContacts);
    if (r.success) alerts.contacts = r.data;
    else report(`${ROOT}.alerts.contacts`, r.error, rawContacts);
  }
  // Never fatal (the whole Backstage backend would not start), never ignored: any problem stops the budget writes.
  const before = issues.length;
  const read = parse('budgets', budgetsSchema, {
    adopt: [],
    allowSecond: false,
  });
  const budgets: SpendProtectionConfig['budgets'] = {
    ...read,
    problems: issues.splice(before).map(i => `${i.path} ${i.message}`),
  };
  for (const key of Object.keys(section)) {
    if (!ROOT_KEYS.includes(key)) {
      issues.push({ path: `${ROOT}.${key}`, message: 'unknown key' });
    }
  }
  const budgetSync = parse('budgetSync', budgetSyncSchema, {
    scheduleCron: '*/10 * * * *',
  });
  const gitops = parse('gitops', gitopsSchema, {
    pathTemplate: 'gcp-spend-budgets/{projectId}.json',
  });
  const notifications = parse('notifications', notificationsSchema, {
    finopsRecipients: [],
    itsm: false,
  });
  const exceptions = parse('exceptions', exceptionsSchema, {
    capReturnReminderDays: 3,
    maxDays: 366,
  });
  const enforcement = readEnforcement(section.enforcement, issues);

  const environments: Record<string, EnvironmentPolicy> = {};
  const rawEnvs = section.environments ?? {};
  if (!isObject(rawEnvs)) {
    issues.push({
      path: `${ROOT}.environments`,
      message: 'must be a map of environment name to policy',
    });
  } else {
    for (const [name, value] of Object.entries(rawEnvs)) {
      const r = environmentSchema.safeParse(value);
      if (!r.success) {
        report(`${ROOT}.environments.${name}`, r.error, value);
        continue;
      }
      const e = r.data;
      environments[name] = {
        defaultThreshold: e.defaultThreshold ?? e.maxSelfServiceThreshold,
        minSelfServiceThreshold: e.minSelfServiceThreshold,
        maxSelfServiceThreshold: e.maxSelfServiceThreshold,
        allowedCapModes:
          e.allowedCapModes ?? (e.allowHardCap ? 'soft_or_hard' : 'soft_only'),
        defaultHardCapMarginPct: e.defaultHardCapMarginPct,
        maxHardCapMarginPct: e.maxHardCapMarginPct,
      };
    }
  }

  return {
    configured: true,
    issues,
    config: {
      mode,
      mutationMode,
      currency,
      billingAccountId,
      pubsub,
      budgets,
      budgetSync,
      gitops,
      notifications,
      exceptions,
      billingExport,
      environments,
      pacing,
      growthDetection: growth,
      alerts,
      enforcement,
    },
  };
}
