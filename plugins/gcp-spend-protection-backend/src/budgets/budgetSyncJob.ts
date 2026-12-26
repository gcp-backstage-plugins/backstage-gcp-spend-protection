/**
 * `budget-sync` job (issues #15, #16): mirrors each saved threshold into one Cloud Billing budget (`mutationMode: api`)
 * or proposes the project's budget file through gcp-core GitOps (`mutationMode: gitops`). It works from the
 * `spend_budget_sync` queue: a save queues the project, the job handles what is due, and a result for an older save is
 * never recorded over a newer one. Shadow mode (the plugin's or gcp-core's) writes nothing and audits `shadow_skip`.
 *
 * GitOps: gcp-core can open a change request but not update one. While the project's change request is open, a newer
 * amount waits (state PENDING, the open request named) and is proposed once that request is merged or closed
 * (docs/adr/0006-gitops-open-change-request.md). A change request of the latest save closed without merge ends in
 * REFUSED (terminal, reported as a failure once; a new save proposes again). Each attempt opens its own branch, so an
 * attempt whose change request could not be recorded is never stuck on "branch exists": the run reports it failed and
 * the next attempt, after the retry delay (each attempt is claimed before it writes), opens a new request (the
 * unrecorded one stays open and is named in the log).
 */
import { LoggerService } from '@backstage/backend-plugin-api';
import {
  GcpCoreError,
  GitOpsChangeResult,
  isGcpCoreError,
  redactText,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  AuditLog,
  GcpGitOpsProvider,
  isAuditAfterWriteError,
  NotificationProvider,
  replaceFileMutation,
  stableJson,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  billingAccountIdOf,
  budgetFieldsToWrite,
  budgetPath,
  budgetReadingProblems,
  BudgetTarget,
  buildBudget,
  buildBudgetFile,
  BudgetFileCap,
  checkAlertContacts,
  CloudBillingBudget,
  MAX_ALERT_CHANNELS,
  mergeBudgetChannels,
  notificationChannelId,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { ChannelStore } from '../store/ChannelStore';
import type { ContactsStore } from '../store/ContactsStore';
import type {
  BudgetSyncOutcome,
  BudgetSyncState,
  OutboxStore,
} from '../store/OutboxStore';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import { errorSummary } from '../util/errorSummary';
import { capSettingOf } from '../store/CapGateStore';
import { capWords } from './budgetFileCap';
import type { CapMerge } from './capMerge';
import type { InventoryProject } from '../enforcement/nativeSpendCap';
import { shadowWriteKeepingWrites } from '../util/shadowWriteKeepingWrites';
import {
  alsoAlerting,
  budgetId,
  BudgetChoice,
  BudgetRefusal,
  decideBudget,
  describeWrite,
  refusalText,
  refuse,
  SPEND_CAP,
  topicDiffers,
} from './budgetPlan';
import type { BudgetsClient } from './budgetsClient';
import {
  ChannelWriteContext,
  CHANNEL_USER_LABELS,
  channelStateOf,
  ensureContactChannels,
  installationOf,
  isWorkingState,
  readReferencedChannels,
  removeUnusedChannels,
  viewRecipientChannels,
} from './contactChannels';
import type { NotificationChannelsClient } from './notificationChannelsClient';

export const BUDGET_SYNC_JOB = 'budget-sync';
/** In shadow mode, how often the list of what a live write would change is made again. */
const SHADOW_REFRESH_MS = 24 * 3_600_000;
/** First segment of the branches this plugin opens in `mutationMode: gitops`. */
const BRANCH_PREFIX = 'gcp-spend/';
const amountOf = (policy: ProjectPolicy) => ({
  amount: policy.monthlyThreshold,
  currency: policy.currency,
});

/** Errors of a create after which no budget exists. */
const REFUSED_OUTRIGHT = [
  'INVALID_REQUEST',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
];
/** Projects handled per run; the rest wait for the next run. */
export const BUDGET_SYNC_BATCH = 50;
const ACTOR = `system:${BUDGET_SYNC_JOB}`;

export interface BudgetSyncDeps {
  store: Pick<
    SpendStore,
    | 'getPolicy'
    | 'listPolicies'
    | 'amountState'
    | 'forgetBudgetCreation'
    | 'getState'
    | 'setState'
    | 'setBudgetResource'
    | 'budgetCreation'
    | 'saveBudgetCreation'
    | 'startJobRun'
    | 'finishJobRun'
  >;
  outbox: Pick<
    OutboxStore,
    | 'dueBudgetSyncs'
    | 'claimBudgetSync'
    | 'finishBudgetSync'
    | 'queueBudgetSync'
    | 'budgetSyncStates'
  >;
  budgets: BudgetsClient;
  /** Alert contacts (#95), `mutationMode: api` only. */
  contacts: ContactsStore;
  channels: NotificationChannelsClient;
  /** The channels this installation created: only those are deleted. */
  channelRecords: ChannelStore;
  /** `backend.baseUrl`: with the database's secret, it identifies this installation. */
  installationUrl: string;
  /** What the budget file of `mutationMode: gitops` says of a hard cap (#96). */
  fileCap?: (
    policy: ProjectPolicy,
    project: InventoryProject | undefined,
  ) => BudgetFileCap | undefined;
  gitops: GcpGitOpsProvider;
  audit: AuditLog;
  config: SpendProtectionConfig;
  /** `gcpCore.settings.shadowMode`. */
  coreShadowMode: boolean;
  /** `gcpCore.clients.mode: simulated`: what is read comes from the simulator, and the shadow list says so. */
  simulatedClients: boolean;
  /** Project number and billing account from gcp-core, when it knows them; throws when it cannot be asked. */
  lookupProject(projectId: string): Promise<
    | (Partial<InventoryProject> & {
        projectNumber?: string;
        billingAccountId?: string;
      })
    | undefined
  >;
  logger: LoggerService;
  now: () => Date;
  /** Present when a hard cap waits for the merge of the budget file (#96). */
  capMerge?: CapMerge;
  /** FinOps is mailed when an amount was changed outside Backstage. */
  notifications?: NotificationProvider;
}

type RunDeps = BudgetSyncDeps & {
  auditFailures: { n: number };
  /** Why each project whose sync waits for a choice waits, gathered for one mail. */
  waits: Map<string, string>;
};

export type BudgetSyncSummary =
  | {
      status: 'succeeded' | 'failed';
      synced: number;
      shadow: number;
      waiting: number;
      failed: number;
      failedProjects: string[];
      /** Writes that succeeded but whose audit row could not be written (logged; never retried as a write). */
      auditFailures: number;
      /** Notification channels of the plugin deleted because nothing used them any more. */
      channelsRemoved: number;
      /** Channels kept because this installation cannot prove it created them (their names are logged). */
      channelsKept: number;
    }
  | { status: 'failed'; error: string };

export async function runBudgetSync(
  deps: BudgetSyncDeps,
): Promise<BudgetSyncSummary> {
  const runId = await deps.store.startJobRun(BUDGET_SYNC_JOB, deps.now());
  try {
    const shadow = deps.config.mode !== 'active' || deps.coreShadowMode;
    const run: RunDeps = {
      ...deps,
      auditFailures: { n: 0 },
      waits: new Map(),
    };
    await checkRecipients(run, shadow);
    await checkAmounts(run, shadow);
    const due = await deps.outbox.dueBudgetSyncs(
      deps.now(),
      BUDGET_SYNC_BATCH,
      {
        includeShadow: !shadow,
        refreshShadowBefore:
          shadow && deps.config.mutationMode === 'api'
            ? new Date(deps.now().getTime() - SHADOW_REFRESH_MS)
            : undefined,
      },
    );
    const counts = { synced: 0, shadow: 0, waiting: 0, failed: 0 };
    const failedProjects: string[] = [];
    for (const row of due) {
      // Claimed before any write: if the result below cannot be recorded, the row still backs off.
      let claimed: boolean;
      try {
        claimed = await deps.outbox.claimBudgetSync(row, deps.now());
      } catch (e) {
        counts.failed++;
        failedProjects.push(row.projectId);
        deps.logger.warn(
          `${BUDGET_SYNC_JOB}: ${row.projectId} not attempted: ${errorSummary(
            e,
          )}`,
        );
        continue;
      }
      if (!claimed) continue; // saved again meanwhile: the newer save is handled next run
      let outcome: BudgetSyncOutcome;
      try {
        outcome = await syncOne(run, row, shadow);
        if (outcome.status === 'SYNCED' || outcome.status === 'SHADOW') {
          await forgetWait(run, row.projectId);
        }
      } catch (e) {
        if (e instanceof BudgetChoice) {
          run.waits.set(row.projectId, e.message);
        }
        outcome = {
          status: 'FAILED',
          error:
            e instanceof BudgetRefusal
              ? refusalText(e.message, e.code)
              : errorSummary(e),
        };
      }
      let recorded: boolean;
      try {
        recorded = await deps.outbox.finishBudgetSync(row, outcome, deps.now());
      } catch (e) {
        // The outcome is lost (the row stays as it was and is retried); the other projects of the run go on.
        const opened =
          outcome.status === 'AWAITING_MERGE'
            ? ` (change request ${outcome.changeRequest.url} stays open, unrecorded)`
            : '';
        outcome = {
          status: 'FAILED',
          error: `result not recorded: ${errorSummary(e)}${opened}`,
        };
        recorded = true;
      }
      if (!recorded) continue; // saved again meanwhile: the newer save is handled next run
      if (outcome.status === 'SYNCED') counts.synced++;
      else if (outcome.status === 'SHADOW') counts.shadow++;
      else if (outcome.status === 'FAILED' || outcome.status === 'REFUSED') {
        counts.failed++;
        failedProjects.push(row.projectId);
        deps.logger.warn(
          `${BUDGET_SYNC_JOB}: ${row.projectId} failed: ${outcome.error}`,
        );
      } else counts.waiting++;
    }
    if (run.capMerge && !shadow) {
      // A project with a request open is settled by that request.
      const settled = (await deps.store.listPolicies()).map(p => p.projectId);
      const open = new Set(
        (await deps.outbox.budgetSyncStates(settled))
          .filter(s => s.status !== 'SYNCED')
          .map(s => s.projectId),
      );
      await run.capMerge.recheck(settled.filter(id => !open.has(id)));
    }
    await mailWaits(run);
    const { removed: channelsRemoved, kept: channelsKept } =
      await cleanUpChannels(run, shadow);
    const status: 'succeeded' | 'failed' =
      counts.failed > 0 ? 'failed' : 'succeeded';
    const summary = {
      status,
      ...counts,
      failedProjects,
      auditFailures: run.auditFailures.n,
      channelsRemoved,
      channelsKept,
    };
    await deps.store.finishJobRun(runId, status, deps.now(), summary);
    return summary;
  } catch (e) {
    const error = errorSummary(e);
    deps.logger.error(`${BUDGET_SYNC_JOB} failed: ${error}`);
    await deps.store.finishJobRun(runId, 'failed', deps.now(), { error });
    return { status: 'failed', error };
  }
}

/** The channel project when the contacts are on: `mutationMode: api`, a project and accepted domains configured. */
export function contactsProject(
  config: SpendProtectionConfig,
): string | undefined {
  const contacts = config.alerts.contacts;
  return config.mutationMode === 'api' && contacts?.allowedDomains.length
    ? contacts.channelProject
    : undefined;
}

const channelContext = async (
  deps: RunDeps,
  project: string,
  shadow: boolean,
): Promise<ChannelWriteContext> => ({
  channels: deps.channels,
  records: deps.channelRecords,
  installation: installationOf(
    await deps.channelRecords.installationSecret(),
    deps.installationUrl,
  ),
  now: deps.now,
  project,
  shadow,
  logger: deps.logger,
  audit: deps.audit,
  actor: ACTOR,
  onAuditFailure: () => {
    deps.auditFailures.n++;
  },
});

/** After the budgets are written: the plugin's channels that no project and no budget uses any more are deleted. */
async function cleanUpChannels(
  deps: RunDeps,
  shadow: boolean,
): Promise<{ removed: number; kept: number }> {
  const none = { removed: 0, kept: 0 };
  const project = contactsProject(deps.config);
  if (!project || shadow) return none;
  try {
    const contacts = await deps.contacts.list();
    if (contacts.length === 0) return none; // the plugin never had a contact to create a channel for
    const accounts = new Set<string>();
    const configured = billingAccountIdOf(deps.config.billingAccountId);
    if (configured) accounts.add(configured);
    for (const c of contacts) {
      const policy = await deps.store.getPolicy(c.projectId);
      const account = billingAccountIdOf(
        policy?.budgetResourceName ?? undefined,
      );
      if (account) accounts.add(account);
    }
    const domains = deps.config.alerts.contacts!.allowedDomains;
    const context = await channelContext(deps, project, shadow);
    return await removeUnusedChannels(context, {
      // An address of a domain no longer accepted wants no channel.
      contacts: contacts.map(c => ({
        ...c,
        emails: c.emails.filter(e => checkAlertContacts([e], domains).ok),
      })),
      budgets: deps.budgets,
      billingAccountIds: [...accounts],
    });
  } catch (e) {
    deps.logger.warn(
      `${BUDGET_SYNC_JOB}: unused notification channels not cleaned up, retried next run: ${errorSummary(
        e,
      )}`,
    );
    return none;
  }
}

/**
 * Nothing saves a project when its budget or a channel changes under the plugin (deleted, disabled, no longer verified,
 * unlinked by hand, rewritten by an instance of an older version): each run compares what the budget of each project
 * with alert recipients really has with what is wanted, and queues the project when they differ, or when Monitoring or
 * the budget cannot be read (not known is not healthy; the sync then says `FAILED` and brings the default recipients
 * back). A budget with no one left to alert is queued whatever its sync state, another difference unless a sync is
 * already waiting to be retried. Shadow mode only reports.
 */
async function checkRecipients(deps: RunDeps, shadow: boolean): Promise<void> {
  if (deps.config.mutationMode !== 'api') return;
  const unread = (what: string) => (e: unknown) => {
    deps.logger.warn(
      `${BUDGET_SYNC_JOB}: ${what} not read, alert recipients not verified: ${errorSummary(
        e,
      )}`,
    );
    return undefined;
  };
  const unchecked = (projectId: string, e: unknown) =>
    deps.logger.warn(
      `${BUDGET_SYNC_JOB}: ${projectId}: alert recipients not checked, retried next run: ${errorSummary(
        e,
      )}`,
    );
  try {
    const candidates = [];
    for (const contacts of await deps.contacts.list()) {
      const { emails, channelRefs, defaultsOffChannels } = contacts;
      if (!emails.length && !channelRefs.length && !defaultsOffChannels) {
        continue;
      }
      try {
        const policy = await deps.store.getPolicy(contacts.projectId);
        const budget = policy?.budgetResourceName ?? undefined;
        // Without a recorded budget there is nothing to compare: the save that asked is still queued.
        if (policy && (budget || defaultsOffChannels)) {
          candidates.push({ contacts, budget });
        }
      } catch (e) {
        unchecked(contacts.projectId, e);
      }
    }
    if (candidates.length === 0) return;
    const project = contactsProject(deps.config);
    const view = project
      ? await viewRecipientChannels(
          await channelContext(deps, project, shadow),
          deps.config.alerts.contacts!.allowedDomains,
        ).catch(unread('notification channels'))
      : undefined;
    const listings = new Map<
      string,
      Map<string, CloudBillingBudget> | undefined
    >();
    const budgetNamed = async (name: string) => {
      const account = billingAccountIdOf(name)!;
      if (!listings.has(account)) {
        const listed = await deps.budgets
          .listAll(account)
          .catch(unread('budgets'));
        listings.set(account, listed && new Map(listed.map(b => [b.name!, b])));
      }
      const listing = listings.get(account);
      return { read: !!listing, budget: listing?.get(name) };
    };
    const states = new Map(
      (
        await deps.outbox.budgetSyncStates(
          candidates.map(c => c.contacts.projectId),
        )
      ).map(s => [s.projectId, s.status]),
    );
    for (const { contacts, budget: name } of candidates) {
      const { projectId, emails, channelRefs, defaultsOffChannels } = contacts;
      try {
        // Switched off: only the default recipients are left to give back.
        let differs = !!defaultsOffChannels;
        let silent = differs;
        if (project) {
          const found = name && view ? await budgetNamed(name) : undefined;
          if (!view || !found?.read || !found.budget) {
            differs = true;
          } else {
            const rule = found.budget.notificationsRule;
            const linked = new Set(
              (rule?.monitoringNotificationChannels ?? []).map(
                notificationChannelId,
              ),
            );
            const wanted = view.wanted(emails, channelRefs);
            differs = wanted.absent || wanted.ids.some(id => !linked.has(id));
            const turnedOff =
              !!rule?.disableDefaultIamRecipients &&
              !rule.enableProjectLevelRecipients &&
              ![...linked].some(id => view.working.has(id));
            // Queued whatever its state only when the sync would turn them back on (`planChannels`); what is
            // someone else's to decide is said once, then retried with the usual delay.
            let restorable = turnedOff && !!defaultsOffChannels;
            if (turnedOff && !defaultsOffChannels) {
              const proof = await deps.store.budgetCreation(projectId);
              restorable =
                !!proof &&
                proof.name === name &&
                !proof.adopted &&
                [...linked].every(id => view.all.has(id));
            }
            differs ||= turnedOff;
            silent =
              restorable ||
              (!!defaultsOffChannels &&
                !defaultsOffChannels.some(n =>
                  view.working.has(notificationChannelId(n)),
                ));
          }
        }
        if (!differs && !silent) continue;
        if (shadow) {
          deps.logger.warn(
            `${BUDGET_SYNC_JOB}: ${projectId}: the budget could not be verified to carry the alert recipients wanted (shadow mode: nothing written)`,
          );
          continue;
        }
        const status = states.get(projectId);
        if (silent || (status !== 'PENDING' && status !== 'FAILED')) {
          await deps.outbox.queueBudgetSync(projectId, deps.now());
        }
      } catch (e) {
        unchecked(projectId, e);
      }
    }
  } catch (e) {
    deps.logger.warn(
      `${BUDGET_SYNC_JOB}: alert recipients of the budgets not checked, retried next run: ${errorSummary(
        e,
      )}`,
    );
  }
}

interface ChannelPlan {
  channels: string[];
  /** `disableDefaultIamRecipients` to write; undefined: what the budget has stays. */
  defaults?: boolean;
  /** Records the links as about to be written, before the budget write. */
  before(): Promise<void>;
  /** Records what the written budget carries. */
  after(): Promise<void>;
  error?: GcpCoreError;
}

/**
 * The channels to write on a budget: those read from it, plus the contacts' and the referred ones, minus those the
 * plugin had added for a recipient that is gone; and whether its default recipients are disabled, only while one of the
 * project's channels works. A problem leaves the channels as they are, brings the defaults back and is returned, so the
 * amount is still written.
 */
async function planChannels(
  deps: RunDeps,
  projectId: string,
  current: CloudBillingBudget | undefined,
  /** The budget was not created by the plugin. */
  adopted: boolean,
): Promise<ChannelPlan> {
  const rule = current?.notificationsRule;
  const asRead = rule?.monitoringNotificationChannels ?? [];
  const unchanged: ChannelPlan = {
    channels: asRead,
    before: async () => {},
    after: async () => {},
  };
  const contacts = await deps.contacts.get(projectId);
  if (!contacts) return unchanged; // never set: the budget's channels are not the plugin's business
  /** Channels kept as read, and the defaults back if the plugin had disabled them. */
  const released = (error?: GcpCoreError): ChannelPlan => ({
    ...unchanged,
    ...(contacts.defaultsOffChannels
      ? {
          defaults: false,
          after: () =>
            deps.contacts.recordSync(projectId, { defaultsOffChannels: null }),
        }
      : {}),
    error,
  });
  const project = contactsProject(deps.config);
  if (!project) return released();
  try {
    const domains = deps.config.alerts.contacts!.allowedDomains;
    // Checked again here: a domain removed from the configuration stops receiving at the next sync.
    const accepted = contacts.emails.filter(
      e => checkAlertContacts([e], domains).ok,
    );
    const context = await channelContext(deps, project, false);
    const referred = await readReferencedChannels(
      context,
      contacts.channelRefs,
      domains,
    );
    const ensured = await ensureContactChannels(context, accepted);
    const desired = [...ensured.names, ...referred.names];
    const merge = mergeBudgetChannels({
      current: asRead,
      linked: contacts.linkedChannels,
      desired,
    });
    const asked = new Set(desired.map(notificationChannelId));
    const foreign = {
      foreignChannels: merge.foreign,
      foreignChannelIds: merge.channels
        .map(notificationChannelId)
        .filter(id => !asked.has(id)),
    };
    if (desired.length > 0 && merge.channels.length > MAX_ALERT_CHANNELS) {
      await deps.contacts.recordSync(projectId, foreign);
      return released(
        new GcpCoreError(
          'CONFLICT',
          `the budget would carry ${merge.channels.length} notification channels (${merge.foreign} not added by the plugin), it takes at most ${MAX_ALERT_CHANNELS}`,
        ),
      );
    }
    const working = [...ensured.working, ...referred.working];
    const off = contacts.disableDefaults && working.length > 0;
    // Turned off by someone else (not recorded as the plugin's doing).
    const theirs =
      !!rule?.disableDefaultIamRecipients && !contacts.defaultsOffChannels;
    const offByOthers = !off && theirs && !rule!.enableProjectLevelRecipients;
    const heard = new Set(working.map(notificationChannelId));
    const seen = new Set(desired.map(notificationChannelId));
    if (offByOthers && merge.foreign > 0) {
      for (const c of await deps.channels.listEmail(project)) {
        seen.add(notificationChannelId(c.name!));
        if (isWorkingState(channelStateOf(c))) {
          heard.add(notificationChannelId(c.name!));
        }
      }
    }
    const noneHeard =
      offByOthers &&
      !merge.channels.some(n => heard.has(notificationChannelId(n)));
    // Theirs to decide: on an adopted budget always; on the plugin's own when a channel it cannot see may work.
    const leftToThem =
      noneHeard &&
      (adopted ||
        merge.channels.some(n => !seen.has(notificationChannelId(n))));
    // Given back when the plugin had disabled them, or when surely no one is left to alert.
    const giveBack =
      !off && (!!contacts.defaultsOffChannels || (noneHeard && !leftToThem));
    // What someone else turned off on an adopted budget never becomes the plugin's to turn back on.
    const claim = off && !(adopted && theirs);
    const problems = [
      ...(referred.unusable
        ? [
            `${referred.unusable} referred notification channel(s) not linked: not found, or not allowed`,
          ]
        : []),
      ...(leftToThem
        ? [
            'the default billing recipients were turned off outside the plugin, which leaves them off: turn them back on in the console, or add a contact or channel that works (none is known to; a channel of another project cannot be seen)',
          ]
        : []),
      ...(contacts.disableDefaults && !off && !theirs
        ? [
            'the default billing recipients are kept: no alert recipient of this budget works',
          ]
        : []),
    ];
    const defaults = off || (giveBack ? false : undefined);
    return {
      channels: merge.channels,
      defaults,
      before: () =>
        deps.contacts.recordSync(projectId, {
          linkedChannels: merge.linkedAhead,
          ...(claim ? { defaultsOffChannels: working } : {}),
        }),
      after: () =>
        deps.contacts.recordSync(projectId, {
          linkedChannels: merge.linkedAfter,
          channelStates: { ...ensured.states, ...referred.states },
          ...foreign,
          ...(claim ? {} : { defaultsOffChannels: null }),
        }),
      error: problems.length
        ? new GcpCoreError('CONFLICT', problems.join('; '))
        : undefined,
    };
  } catch (e) {
    if (!(e instanceof GcpCoreError)) throw e;
    return released(e);
  }
}

const sameChannels = (a: string[], b: string[]) => {
  const ids = new Set(b.map(notificationChannelId));
  return (
    a.length === b.length && a.every(c => ids.has(notificationChannelId(c)))
  );
};

const defaultsDiffer = (read: CloudBillingBudget, plan: ChannelPlan) =>
  plan.defaults !== undefined &&
  plan.defaults !== !!read.notificationsRule?.disableDefaultIamRecipients;

/** Whether the channels or the default recipients of the budget are not those planned. */
const recipientsDiffer = (read: CloudBillingBudget, plan: ChannelPlan) =>
  !sameChannels(
    read.notificationsRule?.monitoringNotificationChannels ?? [],
    plan.channels,
  ) || defaultsDiffer(read, plan);

async function syncOne(
  deps: RunDeps,
  row: BudgetSyncState,
  shadow: boolean,
): Promise<BudgetSyncOutcome> {
  const policy = await deps.store.getPolicy(row.projectId);
  if (!policy) return { status: 'SYNCED' }; // nothing to mirror
  const currency = policy.currency ?? deps.config.currency;
  if (!currency) {
    return {
      status: 'FAILED',
      error: 'CONFIG_INVALID: no currency (gcpSpendProtection.currency)',
    };
  }
  const problems = deps.config.budgets.problems;
  if (problems.length) {
    return {
      status: 'FAILED',
      error: refusalText(
        `gcpSpendProtection.budgets cannot be read, no budget is written until it is corrected: ${problems.join(
          '; ',
        )}`,
        'CONFIG_INVALID',
      ),
    };
  }
  let project: Awaited<ReturnType<BudgetSyncDeps['lookupProject']>>;
  let lookupFailed = false;
  try {
    project = await deps.lookupProject(row.projectId);
  } catch {
    lookupFailed = true;
  }
  const target: BudgetTarget = {
    projectId: row.projectId,
    projectNumber: project?.projectNumber,
    amount: policy.monthlyThreshold,
    currency,
    topic: deps.config.pubsub.topic,
  };
  return deps.config.mutationMode === 'gitops'
    ? syncGitOps(
        deps,
        row,
        policy,
        {
          ...target,
          hardCap: deps.fileCap?.(
            policy,
            project as InventoryProject | undefined,
          ),
        },
        shadow,
        lookupFailed,
      )
    : syncApi(deps, policy, target, project, shadow, lookupFailed);
}

async function syncApi(
  deps: RunDeps,
  policy: ProjectPolicy,
  target: BudgetTarget,
  project: { billingAccountId?: string } | undefined,
  shadow: boolean,
  lookupFailed: boolean,
): Promise<BudgetSyncOutcome> {
  const billingAccountId =
    deps.config.billingAccountId ?? project?.billingAccountId;
  if (!billingAccountId && lookupFailed) {
    return {
      status: 'FAILED',
      error:
        "UPSTREAM_UNAVAILABLE: gcp-core could not give the project's billing account; checked again at the next sync",
    };
  }
  if (!billingAccountId) {
    return {
      status: 'FAILED',
      error:
        'CONFIG_INVALID: no billing account (gcpSpendProtection.billingAccountId, or gcp-core project data)',
    };
  }
  const desired = buildBudget(target);
  const details: Record<string, unknown> = {
    amount: target.amount,
    currency: target.currency,
    budget: policy.budgetResourceName,
  };
  const owner = {
    billingAccountId,
    projectId: target.projectId,
    projectNumber: target.projectNumber,
  };
  const installation = installationOf(
    await deps.channelRecords.installationSecret(),
    deps.installationUrl,
  ).label;
  const channelProject = contactsProject(deps.config);
  const decide = () =>
    decideBudget(deps, {
      now: deps.now(),
      pluginChannels: channelProject
        ? async () =>
            new Set(
              (await deps.channels.listEmail(channelProject))
                .filter(
                  c =>
                    c.userLabels?.managed_by === CHANNEL_USER_LABELS.managed_by,
                )
                .map(c => notificationChannelId(c.name!)),
            )
        : undefined,
      policy,
      desired,
      currency: target.currency,
      owner,
      installation,
      lookupFailed,
      details,
    });
  // Shadow mode reads, and lists what the first live write would change (#117).
  let plan: string | undefined;
  let doubles: string[] = [];
  if (shadow) {
    const source = deps.simulatedClients
      ? 'SIMULATED Google clients (gcpCore.clients.mode: simulated): read from the simulator, not from your billing account. '
      : '';
    try {
      const decision = await decide();
      doubles = decision.doubles;
      plan = `${source}${await previewWrite(deps, target, desired, decision)}`;
    } catch (e) {
      if (!(e instanceof BudgetRefusal)) throw e;
      if (e instanceof BudgetChoice) {
        deps.waits.set(target.projectId, e.message);
      }
      const why = `${source}${e.message}`;
      await deps.audit.append({
        actor: ACTOR,
        action: 'budget.sync',
        target: target.projectId,
        dryRun: true,
        details: { ...details, outcome: 'refused', plan: why },
      });
      return { status: 'FAILED', error: refusalText(why, e.code) };
    }
    details.plan = plan;
    deps.logger.info(`${BUDGET_SYNC_JOB}: ${target.projectId}: ${plan}`);
  }
  let problem: string | undefined;
  let others: string[] = [];
  const result = await shadowWriteKeepingWrites({
    onAuditFailure: () => {
      deps.auditFailures.n++;
    },
    shadowMode: shadow,
    logger: deps.logger,
    action: 'budget.sync',
    target: target.projectId,
    actor: ACTOR,
    audit: deps.audit,
    details,
    write: async () => {
      const decision = await decide();
      others = decision.others;
      doubles = decision.doubles;
      let current = decision.current;
      let created = false;
      const record = async (name: string) => {
        details.budget = name;
        const recorded = await deps.store.setBudgetResource(
          target.projectId,
          name,
          policy.budgetResourceName ?? null,
        );
        if (!recorded) {
          throw new GcpCoreError(
            'CONFLICT',
            `the recorded budget of ${target.projectId} changed during the sync`,
          );
        }
      };
      if (!decision.current) {
        const channels = await planChannels(
          deps,
          target.projectId,
          undefined,
          false,
        );
        problem = channels.error && errorSummary(channels.error);
        await channels.before();
        const body = withContacts(desired, channels);
        // Recorded before and after: the proof that this budget is the plugin's own, even with a lost answer.
        const proof = { body, installation, adopted: false };
        await deps.store.saveBudgetCreation(
          target.projectId,
          { ...proof, name: null },
          deps.now(),
        );
        try {
          current = await deps.budgets.create(billingAccountId, body);
        } catch (e) {
          // Refused outright: nothing was made. Any other error may hide a budget Google made and lists later.
          if (isGcpCoreError(e) && REFUSED_OUTRIGHT.includes(e.code)) {
            await deps.store.forgetBudgetCreation(target.projectId);
          }
          throw e;
        }
        await deps.store.saveBudgetCreation(
          target.projectId,
          { ...proof, name: current.name! },
          deps.now(),
        );
        await record(current.name!);
        // Persisted after the record of the new budget, which clears what was recorded of the previous one.
        await channels.before();
        await channels.after();
        await deps.store.amountState(target.projectId, {
          written: amountOf(policy),
          googleAmount: null,
        });
        return current.name;
      }
      created = decision.created;
      current = decision.current;
      if (decision.link) {
        details.adopted = true;
        // Adoption writes the saved amount: kept as asked until written, also if this sync fails after the record.
        if (!created) {
          await deps.store.amountState(target.projectId, { written: null });
        }
        // The proof of where it comes from: found again after a lost answer, or named by budgets.adopt.
        await deps.store.saveBudgetCreation(
          target.projectId,
          {
            name: current.name!,
            body: desired,
            installation,
            adopted: !created,
          },
          deps.now(),
        );
        if (!created && current.name !== policy.budgetResourceName) {
          // Nothing recorded of another budget (or of a create that failed) is true of the adopted one.
          await deps.contacts.recordSync(target.projectId, {
            linkedChannels: [],
            foreignChannels: 0,
            foreignChannelIds: [],
            defaultsOffChannels: null,
          });
        }
        await record(current.name!);
      }
      const name = current.name!;
      const apply = async (read: CloudBillingBudget) => {
        if (read.spendCap) {
          // A cap keeps the default recipients on (NotificationsRule): nothing of the plugin's to give back.
          if (
            (await deps.contacts.get(target.projectId))?.defaultsOffChannels
          ) {
            await deps.contacts.recordSync(target.projectId, {
              defaultsOffChannels: null,
            });
          }
          refuse(`budget ${budgetId(read)}: ${SPEND_CAP}`);
        }
        const channels = await planChannels(
          deps,
          target.projectId,
          read,
          !created,
        );
        const blocked = budgetReadingProblems(read, target.currency);
        let fields: string[] = blocked.length
          ? []
          : budgetFieldsToWrite(desired, read, { created });
        // An amount changed outside Backstage is kept: written only when a save or a request asks for it.
        const differs =
          fields.includes('amount') &&
          !policy.amountToWrite &&
          !(decision.link && !created);
        if (differs) fields = fields.filter(f => f !== 'amount');
        const theirTopic = topicDiffers(desired, read) && !created;
        const topic = desired.notificationsRule?.pubsubTopic;
        const writesTopic =
          !blocked.length &&
          !theirTopic &&
          !!topic &&
          topic !== read.notificationsRule?.pubsubTopic;
        const rule = notificationsToWrite(read, channels, writesTopic && topic);
        if (recipientsDiffer(read, channels))
          details.recipientsRewritten = true;
        const written = describeWrite(desired, read, fields, writesTopic);
        details.changes = written.changes;
        const notes = [
          ...(blocked.length
            ? [
                `budget ${budgetId(
                  read,
                )} keeps its amount: it does not count the whole monthly spend of the project (${blocked.join(
                  ', ',
                )})`,
              ]
            : []),
          ...(theirTopic
            ? [
                `budget ${budgetId(
                  read,
                )} publishes to another Pub/Sub topic, kept: the plugin gets no notification of it`,
              ]
            : []),
        ];
        // The contacts' own error is redacted as before; the notes on the budget are the plugin's words.
        const said = [
          ...(channels.error ? [errorSummary(channels.error)] : []),
          ...(notes.length ? [refusalText(notes.join('; '))] : []),
        ];
        problem = said.length ? said.join('; ') : undefined;
        await channels.before();
        const mask = [...fields, ...(rule ? ['notificationsRule'] : [])];
        if (mask.length) {
          await deps.budgets.patch(
            {
              name,
              etag: read.etag,
              ...(fields.includes('displayName')
                ? { displayName: desired.displayName }
                : {}),
              ...(fields.includes('amount') ? { amount: desired.amount } : {}),
              ...(fields.includes('thresholdRules')
                ? { thresholdRules: desired.thresholdRules }
                : {}),
              ...(rule ? { notificationsRule: rule } : {}),
            },
            mask,
          );
        }
        await channels.after();
        if (differs) {
          await noteDifference(deps, policy, read);
        } else if (!blocked.length) {
          await deps.store.amountState(target.projectId, {
            written: amountOf(policy),
            googleAmount: null,
          });
        }
      };
      try {
        await apply(current);
      } catch (e) {
        if (!(e instanceof GcpCoreError && e.code === 'CONFLICT')) throw e;
        // Changed between our read and our write: read again, retry once.
        const fresh = await deps.budgets.get(name);
        if (!fresh) throw e;
        try {
          await apply(fresh);
        } catch (again) {
          if (
            again instanceof GcpCoreError &&
            again.code === 'CONFLICT' &&
            !fresh.spendCap
          ) {
            throw new GcpCoreError(
              'CONFLICT',
              `the budget of ${target.projectId} changed twice during the sync`,
            );
          }
          throw again;
        }
      }
      return name;
    },
  });
  await noteDoubles(deps, target.projectId, doubles, shadow);
  if (!result.executed) return { status: 'SHADOW', error: plan };
  // What could be written is; the rest is said, and retried with the usual delay.
  const note = alsoAlerting(others, doubles);
  if (problem) {
    return {
      status: 'FAILED',
      error: note ? `${problem}; ${note}` : problem,
    };
  }
  return note ? { status: 'SYNCED', error: note } : { status: 'SYNCED' };
}

const amountText = (budget: CloudBillingBudget) => {
  const m = budget.amount?.specifiedAmount;
  if (!m) return "last period's spend";
  return `${Number(m.units ?? 0) + (m.nanos ?? 0) / 1e9} ${m.currencyCode}`;
};

const waitKey = (projectId: string) => `budget.wait:${projectId}`;

/**
 * The syncs of this run that wait for a choice and were not mailed for this reason yet: one mail to FinOps for them
 * all.
 */
async function mailWaits(deps: RunDeps): Promise<void> {
  const to = deps.config.notifications.finopsRecipients;
  if (!deps.notifications || !to.length || !deps.waits.size) return;
  try {
    const news: Array<[string, string]> = [];
    for (const [projectId, why] of deps.waits) {
      if ((await deps.store.getState(waitKey(projectId))) !== why) {
        news.push([projectId, why]);
      }
    }
    if (!news.length) return;
    const sent = await deps.notifications.send({
      to,
      subject:
        news.length === 1
          ? `Budget of ${news[0][0]} waits for a choice`
          : `${news.length} budgets wait for a choice`,
      text: news.map(([id, why]) => `${id}: ${why}`).join('\n\n'),
      topic: 'spend.budget',
      severity: 'normal',
    });
    if (sent.status === 'failed') {
      deps.logger.warn(`${BUDGET_SYNC_JOB}: budget waits not mailed`);
      return;
    }
    for (const [projectId, why] of news) {
      await deps.store.setState(waitKey(projectId), why, deps.now());
    }
  } catch (e) {
    deps.logger.warn(
      `${BUDGET_SYNC_JOB}: budget waits not mailed: ${errorSummary(e)}`,
    );
  }
}

/** A later wait of a synced project is news again. */
async function forgetWait(deps: RunDeps, projectId: string): Promise<void> {
  if (await deps.store.getState(waitKey(projectId))) {
    await deps.store.setState(waitKey(projectId), '', deps.now());
  }
}

/** Said once per state in the audit and the log: more than one budget alerts for the project. */
async function noteDoubles(
  deps: RunDeps,
  projectId: string,
  doubles: string[],
  shadow: boolean,
): Promise<void> {
  const key = `budget.doubles:${projectId}`;
  const budgets = [...doubles].sort();
  const said = await deps.store.getState<string[]>(key);
  if (said && said.join() === budgets.join()) return;
  if (budgets.length) {
    deps.logger.warn(
      `${BUDGET_SYNC_JOB}: ${projectId}: ${alsoAlerting(budgets, budgets)}`,
    );
    await deps.audit.append({
      actor: ACTOR,
      action: 'budget.two_budgets',
      target: projectId,
      dryRun: shadow,
      details: { budgets },
    });
  }
  await deps.store.setState(key, budgets, deps.now());
}

/** An amount Google holds instead of the saved one: kept there, and said once to the page, the audit and FinOps. */
async function noteDifference(
  deps: RunDeps,
  policy: ProjectPolicy,
  budget: CloudBillingBudget,
): Promise<void> {
  const google = amountText(budget);
  if (policy.googleAmount === google) return;
  const { projectId, monthlyThreshold, currency } = policy;
  await deps.store.amountState(projectId, { googleAmount: google });
  await deps.audit.append({
    actor: ACTOR,
    action: 'budget.amount_difference',
    target: projectId,
    dryRun: false,
    details: {
      budget: budgetId(budget),
      google,
      backstage: monthlyThreshold,
      currency,
    },
  });
  const text = `${projectId}: the amount of budget ${budgetId(
    budget,
  )} was changed outside Backstage: Google holds ${google}, Backstage ${monthlyThreshold} ${currency}. Google's amount is kept. The plugin's pacing alerts and hard cap use ${monthlyThreshold} ${currency}; Google's own alert e-mails, and the budget alerts raised from Google's Pub/Sub notifications, follow Google's amount.`;
  deps.logger.warn(`${BUDGET_SYNC_JOB}: ${text}`);
  const to = deps.config.notifications.finopsRecipients;
  if (!deps.notifications || !to.length) return;
  try {
    const sent = await deps.notifications.send({
      to,
      subject: `Budget amount of ${projectId} changed outside Backstage`,
      text,
      topic: 'spend.budget',
      severity: 'normal',
    });
    if (sent.status === 'failed') {
      deps.logger.warn(`${projectId}: budget difference not mailed`);
    }
  } catch (e) {
    deps.logger.warn(
      `${projectId}: budget difference not mailed: ${errorSummary(e)}`,
    );
  }
}

/**
 * The budgets of one account's listing: by name, and by project those that can stand beside a project's own (one project
 * alone, measuring its whole monthly spend).
 */
interface AccountBudgets {
  byName: Map<string, CloudBillingBudget>;
  byProject: Map<string, CloudBillingBudget[]>;
  /** Whether one of them filters on a project number. */
  hasNumbered: boolean;
}

/** One pass over the listing: a run costs its budgets plus its projects, not their product. */
function indexBudgets(listed: CloudBillingBudget[]): AccountBudgets {
  const index: AccountBudgets = {
    // A budget that moved between two pages of the listing is listed twice.
    byName: new Map(listed.map(b => [b.name!, b])),
    byProject: new Map(),
    hasNumbered: false,
  };
  for (const budget of index.byName.values()) {
    const projects = budget.budgetFilter?.projects;
    // A budget over several projects or the whole account is nobody's own (`budgetOwnership`).
    if (projects?.length !== 1) continue;
    // Checked once here, not once per project: an amount's own currency is never the problem.
    const currency = budget.amount?.specifiedAmount?.currencyCode ?? '';
    if (budgetReadingProblems(budget, currency).length) continue;
    const of = index.byProject.get(projects[0]);
    if (of) of.push(budget);
    else index.byProject.set(projects[0], [budget]);
    if (/^projects\/\d+$/.test(projects[0])) index.hasNumbered = true;
  }
  return index;
}

/**
 * Other budgets doing the same job as the plugin's, from the listing of its account: one made by hand later is told at
 * the next run. A budget filtered on a project number is matched by the number the plugin's own budget filters on, or
 * gcp-core's.
 */
async function lookForDoubles(
  deps: RunDeps,
  projectId: string,
  own: CloudBillingBudget,
  account: AccountBudgets,
  shadow: boolean,
): Promise<void> {
  const filtered = own.budgetFilter?.projects?.[0]?.replace('projects/', '');
  const number =
    filtered && /^\d+$/.test(filtered)
      ? filtered
      : (await deps.lookupProject(projectId))?.projectNumber;
  // Without the number, a budget on a number may or may not be this project's: nothing is said. (The plugin's own
  // filters on a number only when the number is known.)
  if (!number && account.hasNumbered) return;
  await noteDoubles(
    deps,
    projectId,
    [
      ...(account.byProject.get(`projects/${projectId}`) ?? []),
      ...(number ? account.byProject.get(`projects/${number}`) ?? [] : []),
    ]
      .filter(b => b.name !== own.name)
      .map(budgetId),
    shadow,
  );
}

/**
 * Nothing saves a project when its budget's amount is changed by hand, or a budget is added beside it: each run looks,
 * for the budgets the plugin created or adopted, at what Google holds. A read only, so shadow mode does it too. A
 * failure is told and concerns its project only.
 */
async function checkAmounts(deps: RunDeps, shadow: boolean): Promise<void> {
  if (deps.config.mutationMode !== 'api') return;
  const failed = (what: string, e: unknown) =>
    deps.logger.warn(
      `${BUDGET_SYNC_JOB}: ${what}${
        shadow ? ' (shadow mode)' : ''
      }, retried next run: ${errorSummary(e)}`,
    );
  let policies: ProjectPolicy[];
  let label: string;
  try {
    policies = await deps.store.listPolicies();
    label = installationOf(
      await deps.channelRecords.installationSecret(),
      deps.installationUrl,
    ).label;
  } catch (e) {
    failed('budget amounts not compared', e);
    return;
  }
  // Asked once per account and run, a refusal included: each project of the account is told.
  const listings = new Map<string, Promise<AccountBudgets>>();
  const listingOf = (account: string) => {
    let listing = listings.get(account);
    if (!listing) {
      listing = deps.budgets.listAll(account).then(indexBudgets);
      listings.set(account, listing);
    }
    return listing;
  };
  for (const policy of policies) {
    const { projectId, currency } = policy;
    try {
      const name = policy.budgetResourceName;
      const account = name && billingAccountIdOf(name);
      if (!name || !account || !currency) continue;
      const proof = await deps.store.budgetCreation(projectId);
      if (proof?.name !== name || proof.installation !== label) continue;
      const listing = await listingOf(account);
      const budget = listing.byName.get(name);
      // Gone, capped or measuring something else: the sync says it, and its amount is not one to write.
      const readable =
        budget &&
        !budget.spendCap &&
        !budgetReadingProblems(budget, currency).length;
      if (budget) {
        // Its own failure leaves the amount to be compared.
        await lookForDoubles(deps, projectId, budget, listing, shadow).catch(
          e => failed(`${projectId}: budgets beside not looked at`, e),
        );
      }
      // A save or a request not synced yet: the sync says what happens.
      if (!readable || policy.amountToWrite) continue;
      const fields = budgetFieldsToWrite(
        buildBudget({
          projectId,
          amount: policy.monthlyThreshold,
          currency,
        }),
        budget,
        { created: false },
      );
      if (fields.includes('amount')) {
        await noteDifference(deps, policy, budget);
      } else if (policy.googleAmount) {
        await deps.store.amountState(projectId, { googleAmount: null });
      }
    } catch (e) {
      failed(`${projectId}: budget amount not compared`, e);
    }
  }
}

/** The budget to create: the plugin's, with the planned channels and default recipients. */
function withContacts(
  desired: CloudBillingBudget,
  plan: ChannelPlan,
): CloudBillingBudget {
  const rule = {
    ...desired.notificationsRule,
    ...(plan.channels.length
      ? { monitoringNotificationChannels: plan.channels }
      : {}),
    ...(plan.defaults === undefined
      ? {}
      : { disableDefaultIamRecipients: plan.defaults }),
  };
  return Object.keys(rule).length
    ? { ...desired, notificationsRule: rule }
    : desired;
}

/**
 * The notification rule to write on an existing budget, or undefined when it stays: everything read from it, with the
 * topic to add and the planned channels, so what someone else set on it stays.
 */
function notificationsToWrite(
  read: CloudBillingBudget,
  plan: ChannelPlan,
  topic: string | false | undefined,
): CloudBillingBudget['notificationsRule'] {
  const current = read.notificationsRule ?? {};
  const defaults = defaultsDiffer(read, plan);
  if (!topic && !recipientsDiffer(read, plan)) return undefined;
  const { monitoringNotificationChannels: _channels, ...others } = current;
  return {
    ...others,
    ...(topic ? { pubsubTopic: topic, schemaVersion: '1.0' } : {}),
    ...(plan.channels.length
      ? { monitoringNotificationChannels: plan.channels }
      : {}),
    ...(defaults ? { disableDefaultIamRecipients: plan.defaults } : {}),
  };
}

/** In words, what a live sync would do; throws what it would refuse. No write, no address. */
async function previewWrite(
  deps: RunDeps,
  target: BudgetTarget,
  desired: CloudBillingBudget,
  decision: Awaited<ReturnType<typeof decideBudget>>,
): Promise<string> {
  const contacts = contactsProject(deps.config)
    ? await deps.contacts.get(target.projectId)
    : undefined;
  const recipients = contacts
    ? contacts.emails.length + contacts.channelRefs.length
    : 0;
  const alerts = [
    ...(recipients
      ? [
          `sets the alert contacts (${contacts!.emails.length} address(es), ${
            contacts!.channelRefs.length
          } referred channel(s))`,
        ]
      : []),
    ...(recipients && contacts!.disableDefaults
      ? ['disables the default billing recipients']
      : []),
  ];
  const note = alsoAlerting(decision.others, decision.doubles);
  const beside = note ? `; ${note}` : '';
  if (!decision.current) {
    return `go-live would create a budget of ${target.amount} ${
      target.currency
    }${alerts.length ? `, ${alerts.join(', ')}` : ''}${beside}`;
  }
  const { current, created, link } = decision;
  const id = budgetId(current);
  if (current.spendCap) {
    refuse(`budget ${id}: ${SPEND_CAP}`);
  }
  const blocked = budgetReadingProblems(current, target.currency);
  if (blocked.length) {
    throw new BudgetRefusal(
      `go-live would not change the amount of budget ${id}: it does not count the whole monthly spend of the project (${blocked.join(
        ', ',
      )})`,
    );
  }
  const topic = desired.notificationsRule?.pubsubTopic;
  const addsTopic =
    !!topic &&
    topic !== current.notificationsRule?.pubsubTopic &&
    (created || !current.notificationsRule?.pubsubTopic);
  let fields = budgetFieldsToWrite(desired, current, { created });
  // Changed outside Backstage: kept, unless a save or a request asks for the saved amount (or it is being adopted).
  const keepsAmount =
    fields.includes('amount') &&
    !(await deps.store.getPolicy(target.projectId))?.amountToWrite &&
    !(link && !created);
  if (keepsAmount) fields = fields.filter(f => f !== 'amount');
  const { changes, kept } = describeWrite(desired, current, fields, addsTopic);
  const all = [
    ...changes,
    ...alerts,
    ...(!created && topicDiffers(desired, current)
      ? ['keeps its other Pub/Sub topic: the plugin gets no notification of it']
      : []),
  ];
  return `go-live would ${
    link && !created ? 'adopt' : 'update'
  } budget ${id}: ${
    all.length ? all.join(', ') : 'nothing to change'
  }; kept: ${kept.join(', ')}${
    keepsAmount
      ? `; keeps the amount ${amountText(current)} changed outside Backstage (${
          target.amount
        } ${target.currency} saved)`
      : ''
  }${beside}`;
}

const quotes = (text: string, addresses: readonly string[]) => {
  const lower = text.toLowerCase();
  return addresses.some(a => lower.includes(a.toLowerCase()));
};

/**
 * gcp-core could not delete the branch it may have created, and its message names it. An error filter replaces a run of
 * 32 characters or more, which `gcp-spend/<project id>-<epoch ms>` is, with `<redacted>` (#119): the repository, the
 * prefix and the project are told apart instead, then the cause, so that the audit row, the log and the page all say
 * what happened and where to look. The cause comes last: the filter also cuts a long message. A cause that quotes an
 * alert contact is left out. Any other error is returned as it is.
 */
function branchLeft(
  error: unknown,
  repository: string,
  projectId: string,
  addresses: readonly string[],
): unknown {
  if (!isGcpCoreError(error) || error.details?.branchLeft === undefined) {
    return error;
  }
  // What gcp-core adds after the provider's own message.
  const added = error.message.lastIndexOf('; branch ');
  let cause = added < 0 ? '' : error.message.slice(0, added);
  if (quotes(cause, addresses)) cause = 'left out (it quotes an alert contact)';
  // A long repository path is such a run too: its segments are then told apart.
  const shown =
    redactText(repository) === repository
      ? repository
      : repository.split('/').join(' / ');
  return new GcpCoreError(
    error.code,
    `the GitOps provider may have left a branch in ${shown}: look for it, and maybe its change request, under the prefix ${BRANCH_PREFIX} for project ${projectId}${
      cause ? `. Cause: ${cause}` : ''
    }`,
    { reason: 'branch-left', projectId },
  );
}

/**
 * The addresses of the project's budget file: those typed in `gitops` mode, of a domain accepted now. Nothing is
 * accepted while `alerts.contacts.allowedDomains` is empty.
 */
async function contactsForGit(
  deps: RunDeps,
  projectId: string,
): Promise<string[]> {
  const settings = deps.config.alerts.contacts;
  if (!settings?.writeToGit) return [];
  const stored = await deps.contacts.get(projectId);
  if (!stored?.inGit) return [];
  const domains = settings.allowedDomains;
  return stored.emails
    .filter(e => checkAlertContacts([e], domains).ok)
    .slice(0, MAX_ALERT_CHANNELS);
}

/** A provider may quote the file it refused: an error that names a contact keeps its code only. */
function withoutContacts(
  error: unknown,
  addresses: readonly string[],
): unknown {
  if (!isGcpCoreError(error)) return error;
  if (!quotes(error.message, addresses)) return error;
  return new GcpCoreError(
    error.code,
    'the GitOps provider refused the change; its message quotes an alert contact and is left out',
  );
}

async function syncGitOps(
  deps: RunDeps,
  row: BudgetSyncState,
  policy: ProjectPolicy,
  target: BudgetTarget,
  shadow: boolean,
  lookupFailed: boolean,
): Promise<BudgetSyncOutcome> {
  const { repository, pathTemplate, baseBranch } = deps.config.gitops;
  if (!repository) {
    return {
      status: 'FAILED',
      error:
        'CONFIG_INVALID: gcpSpendProtection.gitops.repository is required in gitops mode',
    };
  }
  let alertContacts: string[] = [];
  // With only the plugin's switch on, nothing is sent, not even a read: an open request is looked at once live.
  const silent = shadow && !deps.coreShadowMode;
  try {
    if (row.changeRequest && !silent) {
      // Whether the request was opened for the latest save, from the save it records (the status may be FAILED
      // after a provider error while polling); rows from before that record fall back to the status.
      const ofLatestSave = row.changeRequestFor
        ? row.changeRequestFor.getTime() === row.requestedAt.getTime()
        : row.status === 'AWAITING_MERGE';
      const state = await deps.gitops.getChangeRequestState(row.changeRequest);
      // Whatever was saved since: what this request carried is settled by it.
      if (state === 'merged') {
        await deps.capMerge?.merged(target.projectId, row.changeRequest.url);
      } else if (state === 'closed') {
        await deps.capMerge?.closed(target.projectId, row.changeRequest.url);
      }
      if (state === 'open') {
        if (ofLatestSave) {
          return { status: 'AWAITING_MERGE', changeRequest: row.changeRequest };
        }
        return {
          status: 'PENDING',
          error: `waiting for the open change request ${row.changeRequest.url} to be merged or closed`,
        };
      }
      if (state === 'merged' && ofLatestSave) {
        return { status: 'SYNCED' };
      }
      if (state === 'closed' && ofLatestSave) {
        return {
          status: 'REFUSED',
          error: `the change request ${row.changeRequest.url} was closed without merge; save the threshold again to propose it again`,
        };
      }
      // The request of an older save was merged or closed: propose the newer save below.
    }
    if (lookupFailed) {
      // A file written without the number would change the filter Terraform applies.
      return {
        status: 'PENDING',
        error:
          "UPSTREAM_UNAVAILABLE: gcp-core could not give the project's number; proposed once it does",
      };
    }
    const path = budgetPath(pathTemplate, target.projectId);
    alertContacts = await contactsForGit(deps, target.projectId);
    const content = stableJson(buildBudgetFile({ ...target, alertContacts }));
    // Built at each use: the branch name is one per attempt (gcp-core refuses an existing branch).
    const request = () => ({
      repository,
      baseBranch,
      // One branch per attempt: gcp-core refuses an existing branch.
      branch: `${BRANCH_PREFIX}${target.projectId}-${deps.now().getTime()}`,
      title: `Budget of ${target.projectId}: ${target.amount} ${target.currency}`,
      // The preview of shadow mode and the live request say the cap in the same words.
      description: `Monthly budget of ${target.projectId} set to ${
        target.amount
      } ${target.currency} in Backstage (gcp-spend-protection).${
        deps.config.gitops.writeHardCap
          ? ` ${capWords(target.hardCap, target.amount, target.currency)}`
          : ''
      }`,
      mutations: [replaceFileMutation(path, content)],
      actorEmail: policy.updatedBy,
      // Checked by gcp-core, then written byte for byte in the title, commit message and description
      // (`name-123456` included), except a part a forge reads as a reference: a `gh-`/`gl-` word, or a prefix
      // of `gcpCore.referencePrefixes`, gets a zero-width space before its digits.
      projectId: target.projectId,
    });
    // Counted, never named.
    const details: Record<string, unknown> = {
      amount: target.amount,
      currency: target.currency,
      ...(target.hardCap ? { hardCap: target.hardCap } : {}),
      path,
      ...(alertContacts.length ? { alertContacts: alertContacts.length } : {}),
    };
    // With gcp-core in shadow mode, the token and the target file are tested by reads alone (#126).
    let tested: string | undefined;
    if (deps.coreShadowMode && deps.gitops.id === 'simulated') {
      // gcp-core's default: it would answer for a repository nobody has read.
      details.preview = 'simulated';
      tested =
        'the Git provider is simulated, nothing was tested: set gcpCore.gitops.provider (gitlab or github)';
    } else if (deps.coreShadowMode) {
      const preview = await deps.gitops.previewChangeRequest?.(request());
      details.preview = preview?.status ?? 'not checked';
      if (preview?.status === 'refused') {
        const { reason, code, message, paths } = preview.refusal!;
        // The error filter hides a long path in a message: it is said apart, as it is, only when it is the budget file
        // or a directory above it. A provider of the adopter may name anything there: the filtered message says the rest.
        const file = (paths?.length ? paths : [path])
          .filter(p => p === path || path.startsWith(`${p}/`))
          .join(', ');
        const error = `${errorSummary(
          withoutContacts(
            new GcpCoreError(
              code,
              `the GitOps preview refused (${reason}): ${message}`,
            ),
            alertContacts,
          ),
        )}${file ? ` (file: ${file})` : ''}`;
        await deps.audit.append({
          actor: ACTOR,
          action: 'budget.sync',
          target: target.projectId,
          dryRun: true,
          details: { ...details, reason, ...(file ? { file } : {}) },
        });
        return { status: 'FAILED', error };
      }
      tested = preview
        ? `the repository was read: ${
            preview.status === 'no_change'
              ? 'the file already holds this budget'
              : 'the change request would be opened'
          }; not checked: ${preview.notChecked.join(', ')}`
        : 'the repository was not checked: the GitOps provider has no preview';
    }
    const result = await shadowWriteKeepingWrites({
      onAuditFailure: () => {
        deps.auditFailures.n++;
      },
      shadowMode: shadow,
      logger: deps.logger,
      action: 'budget.sync',
      target: target.projectId,
      actor: ACTOR,
      audit: deps.audit,
      details,
      write: async () => {
        try {
          return await deps.gitops.openChangeRequest(request());
        } catch (e) {
          // gcp-core audits the provider's write in its own log (`gcpcore.gitops.change_request.open`, overrides.audit)
          // and throws AuditAfterWriteError when that row fails after the request was opened: the request exists,
          // so it is kept (never opened twice) and the missing row is counted like this plugin's own.
          if (!isAuditAfterWriteError(e)) {
            throw withoutContacts(
              branchLeft(e, repository, target.projectId, alertContacts),
              alertContacts,
            );
          }
          deps.logger.error(
            `gcp-core audit row of the change request of ${target.projectId} not written after it was opened`,
          );
          deps.auditFailures.n++;
          return e.result as GitOpsChangeResult;
        }
      },
    });
    if (!result.executed) {
      return { status: 'SHADOW', ...(tested ? { error: tested } : {}) };
    }
    const opened = result.result;
    if (opened.status === 'opened' && opened.changeRequest) {
      await deps.capMerge?.proposed(
        target.projectId,
        capSettingOf(policy),
        opened.changeRequest.url,
      );
      return { status: 'AWAITING_MERGE', changeRequest: opened.changeRequest };
    }
    if (opened.status === 'shadow_skip') return { status: 'SHADOW' };
    await deps.capMerge?.unchanged(target.projectId, capSettingOf(policy));
    return { status: 'SYNCED' }; // no_change: the file already holds this budget
  } catch (e) {
    // Provider down or refused: the project fails in this run and is retried with a growing delay (issue #16).
    return {
      status: 'FAILED',
      error: errorSummary(withoutContacts(e, alertContacts)),
    };
  }
}
