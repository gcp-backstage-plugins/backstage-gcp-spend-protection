/**
 * Project list and detail routes (spec §6.2 `GET /projects`, §3.1 scoping through gcp-core). A caller sees the
 * projects the gcp-core resolver grants them at `read` or higher; `gcp.spend.admin.manage` sees every project the
 * plugin knows. A project outside the caller's scope answers 404, like a missing one (no existence leak). A resolver
 * failure answers 503: an empty list would be presented as the truth. `PUT /v1/projects/:projectId/policy` applies a
 * change through the guardrail engine: within policy it is saved and audited, above the ceiling it becomes the
 * project's pending exception request.
 */
import { savePolicy } from '../store/savePolicy';
import { errorSummary } from '../util/errorSummary';
import { LoggerService } from '@backstage/backend-plugin-api';
import type { BasicPermission } from '@backstage/plugin-permission-common';
import {
  GcpCoreError,
  ProjectAccessLevel,
  ScopedGcpProject,
  toErrorBody,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpProjectAccessResolver } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  checkAlertContacts,
  EnvironmentPolicy,
  evaluatePacing,
  evaluatePolicyChange,
  gcpSpendAdminManagePermission,
  gcpSpendProjectConfigurePermission,
  gcpSpendProjectReadPermission,
  MAX_ALERT_CHANNELS,
  addDays,
  billingDay,
  monthProgress,
  notificationChannelId,
  PacingConfig,
  referencedChannelId,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import express from 'express';
import Router from 'express-promise-router';
import { z } from 'zod';
import {
  channelStateOf,
  isWorkingState,
  referenceRefusal,
} from '../budgets/contactChannels';
import type { NotificationChannel } from '../budgets/notificationChannelsClient';
import type {
  AlertContacts,
  ContactsStore,
  ContactState,
} from '../store/ContactsStore';
import type { WorkloadPreview } from '../enforcement/workloadStop';
import type { LiftOutcome } from '../enforcement/enforceJob';
import type { EnforcementView, ProjectCapView } from '../enforcement/view';
import type { OutboxStore } from '../store/OutboxStore';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import type {
  TransactionalWrites,
  TransactionalWriteScope,
} from '../store/transactionalWrites';

/** Who calls, and what they may do; built from `httpAuth`, `userInfo`, the catalog and `permissions` in plugin.ts. */
export interface RequestAccess {
  /** Who acts, for the audit log: the e-mail, or the user's entity reference while the catalog cannot say. */
  actor?(req: express.Request): Promise<{ email: string }>;
  identify(req: express.Request): Promise<{ email: string; groups: string[] }>;
  isAllowed(
    req: express.Request,
    permission: BasicPermission,
  ): Promise<boolean>;
}

export interface ProjectsRouterDeps {
  logger: LoggerService;
  /** Wraps each request, so that what is costly to read is read once in it. */
  perRequest?: express.RequestHandler;
  now: () => Date;
  /** `gcpSpendProtection.currency`: set on a project's first policy (amounts are never converted). */
  currency?: string;
  pacing: PacingConfig;
  access: RequestAccess;
  projects: Pick<
    GcpProjectAccessResolver,
    'listUserProjects' | 'checkProjectAccess'
  >;
  store: Pick<
    SpendStore,
    | 'listPolicies'
    | 'dailyCosts'
    | 'listAlerts'
    | 'knownProjectIds'
    | 'getPolicy'
    | 'topServices'
    | 'listThresholdRequests'
  >;
  outbox: Pick<OutboxStore, 'budgetSyncStates'>;
  /** What the UI shows and guides with: the effective shadow mode, how budgets change, the enforcement provider. */
  settings: {
    shadowMode: boolean;
    mutationMode: 'api' | 'gitops';
    enforcementProvider: string;
    /** `merge`: a saved hard cap takes effect when the change request of its budget file is merged (#96). */
    capAppliesOn?: 'save' | 'merge';
  };
  /** Why `budgets` cannot be read (no budget is written meanwhile), and the projects it names to no effect. */
  budgetProblems: readonly string[];
  unmatchedBudgetEntries(): Promise<string[]>;
  /** Recorded budgets that are written only once `budgets.adopt` names them. */
  budgetsToAdopt(): Promise<{ projectId: string; budget: string }[]>;
  /** Every state change and its audit row, in one database transaction. */
  writes: TransactionalWrites;
  /**
   * Alert contacts (#95), existing channels and default recipients (#100). Absent: not offered (no accepted domain, or
   * no channel project in `mutationMode: api`). `gitops` (#99): the typed addresses only, written in the budget file.
   */
  contacts?: {
    allowedDomains: readonly string[];
    store: Pick<ContactsStore, 'get' | 'list'>;
    channelProject: string;
    /** The e-mail channels of the channel project, read at save time. */
    listChannels(): Promise<NotificationChannel[]>;
    gitops?: boolean;
  };
  /** `gcpSpendProtection.environments`: ceilings and allowed cap modes per environment. */
  environments: Readonly<Record<string, EnvironmentPolicy>>;
  /** Hard caps: what is enforced, and the lift. Absent: nothing is said to be enforced and there is no lift. */
  enforcement?: EnforcementView & {
    /** Writes Backstage's amounts over spend caps changed by hand; false when it could not. */
    restoreAmount(projectId: string, actor: string): Promise<boolean>;
    /** Null when the provider stops no workload of this project. */
    preview(projectId: string): Promise<WorkloadPreview | null>;
    lift(options: {
      projectId: string;
      actor: string;
      release?: boolean;
    }): Promise<LiftOutcome>;
  };
}

const policyBodySchema = z.object({
  monthlyThreshold: z.number().finite().positive(),
  capMode: z.enum(['SOFT', 'HARD']),
  hardCapMarginPct: z.number().int().optional(),
  hardCapConfirmed: z.boolean().optional(),
  justification: z.string().max(2000).optional(),
  pacingEnabled: z.boolean().optional(),
  /** E-mail addresses to warn about the budget; omitted: unchanged; empty: none. */
  alertContacts: z.array(z.string().max(320)).max(100).optional(),
  /** Names of existing channels of the channel project; omitted: unchanged; empty: none. */
  alertChannels: z.array(z.string().max(320)).max(20).optional(),
  /** No e-mail to the billing account administrators and users. Omitted: unchanged. */
  disableDefaultRecipients: z.boolean().optional(),
});

export interface ProjectSummary {
  projectId: string;
  displayName: string;
  environment: string | null;
  accessLevel: ProjectAccessLevel;
  policy: {
    monthlyThreshold: number;
    currency: string | null;
    capMode: ProjectPolicy['capMode'];
    pacingEnabled: boolean;
    isCapped: boolean;
  } | null;
  monthToDateNetCost: number;
  pacing: {
    indicator: string;
    alert: boolean;
    spendRatio: number;
    elapsedRatio: number;
  } | null;
  openAlerts: number;
  /** Highest severity among open and acknowledged alerts. */
  alertLevel: 'CRITICAL' | 'WARNING' | 'INFO' | null;
  /** The policy's threshold, else the environment default; null when neither exists. */
  effectiveThreshold: number | null;
  thresholdIsDefault: boolean;
  hardCapMarginPct: number | null;
  /**
   * In shadow mode only: what the first live runs would do to the project. Absent where it is known that they would
   * stop nothing; `unknown` says why it cannot be known.
   */
  whenLive?: 'stops' | 'stops_once_merged' | 'unknown';
  whenLiveReason?: string;
  /** The last 30 complete billing days (US Pacific time), zero-filled, oldest first. */
  dailySpend: Array<{ date: string; netCost: number }>;
  topServices: Array<{
    serviceId: string;
    description: string | null;
    netCost: number;
  }>;
  /** While a cap holds: whether the caller may lift it, and whether only FinOps may. */
  lift?: { allowed: boolean; finopsOnly?: true };
  budgetSync: {
    status: string;
    lastError: string | null;
    changeRequestUrl: string | null;
  } | null;
  /**
   * Alert contacts, only for a holder of `gcp.spend.project.configure` who may save this project's policy; `state` is
   * that of the address' notification channel at the latest sync (null: not synced).
   */
  alertContacts?: Array<{ email: string; state: ContactState | null }>;
  /** `gitops`: addresses kept from `api` mode, not written to Git, that a save of contacts would replace. */
  apiModeContacts?: number;
  /** With `alertContacts`: the existing channels referred to, by name; never their address. */
  alertChannels?: Array<{ name: string; state: ContactState | null }>;
  /** With `alertContacts`: what FinOps asked, and whether the budget has its default recipients disabled now. */
  disableDefaultRecipients?: boolean;
  defaultRecipientsDisabled?: boolean;
  pendingRequest: {
    id: number;
    requestedThreshold: number;
    requestedCapMode: string;
    requesterEmail: string;
    createdAt: string;
  } | null;
  /** Whether the hard cap of this project is enforced, and why not. */
  hardCap?: ProjectCapView['hardCap'];
  cap?: ProjectCapView['cap'];
  /** Google's budget holds another amount than the saved one, changed outside Backstage. */
  budgetDifference?: {
    google: string;
    backstage: number;
    currency: string | null;
  };
  /** Why a hard cap saved now would never be applied. */
  hardCapBlocker?:
    | 'environment_unknown'
    | 'environment_changed'
    | 'not_allowed'
    | 'excluded';
}

const liftBodySchema = z
  .object({
    /** FinOps: record the cap as lifted without calling the provider (restored by hand). */
    release: z.boolean().optional(),
    /** Why, as the page asks it; recorded in the audit log. */
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const LIFT_REFUSALS = {
  busy: [
    409,
    'CAP_BUSY',
    'the cap of this project is being changed; retry in a moment',
  ],
  not_capped: [409, 'NOT_CAPPED', 'no cap is in force on this project'],
  provider_unavailable: [
    503,
    'PROVIDER_UNAVAILABLE',
    'the provider that applied this cap is not available; FinOps can release the cap once the project is restored by hand',
  ],
  provider_failed: [
    502,
    'UPSTREAM_ERROR',
    'the provider did not lift the cap; it stays in force, retry later',
  ],
} as const;

/**
 * In `gitops`, only addresses typed for Git exist, and nothing of the channels `api` mode holds: neither is shown,
 * counted nor written.
 */
const inThisMode = (
  c: AlertContacts | undefined,
  gitops: boolean | undefined,
): AlertContacts | undefined => {
  if (!gitops || !c) return c;
  if (!c.inGit) return undefined;
  return {
    ...c,
    channelStates: {},
    foreignChannels: 0,
    foreignChannelIds: [],
    channelRefs: [],
    disableDefaults: false,
    defaultsOffChannels: null,
  };
};

const keptFromApi = (
  c: AlertContacts | undefined,
  gitops: boolean | undefined,
) =>
  gitops && c && !c.inGit && c.emails.length
    ? { apiModeContacts: c.emails.length }
    : {};

const defaultsOf = (c: AlertContacts | undefined) => ({
  disableDefaultRecipients: c?.disableDefaults ?? false,
  defaultRecipientsDisabled: !!c?.defaultsOffChannels,
});

const recipientsOf = (c: AlertContacts | undefined) => ({
  alertContacts: (c?.emails ?? []).map(email => ({
    email,
    state: c!.channelStates[email] ?? null,
  })),
  alertChannels: (c?.channelRefs ?? []).map(name => ({
    name,
    state: c!.channelStates[name] ?? null,
  })),
  ...defaultsOf(c),
});

const SEVERITY_RANK = { INFO: 1, WARNING: 2, CRITICAL: 3 } as const;

const RECIPIENT_REFUSALS = {
  invalid_address: 'is not an e-mail address',
  domain_not_accepted: 'is not of an accepted domain',
  too_many: `a budget takes at most ${MAX_ALERT_CHANNELS} e-mail channels, those not added here included`,
  not_offered: 'alert contacts are not offered by this configuration',
  unusable_channel:
    'cannot be used: give the name of an e-mail channel of the channel project that may be linked',
  no_recipient:
    'the default recipients are disabled only with an alert contact or channel',
  no_working_recipient:
    'the default recipients are disabled only with a contact or channel that works',
} as const;

type RecipientField =
  | 'alertContacts'
  | 'alertChannels'
  | 'disableDefaultRecipients';

interface Refusal {
  ok: false;
  field: RecipientField;
  reason: keyof typeof RECIPIENT_REFUSALS;
  index?: number;
  /** For the backend log only. */
  cause?: string;
}

function refuseRecipients(res: express.Response, refusal: Refusal) {
  const { field, reason, index } = refusal;
  // The message names the position, never the address.
  const noun = field === 'alertChannels' ? 'channel' : 'address';
  const at = index === undefined ? '' : `${noun} ${index + 1} `;
  res.status(400).json({
    error: {
      code: 'INVALID_REQUEST',
      message: `${field}: ${at}${RECIPIENT_REFUSALS[reason]}`,
      details: {
        field,
        reason,
        ...(index === undefined ? {} : { index }),
      },
    },
  });
}

const sameValues = (a: string[], b: string[]) =>
  a.length === b.length && a.every(e => b.includes(e));

/** The recipients as they will be saved, and whether that differs from what is stored. */
interface Recipients {
  emails: string[];
  channelRefs: string[];
  disableDefaults: boolean;
}

/**
 * The recipients a policy body asks for, checked before anything is written. Whoever may set the project may also
 * disable its default recipients (question 8). Removing the last contact or channel brings them back.
 */
async function checkRecipients(
  contacts: NonNullable<ProjectsRouterDeps['contacts']>,
  stored: AlertContacts | undefined,
  body: z.infer<typeof policyBodySchema>,
): Promise<Refusal | { ok: true; next: Recipients; changed: boolean }> {
  const before: Recipients = {
    emails: stored?.emails ?? [],
    channelRefs: stored?.channelRefs ?? [],
    disableDefaults: stored?.disableDefaults ?? false,
  };
  const asked = body.disableDefaultRecipients;
  const domains = contacts.allowedDomains;
  let listed: NotificationChannel[] | undefined;
  const channelsById = async () => {
    listed ??= await contacts.listChannels();
    return new Map(listed.map(c => [notificationChannelId(c.name!), c]));
  };

  let channelRefs = before.channelRefs;
  if (body.alertChannels) {
    const kept = new Map(
      before.channelRefs.map(n => [notificationChannelId(n), n]),
    );
    const next = new Map<string, string>();
    for (const [index, value] of body.alertChannels.entries()) {
      const refused = (cause: string): Refusal => ({
        ok: false,
        field: 'alertChannels',
        reason: 'unusable_channel',
        index,
        cause,
      });
      const id = referencedChannelId(value, contacts.channelProject);
      if (!id) return refused('not a channel name of the channel project');
      // A channel already referred to is not asked again: one deleted since never blocks another change.
      let name = kept.get(id);
      if (!name) {
        const channel = (await channelsById()).get(id);
        if (!channel) return refused('no such e-mail channel');
        const cause = referenceRefusal(channel, domains);
        if (cause) return refused(cause);
        name = channel.name!;
      }
      next.set(id, name);
    }
    channelRefs = [...next.values()];
  }

  let emails = before.emails;
  // A referred channel that is already on the budget counts once.
  const onBudget = new Set(stored?.foreignChannelIds ?? []);
  const others =
    (stored?.foreignChannels ?? 0) +
    channelRefs.filter(n => !onBudget.has(notificationChannelId(n))).length;
  if (body.alertContacts) {
    const check = checkAlertContacts(body.alertContacts, domains, others);
    if (!check.ok) {
      const { reason, index } = check;
      return { ok: false, field: 'alertContacts', reason, index };
    }
    emails = check.addresses;
  }
  if (
    body.alertChannels &&
    channelRefs.length > 0 &&
    emails.length + others > MAX_ALERT_CHANNELS
  ) {
    return { ok: false, field: 'alertChannels', reason: 'too_many' };
  }

  let disableDefaults = asked ?? before.disableDefaults;
  const newly = disableDefaults && !before.disableDefaults;
  if (emails.length + channelRefs.length === 0) {
    if (newly) {
      return {
        ok: false,
        field: 'disableDefaultRecipients',
        reason: 'no_recipient',
      };
    }
    disableDefaults = false;
  } else if (newly) {
    // An address not synced yet has no known state: the job keeps the defaults until its channel works.
    let works = emails.some(e => {
      const state = stored?.channelStates[e];
      return !state || isWorkingState(state);
    });
    for (const ref of works ? [] : channelRefs) {
      const channel = (await channelsById()).get(notificationChannelId(ref));
      works ||=
        !!channel &&
        !referenceRefusal(channel, domains) &&
        isWorkingState(channelStateOf(channel));
    }
    if (!works) {
      return {
        ok: false,
        field: 'disableDefaultRecipients',
        reason: 'no_working_recipient',
      };
    }
  }
  return {
    ok: true,
    next: { emails, channelRefs, disableDefaults },
    changed:
      !sameValues(before.emails, emails) ||
      !sameValues(before.channelRefs, channelRefs) ||
      before.disableDefaults !== disableDefaults,
  };
}

const sendError = (
  res: express.Response,
  status: number,
  code: string,
  message: string,
) => res.status(status).json({ error: { code, message } });

class ResolverUnavailable extends Error {}

/** What the first live runs would do, over every project; nothing is promised while one is unknown. */
const liveCounts = (summaries: ProjectSummary[]) => {
  const count = (value: ProjectSummary['whenLive']) =>
    summaries.filter(s => s.whenLive === value).length;
  const stops = count('stops');
  const stopsOnceMerged = count('stops_once_merged');
  const unknown = count('unknown');
  return {
    stops,
    stopsOnceMerged,
    unknown,
    nothingWouldBeStopped: stops + stopsOnceMerged + unknown === 0,
  };
};

export function createProjectsRouter(deps: ProjectsRouterDeps): express.Router {
  const router = Router();
  router.use(express.json({ limit: '64kb' }));
  // After the body parser: the context would be lost across the events of the body's stream.
  if (deps.perRequest) router.use(deps.perRequest);

  /** The projects whose alert addresses the caller may read: those whose policy they may save (as PUT decides). */
  async function addressReader(req: express.Request, isAdmin: boolean) {
    const configure = await deps.access.isAllowed(
      req,
      gcpSpendProjectConfigurePermission,
    );
    return (p: ScopedGcpProject) =>
      configure && (isAdmin || p.accessLevel !== 'read');
  }

  async function scope(req: express.Request): Promise<{
    who: { email: string; groups: string[] };
    isAdmin: boolean;
    projects: ScopedGcpProject[];
  }> {
    const who = await deps.access.identify(req);
    let granted: ScopedGcpProject[];
    try {
      granted = await deps.projects.listUserProjects(
        who.email,
        who.groups,
        'read',
      );
    } catch (e) {
      deps.logger.warn(`gcp-core project resolver failed: ${errorSummary(e)}`);
      throw new ResolverUnavailable();
    }
    if (!(await deps.access.isAllowed(req, gcpSpendAdminManagePermission))) {
      return { who, isAdmin: false, projects: granted };
    }
    const byId = new Map(granted.map(p => [p.projectId, p]));
    for (const id of await deps.store.knownProjectIds()) {
      const known = byId.get(id);
      byId.set(
        id,
        known
          ? { ...known, accessLevel: 'admin' }
          : {
              projectId: id,
              displayName: id,
              labels: {},
              accessLevel: 'admin',
              accessSource: 'gcp-spend-protection-admin',
            },
      );
    }
    return { who, isAdmin: true, projects: [...byId.values()] };
  }

  async function summarize(
    list: ScopedGcpProject[],
    readsAddresses: (p: ScopedGcpProject) => boolean,
    isAdmin: boolean,
  ) {
    const now = deps.now();
    const progress = monthProgress(now);
    const from = `${progress.periodKey}-01`;
    const to = billingDay(now);
    const ids = list.map(p => p.projectId);
    const policies = new Map(
      (ids.length ? await deps.store.listPolicies(ids) : []).map(p => [
        p.projectId,
        p,
      ]),
    );
    const open = ids.length
      ? await deps.store.listAlerts({
          projectIds: ids,
          status: ['OPEN', 'ACKNOWLEDGED'],
        })
      : [];
    const sparkFrom = addDays(to, -30);
    const top = ids.length ? await deps.store.topServices(ids) : {};
    const syncs = new Map(
      (ids.length ? await deps.outbox.budgetSyncStates(ids) : []).map(b => [
        b.projectId,
        b,
      ]),
    );
    const pending = new Map(
      (ids.length
        ? await deps.store.listThresholdRequests({
            projectIds: ids,
            status: ['PENDING'],
          })
        : []
      ).map(r => [r.projectId, r]),
    );
    const contacts = new Map<string, AlertContacts>(
      (deps.contacts && ids.length
        ? await deps.contacts.store.list(ids)
        : []
      ).map(c => [c.projectId, c]),
    );
    /** While a cap holds or may hold the project: whether this caller may lift it (#149). */
    const liftOffer = async (
      p: ScopedGcpProject,
      view: ProjectCapView | undefined,
    ) => {
      const status = view?.cap?.status;
      const holds =
        status === 'applying' ||
        status === 'enforced' ||
        status === 'unknown' ||
        status === 'lift_unconfirmed';
      if (!holds || !deps.enforcement) return {};
      const ownerMay = await deps.enforcement.ownerMayLift(p.projectId);
      const allowed = isAdmin || (readsAddresses(p) && ownerMay);
      // Who to turn to: an owner is not the answer where only FinOps may.
      return {
        lift: { allowed, ...(ownerMay ? {} : { finopsOnly: true as const }) },
      };
    };
    const costsOf = new Map<
      string,
      Awaited<ReturnType<typeof deps.store.dailyCosts>>
    >();
    const monthToDate = new Map<string, number>();
    for (const p of list) {
      const costs = await deps.store.dailyCosts(
        p.projectId,
        sparkFrom < from ? sparkFrom : from,
        to,
      );
      costsOf.set(p.projectId, costs);
      monthToDate.set(
        p.projectId,
        costs
          .filter(d => d.usageDate >= from && d.usageDate <= to)
          .reduce((s, d) => s + d.netCost, 0),
      );
    }
    const capViews = await deps.enforcement?.projects(
      [...policies.values()],
      list.map(p => ({
        projectId: p.projectId,
        environment:
          p.environment ?? policies.get(p.projectId)?.environment ?? null,
        spend: monthToDate.get(p.projectId)!,
      })),
    );
    const summaries: ProjectSummary[] = [];
    for (const p of [...list].sort((a, b) =>
      a.projectId.localeCompare(b.projectId),
    )) {
      const policy = policies.get(p.projectId);
      const costs = costsOf.get(p.projectId)!;
      const mtd = monthToDate.get(p.projectId)!;
      const byDate = new Map<string, number>();
      for (const d of costs) {
        byDate.set(d.usageDate, (byDate.get(d.usageDate) ?? 0) + d.netCost);
      }
      const dailySpend = Array.from({ length: 30 }, (_, i) => {
        const date = addDays(sparkFrom, i);
        return { date, netCost: byDate.get(date) ?? 0 };
      });
      const projectAlerts = open.filter(a => a.projectId === p.projectId);
      let alertLevel: ProjectSummary['alertLevel'] = null;
      for (const a of projectAlerts) {
        const sev = a.severity as keyof typeof SEVERITY_RANK;
        if (!alertLevel || SEVERITY_RANK[sev] > SEVERITY_RANK[alertLevel]) {
          alertLevel = sev;
        }
      }
      const environmentName = p.environment ?? policy?.environment ?? null;
      const envDefault = environmentName
        ? deps.environments[environmentName]?.defaultThreshold
        : undefined;
      const sync = syncs.get(p.projectId);
      const req = pending.get(p.projectId);
      let pacing: ProjectSummary['pacing'] = null;
      if (policy) {
        const r = evaluatePacing({
          now,
          monthToDateNetCost: mtd,
          monthlyThreshold: policy.monthlyThreshold,
          config: {
            ...deps.pacing,
            ...(policy.pacingConfig ?? {}),
            enabled: deps.pacing.enabled && policy.pacingEnabled,
          },
        });
        if (r.ok) {
          pacing = {
            indicator: r.indicator,
            alert: r.alert,
            spendRatio: r.spendRatio,
            elapsedRatio: r.elapsedRatio,
          };
        }
      }
      summaries.push({
        projectId: p.projectId,
        displayName: p.displayName,
        environment: environmentName,
        accessLevel: p.accessLevel,
        policy: policy
          ? {
              monthlyThreshold: policy.monthlyThreshold,
              currency: policy.currency,
              capMode: policy.capMode,
              pacingEnabled: policy.pacingEnabled,
              isCapped: policy.isCapped ?? false,
            }
          : null,
        monthToDateNetCost: mtd,
        pacing,
        openAlerts: projectAlerts.length,
        alertLevel,
        effectiveThreshold: policy?.monthlyThreshold ?? envDefault ?? null,
        thresholdIsDefault: !policy && envDefault !== undefined,
        hardCapMarginPct: policy?.hardCapMarginPct ?? null,
        dailySpend,
        topServices: top[p.projectId] ?? [],
        ...capViews?.get(p.projectId),
        ...(await liftOffer(p, capViews?.get(p.projectId))),
        ...(policy?.googleAmount && !policy.amountToWrite
          ? {
              budgetDifference: {
                google: policy.googleAmount,
                backstage: policy.monthlyThreshold,
                currency: policy.currency,
              },
            }
          : {}),
        ...(deps.contacts && readsAddresses(p)
          ? {
              ...recipientsOf(
                inThisMode(contacts.get(p.projectId), deps.contacts.gitops),
              ),
              ...keptFromApi(contacts.get(p.projectId), deps.contacts.gitops),
            }
          : {}),
        // FinOps sees that the default e-mails are off without being offered the contacts (question 8).
        ...(deps.contacts && isAdmin && !readsAddresses(p)
          ? defaultsOf(contacts.get(p.projectId))
          : {}),
        budgetSync: sync
          ? {
              status: sync.status,
              lastError: sync.lastError,
              changeRequestUrl: sync.changeRequest?.url ?? null,
            }
          : null,
        pendingRequest: req
          ? {
              id: req.id,
              requestedThreshold: req.requestedThreshold,
              requestedCapMode: req.requestedCapMode,
              requesterEmail: req.requesterEmail,
              createdAt: req.createdAt.toISOString(),
            }
          : null,
      });
    }
    return { periodKey: progress.periodKey, summaries };
  }

  async function guarded(
    req: express.Request,
    res: express.Response,
    fn: () => Promise<void>,
  ) {
    try {
      if (!(await deps.access.isAllowed(req, gcpSpendProjectReadPermission))) {
        sendError(res, 403, 'FORBIDDEN', 'gcp.spend.project.read is required');
        return;
      }
      await fn();
    } catch (e) {
      // gcp-core errors (e.g. UNAUTHENTICATED: no catalog e-mail) carry their status and a safe envelope.
      if (e instanceof GcpCoreError) {
        res.status(e.status).json(toErrorBody(e));
        return;
      }
      if (e instanceof ResolverUnavailable) {
        sendError(
          res,
          503,
          'UPSTREAM_UNAVAILABLE',
          'the project access resolver is unavailable; retry later',
        );
        return;
      }
      throw e;
    }
  }

  router.get('/v1/projects', (req, res) =>
    guarded(req, res, async () => {
      const { isAdmin, projects } = await scope(req);
      const { periodKey, summaries } = await summarize(
        projects,
        await addressReader(req, isAdmin),
        isAdmin,
      );
      // FinOps sees every project: only they are told what the whole installation would do once live.
      const jobs = isAdmin ? await deps.enforcement?.liveJobs() : undefined;
      res.json({
        periodKey,
        projects: summaries,
        ...(jobs ? { live: { ...liveCounts(summaries), ...jobs } } : {}),
      });
    }),
  );

  router.get('/v1/settings', (req, res) =>
    guarded(req, res, async () => {
      // The permission PUT /policy decides on (above the ceiling, hard_admin_only): the UI offers what the backend applies.
      const canManage = await deps.access.isAllowed(
        req,
        gcpSpendAdminManagePermission,
      );
      const unmatched = canManage ? await deps.unmatchedBudgetEntries() : [];
      // The entries carry the billing account id: FinOps only.
      const toAdopt = canManage ? await deps.budgetsToAdopt() : [];
      res.json({
        ...(deps.budgetProblems.length
          ? { budgetProblems: deps.budgetProblems }
          : {}),
        ...(unmatched.length ? { budgetUnmatched: unmatched } : {}),
        ...(toAdopt.length ? { budgetsToAdopt: toAdopt } : {}),
        alertContacts: {
          enabled: !!deps.contacts,
          allowedDomains: deps.contacts?.allowedDomains ?? [],
          max: MAX_ALERT_CHANNELS,
        },
        ...deps.settings,
        ...(deps.enforcement
          ? {
              hardCapEnforcement: await deps.enforcement.installation(),
              ...(deps.enforcement.problems().length
                ? { enforcementProblems: deps.enforcement.problems() }
                : {}),
            }
          : {}),
        currency: deps.currency ?? null,
        canManage,
        environments: deps.environments,
      });
    }),
  );

  router.get('/v1/requests', (req, res) =>
    guarded(req, res, async () => {
      const who = await deps.access.identify(req);
      const mine = await deps.store.listThresholdRequests({
        requesterEmail: who.email,
      });
      res.json({
        requests: mine
          .sort((a, b) => b.id - a.id)
          .map(r => ({
            id: r.id,
            projectId: r.projectId,
            requestedThreshold: r.requestedThreshold,
            requestedCapMode: r.requestedCapMode,
            requestedMarginPct: r.requestedMarginPct,
            justification: r.justification,
            status: r.status,
            decisionReason: r.decisionReason,
            ownDecision: r.decidedBy === who.email,
            createdAt: r.createdAt.toISOString(),
            decidedAt: r.decidedAt?.toISOString() ?? null,
          })),
      });
    }),
  );

  router.get('/v1/projects/:projectId', (req, res) =>
    guarded(req, res, async () => {
      const { isAdmin, projects } = await scope(req);
      const project = projects.find(p => p.projectId === req.params.projectId);
      if (!project) {
        sendError(res, 404, 'NOT_FOUND', 'project not found');
        return;
      }
      const { periodKey, summaries } = await summarize(
        [project],
        await addressReader(req, isAdmin),
        isAdmin,
      );
      res.json({ periodKey, project: summaries[0] });
    }),
  );

  // The one explicit action that writes Backstage's amounts back over Google spend caps changed by hand.
  router.post('/v1/projects/:projectId/restore-cap-amount', (req, res) =>
    guarded(req, res, async () => {
      const canManage = await deps.access.isAllowed(
        req,
        gcpSpendAdminManagePermission,
      );
      if (
        !canManage &&
        !(await deps.access.isAllowed(req, gcpSpendProjectConfigurePermission))
      ) {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'gcp.spend.project.configure is required',
        );
        return;
      }
      const { who, isAdmin, projects } = await scope(req);
      const projectId = req.params.projectId;
      const project = projects.find(p => p.projectId === projectId);
      if (!project || !deps.enforcement) {
        sendError(res, 404, 'NOT_FOUND', 'project not found');
        return;
      }
      if (
        !isAdmin &&
        (project.accessLevel === 'read' ||
          !(await deps.enforcement.ownerMayLift(projectId)))
      ) {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'configure access to this project is required, or gcp.spend.admin.manage in this environment',
        );
        return;
      }
      if (!(await deps.enforcement.restoreAmount(projectId, who.email))) {
        sendError(
          res,
          409,
          'CAP_NOT_RESTORED',
          'the spend caps could not all be restored: see the project and try again',
        );
        return;
      }
      res.json({ projectId });
    }),
  );

  // What a workload stop would do to this project now: read only, asked by the drawer before a hard cap is saved.
  router.get('/v1/projects/:projectId/cap-preview', (req, res) =>
    guarded(req, res, async () => {
      const { projects } = await scope(req);
      const projectId = req.params.projectId;
      if (!projects.some(p => p.projectId === projectId) || !deps.enforcement) {
        sendError(res, 404, 'NOT_FOUND', 'project not found');
        return;
      }
      res.json({ preview: await deps.enforcement.preview(projectId) });
    }),
  );

  router.post('/v1/projects/:projectId/lift-cap', (req, res) =>
    guarded(req, res, async () => {
      const canManage = await deps.access.isAllowed(
        req,
        gcpSpendAdminManagePermission,
      );
      if (
        !canManage &&
        !(await deps.access.isAllowed(req, gcpSpendProjectConfigurePermission))
      ) {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'gcp.spend.project.configure is required',
        );
        return;
      }
      const projectId = req.params.projectId;
      // FinOps lifts whatever else is down: no access resolver, inventory, directory or catalog is asked.
      let isAdmin = canManage;
      let who: { email: string };
      if (canManage) {
        who = await (deps.access.actor ?? deps.access.identify)(req);
      } else {
        const scoped = await scope(req);
        who = scoped.who;
        isAdmin = scoped.isAdmin;
        const project = scoped.projects.find(p => p.projectId === projectId);
        if (!project) {
          sendError(res, 404, 'NOT_FOUND', 'project not found');
          return;
        }
        if (!isAdmin && project.accessLevel === 'read') {
          sendError(
            res,
            403,
            'FORBIDDEN',
            'configure access to this project is required',
          );
          return;
        }
      }
      if (!deps.enforcement) {
        sendError(res, 404, 'NOT_FOUND', 'project not found');
        return;
      }
      if (!isAdmin && !(await deps.enforcement.ownerMayLift(projectId))) {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'gcp.spend.admin.manage is required to lift a cap in this environment',
        );
        return;
      }
      const body = liftBodySchema.safeParse(req.body ?? {});
      if (!body.success) {
        sendError(res, 400, 'INVALID_REQUEST', 'invalid lift body');
        return;
      }
      if (body.data.release && !isAdmin) {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'gcp.spend.admin.manage is required to release a cap',
        );
        return;
      }
      if (body.data.reason) {
        const { reason } = body.data;
        await deps.writes(tx =>
          tx.audit.append({
            actor: who.email,
            action: 'cap.lift.reason',
            target: projectId,
            reason,
            dryRun: false,
          }),
        );
      }
      const outcome = await deps.enforcement.lift({
        projectId,
        actor: who.email,
        release: body.data.release,
      });
      if (!outcome.ok && outcome.reason === 'pending') {
        // Accepted: under way at Google, followed by the plugin until it ends.
        res
          .status(202)
          .json({ projectId, cap: { status: 'lift_unconfirmed' } });
        return;
      }
      if (!outcome.ok) {
        const [status, code, message] =
          LIFT_REFUSALS[outcome.reason as keyof typeof LIFT_REFUSALS];
        sendError(res, status, code, message);
        return;
      }
      res.json({ projectId, cap: { status: outcome.cap.status } });
    }),
  );

  // The one explicit way to write the saved amount over the one Google holds (question 10): the next sync does it.
  router.post('/v1/projects/:projectId/budget/restore-amount', (req, res) =>
    guarded(req, res, async () => {
      if (
        !(await deps.access.isAllowed(req, gcpSpendProjectConfigurePermission))
      ) {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'gcp.spend.project.configure is required',
        );
        return;
      }
      const { who, isAdmin, projects } = await scope(req);
      const projectId = req.params.projectId;
      const project = projects.find(p => p.projectId === projectId);
      if (!project) {
        sendError(res, 404, 'NOT_FOUND', 'project not found');
        return;
      }
      if (!isAdmin && project.accessLevel === 'read') {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'configure access to this project is required',
        );
        return;
      }
      const policy = await deps.store.getPolicy(projectId);
      if (!policy?.googleAmount) {
        sendError(
          res,
          409,
          'NOTHING_TO_RESTORE',
          'no amount changed outside Backstage is known for this project',
        );
        return;
      }
      const now = deps.now();
      await deps.writes(async tx => {
        await tx.store.amountState(projectId, { written: null });
        await tx.outbox.queueBudgetSync(projectId, now);
        await tx.audit.append({
          actor: who.email,
          action: 'budget.amount_restore',
          target: projectId,
          dryRun: false,
          details: {
            google: policy.googleAmount,
            backstage: policy.monthlyThreshold,
          },
        });
      });
      res.status(202).json({ budgetSync: 'PENDING' });
    }),
  );

  router.put('/v1/projects/:projectId/policy', (req, res) =>
    guarded(req, res, async () => {
      if (
        !(await deps.access.isAllowed(req, gcpSpendProjectConfigurePermission))
      ) {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'gcp.spend.project.configure is required',
        );
        return;
      }
      const { who, isAdmin, projects } = await scope(req);
      const projectId = req.params.projectId;
      const project = projects.find(p => p.projectId === projectId);
      if (!project) {
        sendError(res, 404, 'NOT_FOUND', 'project not found');
        return;
      }
      if (!isAdmin && project.accessLevel === 'read') {
        sendError(
          res,
          403,
          'FORBIDDEN',
          'configure access to this project is required',
        );
        return;
      }
      const body = policyBodySchema.safeParse(req.body);
      if (!body.success) {
        sendError(res, 400, 'INVALID_REQUEST', 'invalid policy body');
        return;
      }
      // Recipients are checked before anything is written; `recipientChange` is set only when they differ.
      let recipientChange:
        | {
            next: Recipients;
            audit: Record<string, unknown>;
            /** The default recipients are switched off or on: its own audit row. */
            defaults?: 'disable' | 'enable';
          }
        | undefined;
      const { alertContacts, alertChannels, disableDefaultRecipients } =
        body.data;
      let field: RecipientField | undefined;
      if (alertContacts !== undefined) field = 'alertContacts';
      else if (alertChannels !== undefined) field = 'alertChannels';
      else if (disableDefaultRecipients !== undefined) {
        field = 'disableDefaultRecipients';
      }
      if (field) {
        // Existing channels and default recipients are not offered in `gitops`.
        let other: RecipientField | undefined;
        if (deps.contacts?.gitops && alertChannels !== undefined) {
          other = 'alertChannels';
        } else if (
          deps.contacts?.gitops &&
          disableDefaultRecipients !== undefined
        ) {
          other = 'disableDefaultRecipients';
        }
        if (!deps.contacts || other) {
          refuseRecipients(res, {
            ok: false,
            field: other ?? field,
            reason: 'not_offered',
          });
          return;
        }
        const stored = inThisMode(
          await deps.contacts.store.get(projectId),
          deps.contacts.gitops,
        );
        let check: Awaited<ReturnType<typeof checkRecipients>>;
        try {
          check = await checkRecipients(deps.contacts, stored, body.data);
        } catch (e) {
          if (!(e instanceof GcpCoreError)) throw e;
          // The provider's message may name a channel or an address: not passed on.
          deps.logger.warn(`notification channels not read: ${e.code}`);
          sendError(
            res,
            503,
            'UPSTREAM_UNAVAILABLE',
            'the notification channels cannot be read; retry later',
          );
          return;
        }
        if (!check.ok) {
          if (check.cause) {
            deps.logger.info(
              `${projectId}: notification channel refused: ${check.cause}`,
            );
          }
          refuseRecipients(res, check);
          return;
        }
        if (check.changed) {
          const { next } = check;
          const was = stored?.disableDefaults ?? false;
          recipientChange = {
            next,
            ...(next.disableDefaults === was
              ? {}
              : { defaults: next.disableDefaults ? 'disable' : 'enable' }),
            // Counts and the switch: never an address.
            audit: {
              alertContacts: {
                before: stored?.emails.length ?? 0,
                after: next.emails.length,
              },
              alertChannels: {
                before: stored?.channelRefs.length ?? 0,
                after: next.channelRefs.length,
              },
              disableDefaultRecipients: {
                before: stored?.disableDefaults ?? false,
                after: next.disableDefaults,
              },
            },
          };
        }
      }
      const auditDefaults = async (tx: TransactionalWriteScope) => {
        if (!recipientChange?.defaults) return;
        await tx.audit.append({
          actor: who.email,
          action: `alerts.default_recipients.${recipientChange.defaults}`,
          target: projectId,
          dryRun: false,
        });
      };
      const current = await deps.store.getPolicy(projectId);
      const environment = project.environment ?? current?.environment ?? '';
      const decision = evaluatePolicyChange({
        environments: deps.environments,
        request: { ...body.data, environment },
        isAdmin,
      });
      if (decision.outcome === 'reject') {
        res.status(422).json({
          error: {
            code: 'POLICY_REJECTED',
            message: `the policy change is refused: ${decision.error}`,
            details: { reason: decision.error },
          },
        });
        return;
      }
      const now = deps.now();
      if (decision.outcome === 'exception') {
        const justification = body.data.justification!.trim();
        const created = await deps.writes(async tx => {
          const r = await tx.store.createThresholdRequest({
            projectId,
            requesterEmail: who.email,
            requestedThreshold: body.data.monthlyThreshold,
            requestedCapMode: body.data.capMode,
            requestedMarginPct: decision.hardCapMarginPct,
            justification,
            createdAt: now,
          });
          if (r.conflict) return r; // nothing changed, nothing to audit
          // The contacts are not under the self-service ceiling: they apply now, to the budget as it is.
          if (recipientChange) {
            await tx.contacts.setEmails(
              projectId,
              recipientChange.next.emails,
              who.email,
              now,
              deps.contacts?.gitops ? { inGit: true } : recipientChange.next,
            );
            if (current) await tx.outbox.queueBudgetSync(projectId, now);
            await auditDefaults(tx);
          }
          await tx.audit.append({
            actor: who.email,
            action: 'threshold_request.create',
            target: projectId,
            reason: justification,
            dryRun: false,
            details: {
              requestId: r.id,
              updatedPending: r.updated,
              requestedThreshold: body.data.monthlyThreshold,
              ceiling: decision.ceiling,
              ...recipientChange?.audit,
            },
          });
          return r;
        });
        if (created.conflict) {
          // One pending request per project, and another requester's is never overwritten (FinOps decides it).
          res.status(409).json({
            error: {
              code: 'REQUEST_PENDING',
              message:
                'another exception request is pending for this project; FinOps decides it first',
              details: { requestId: created.id },
            },
          });
          return;
        }
        res.status(202).json({
          outcome: 'exception_requested',
          requestId: created.id,
          ceiling: decision.ceiling,
        });
        return;
      }
      const next: ProjectPolicy = {
        projectId,
        environment: environment || null,
        monthlyThreshold: body.data.monthlyThreshold,
        currency: current?.currency ?? deps.currency ?? null,
        capMode: body.data.capMode,
        hardCapMarginPct: decision.hardCapMarginPct,
        enforcementProvider: current?.enforcementProvider ?? null,
        pacingEnabled:
          body.data.pacingEnabled ?? current?.pacingEnabled ?? true,
        pacingConfig: current?.pacingConfig ?? null,
        budgetResourceName: current?.budgetResourceName ?? null,
        isCapped: current?.isCapped ?? false,
        cappedAt: current?.cappedAt ?? null,
        updatedBy: who.email,
        savedByAdmin: isAdmin,
        updatedAt: now,
      };
      let waitsForMerge = false;
      await deps.writes(async tx => {
        waitsForMerge = await savePolicy(tx, next, {
          capAppliesOn: deps.settings.capAppliesOn,
          actor: who.email,
          now,
        });
        if (recipientChange) {
          await tx.contacts.setEmails(
            projectId,
            recipientChange.next.emails,
            who.email,
            now,
            deps.contacts?.gitops ? { inGit: true } : recipientChange.next,
          );
          await auditDefaults(tx);
        }
        await tx.outbox.queueBudgetSync(projectId, now);
        await tx.audit.append({
          actor: who.email,
          action: 'policy.update',
          target: projectId,
          dryRun: false,
          details: {
            before: current
              ? {
                  monthlyThreshold: current.monthlyThreshold,
                  capMode: current.capMode,
                  hardCapMarginPct: current.hardCapMarginPct,
                  pacingEnabled: current.pacingEnabled,
                }
              : null,
            after: {
              monthlyThreshold: next.monthlyThreshold,
              capMode: next.capMode,
              hardCapMarginPct: next.hardCapMarginPct,
              pacingEnabled: next.pacingEnabled,
            },
            ...(waitsForMerge ? { capWaitsForMerge: true } : {}),
            ...recipientChange?.audit,
          },
        });
      });
      res.json({
        outcome: 'applied',
        policy: next,
        budgetSync: 'PENDING',
        ...(waitsForMerge ? { waitsForMerge } : {}),
      });
    }),
  );

  return router;
}
