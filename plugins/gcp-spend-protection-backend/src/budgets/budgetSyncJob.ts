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
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  AuditLog,
  GcpGitOpsProvider,
  isAuditAfterWriteError,
  replaceFileMutation,
  stableJson,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  billingAccountIdOf,
  budgetIsOwnedBy,
  BudgetTarget,
  budgetNeedsUpdate,
  budgetPath,
  buildBudget,
  buildBudgetFile,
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
import { shadowWriteKeepingWrites } from '../util/shadowWriteKeepingWrites';
import type { BudgetsClient } from './budgetsClient';
import {
  ChannelWriteContext,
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
/** Projects handled per run; the rest wait for the next run. */
export const BUDGET_SYNC_BATCH = 50;
const ACTOR = `system:${BUDGET_SYNC_JOB}`;

export interface BudgetSyncDeps {
  store: Pick<
    SpendStore,
    'getPolicy' | 'setBudgetResource' | 'startJobRun' | 'finishJobRun'
  >;
  outbox: Pick<
    OutboxStore,
    
    'dueBudgetSyncs' | 'claimBudgetSync' | 'finishBudgetSync' | 'queueBudgetSync'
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
  gitops: GcpGitOpsProvider;
  audit: AuditLog;
  config: SpendProtectionConfig;
  /** `gcpCore.settings.shadowMode`. */
  coreShadowMode: boolean;
  /** Project number and billing account from gcp-core, when it knows them. */
  lookupProject(
    projectId: string,
  ): Promise<{ projectNumber?: string; billingAccountId?: string } | undefined>;
  logger: LoggerService;
  now: () => Date;
}

type RunDeps = BudgetSyncDeps & { auditFailures: { n: number } };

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
    const run: RunDeps = { ...deps, auditFailures: { n: 0 } };
    await checkRecipients(run, shadow);
    const due = await deps.outbox.dueBudgetSyncs(
      deps.now(),
      BUDGET_SYNC_BATCH,
      { includeShadow: !shadow },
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
      } catch (e) {
        outcome = { status: 'FAILED', error: errorSummary(e) };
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
  try {
    const candidates = [];
    for (const contacts of await deps.contacts.list()) {
      const { emails, channelRefs, defaultsOffChannels } = contacts;
      if (!emails.length && !channelRefs.length && !defaultsOffChannels) {
        continue;
      }
      const policy = await deps.store.getPolicy(contacts.projectId);
      const budget = policy?.budgetResourceName ?? undefined;
      // Without a recorded budget there is nothing to compare: the save that asked is still queued.
      if (policy && (budget || defaultsOffChannels)) {
        candidates.push({ contacts, budget });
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
        listings.set(
          account,
          listed && new Map(listed.map(b => [b.name!, b])),
        );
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
          silent =
            (!!rule?.disableDefaultIamRecipients &&
              !rule.enableProjectLevelRecipients &&
              ![...linked].some(id => view.working.has(id))) ||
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
  if (current?.spendCap) {
    // The rule of such a budget is written back as read.
    const asked =
      contacts.emails.length > 0 ||
      contacts.channelRefs.length > 0 ||
      contacts.disableDefaults;
    return released(
      asked
        ? new GcpCoreError(
            'CONFLICT',
            'the budget has a spend cap: it accepts no notification channel and keeps its default recipients, the alert contacts are not applied',
          )
        : undefined,
    );
  }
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
    // Given back when the plugin had disabled them, and never left off on a budget with no one else known to work.
    const offByOthers =
      !off &&
      !contacts.defaultsOffChannels &&
      !!rule?.disableDefaultIamRecipients &&
      !rule.enableProjectLevelRecipients;
    const heard = new Set(working.map(notificationChannelId));
    if (offByOthers && merge.foreign > 0) {
      for (const c of await deps.channels.listEmail(project)) {
        if (isWorkingState(channelStateOf(c))) {
          heard.add(notificationChannelId(c.name!));
        }
      }
    }
    const giveBack =
      !off &&
      (!!contacts.defaultsOffChannels ||
        (offByOthers &&
          !merge.channels.some(n => heard.has(notificationChannelId(n)))));
    const problems = [
      ...(referred.unusable
        ? [
            `${referred.unusable} referred notification channel(s) not linked: not found, or not allowed`,
          ]
        : []),
      ...(contacts.disableDefaults && !off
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
          ...(off ? { defaultsOffChannels: working } : {}),
        }),
      after: () =>
        deps.contacts.recordSync(projectId, {
          linkedChannels: merge.linkedAfter,
          channelStates: { ...ensured.states, ...referred.states },
          ...foreign,
          ...(off ? {} : { defaultsOffChannels: null }),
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

/**
 * The body to write: the rule read from the budget, with the plugin's topic and the planned channels, so what someone
 * else set on it stays (`disableDefaultIamRecipients`, their channels).
 */
function withNotifications(
  desired: CloudBillingBudget,
  current: CloudBillingBudget | undefined,
  channels: string[],
  defaults?: boolean,
): CloudBillingBudget {
  const { monitoringNotificationChannels: _channels, ...others } =
    current?.notificationsRule ?? {};
  const { pubsubTopic: _topic, schemaVersion: _version, ...noTopic } = others;
  // Without a topic of its own, the plugin leaves the one that is there.
  const kept = desired.notificationsRule?.pubsubTopic ? noTopic : others;
  const rule = current?.spendCap
    ? current.notificationsRule ?? {}
    : {
        ...kept,
        ...desired.notificationsRule,
        ...(channels.length
          ? { monitoringNotificationChannels: channels }
          : {}),
        ...(defaults === undefined
          ? {}
          : { disableDefaultIamRecipients: defaults }),
      };
  const { notificationsRule: _rule, ...rest } = desired;
  return Object.keys(rule).length ? { ...rest, notificationsRule: rule } : rest;
}

const sameChannels = (a: string[], b: string[]) => {
  const ids = new Set(b.map(notificationChannelId));
  return (
    a.length === b.length && a.every(c => ids.has(notificationChannelId(c)))
  );
};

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
  const project = await deps.lookupProject(row.projectId);
  const target: BudgetTarget = {
    projectId: row.projectId,
    projectNumber: project?.projectNumber,
    amount: policy.monthlyThreshold,
    currency,
    topic: deps.config.pubsub.topic,
  };
  return deps.config.mutationMode === 'gitops'
    ? syncGitOps(deps, row, policy, target, shadow)
    : syncApi(deps, policy, target, project?.billingAccountId, shadow);
}

async function syncApi(
  deps: RunDeps,
  policy: ProjectPolicy,
  target: BudgetTarget,
  projectBillingAccount: string | undefined,
  shadow: boolean,
): Promise<BudgetSyncOutcome> {
  const billingAccountId =
    deps.config.billingAccountId ?? projectBillingAccount;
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
  let contactsError: GcpCoreError | undefined;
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
      const known = policy.budgetResourceName;
      const owner = {
        billingAccountId,
        projectId: target.projectId,
        projectNumber: target.projectNumber,
      };
      // Only a budget of the resolved billing account that tracks this project alone is ever written.
      let current =
        known &&
        billingAccountIdOf(known) === billingAccountIdOf(billingAccountId)
          ? await deps.budgets.get(known)
          : undefined;
      if (known && current && !budgetIsOwnedBy(current, owner)) {
        details.notOwned = true; // never written; the project gets its own budget
        current = undefined;
      } else if (known && !current) {
        details.recreated = true; // deleted outside the plugin, or on another billing account
      }
      if (!current) {
        // A budget created by an earlier run whose name could not be recorded is adopted, never created twice.
        const listed = await deps.budgets.findByDisplayName(
          billingAccountId,
          desired.displayName,
          desired.budgetFilter.projects[0],
        );
        if (listed && budgetIsOwnedBy(listed, owner, { scopeListed: true })) {
          current = listed;
          details.adopted = true;
        } else {
          const plan = await planChannels(deps, target.projectId, undefined);
          contactsError = plan.error;
          await plan.before();
          current = await deps.budgets.create(
            billingAccountId,
            withNotifications(desired, undefined, plan.channels, plan.defaults),
          );
          await plan.after();
        }
        details.budget = current.name;
        const recorded = await deps.store.setBudgetResource(
          target.projectId,
          current.name!,
          known ?? null,
        );
        if (!recorded) {
          throw new GcpCoreError(
            'CONFLICT',
            `the recorded budget of ${target.projectId} changed during the sync`,
          );
        }
        if (!details.adopted) return current.name;
      }
      const name = current.name ?? known!;
      const apply = async (read: CloudBillingBudget) => {
        const plan = await planChannels(deps, target.projectId, read);
        contactsError = plan.error;
        const channels =
          read.notificationsRule?.monitoringNotificationChannels ?? [];
        await plan.before();
        const recipients =
          !sameChannels(channels, plan.channels) ||
          (plan.defaults !== undefined &&
            plan.defaults !==
              !!read.notificationsRule?.disableDefaultIamRecipients);
        if (recipients) details.recipientsRewritten = true;
        if (recipients || budgetNeedsUpdate(desired, read)) {
          await deps.budgets.patch({
            ...withNotifications(desired, read, plan.channels, plan.defaults),
            name,
            etag: read.etag,
          });
        }
        await plan.after();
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
          if (again instanceof GcpCoreError && again.code === 'CONFLICT') {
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
  if (!result.executed) return { status: 'SHADOW' };
  // The budget is written; the contacts are not: retried with the usual delay, the previous ones stay meanwhile.
  return contactsError
    ? { status: 'FAILED', error: errorSummary(contactsError) }
    : { status: 'SYNCED' };
}

async function syncGitOps(
  deps: RunDeps,
  row: BudgetSyncState,
  policy: ProjectPolicy,
  target: BudgetTarget,
  shadow: boolean,
): Promise<BudgetSyncOutcome> {
  const { repository, pathTemplate, baseBranch } = deps.config.gitops;
  if (!repository) {
    return {
      status: 'FAILED',
      error:
        'CONFIG_INVALID: gcpSpendProtection.gitops.repository is required in gitops mode',
    };
  }
  try {
    if (row.changeRequest) {
      // Whether the request was opened for the latest save, from the save it records (the status may be FAILED
      // after a provider error while polling); rows from before that record fall back to the status.
      const ofLatestSave = row.changeRequestFor
        ? row.changeRequestFor.getTime() === row.requestedAt.getTime()
        : row.status === 'AWAITING_MERGE';
      const state = await deps.gitops.getChangeRequestState(row.changeRequest);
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
    const path = budgetPath(pathTemplate, target.projectId);
    const content = stableJson(buildBudgetFile(target));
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
      details: { amount: target.amount, currency: target.currency, path },
      write: async () => {
        try {
          return await deps.gitops.openChangeRequest({
            repository,
            baseBranch,
            // One branch per attempt: gcp-core refuses an existing branch.
            branch: `gcp-spend/${target.projectId}-${deps.now().getTime()}`,
            title: `Budget of ${target.projectId}: ${target.amount} ${target.currency}`,
            description: `Monthly budget of ${target.projectId} set to ${target.amount} ${target.currency} in Backstage (gcp-spend-protection).`,
            mutations: [replaceFileMutation(path, content)],
            actorEmail: policy.updatedBy,
            // Checked by gcp-core, then written byte for byte in the title, commit message and description
            // (`name-123456` included), except a part a forge reads as a reference: a `gh-`/`gl-` word, or a prefix
            // of `gcpCore.referencePrefixes`, gets a zero-width space before its digits.
            projectId: target.projectId,
          });
        } catch (e) {
          // gcp-core audits the provider's write in its own log (`gcpcore.gitops.change_request.open`, overrides.audit)
          // and throws AuditAfterWriteError when that row fails after the request was opened: the request exists,
          // so it is kept (never opened twice) and the missing row is counted like this plugin's own.
          if (!isAuditAfterWriteError(e)) throw e;
          deps.logger.error(
            `gcp-core audit row of the change request of ${target.projectId} not written after it was opened`,
          );
          deps.auditFailures.n++;
          return e.result as GitOpsChangeResult;
        }
      },
    });
    if (!result.executed) return { status: 'SHADOW' };
    const opened = result.result;
    if (opened.status === 'opened' && opened.changeRequest) {
      return { status: 'AWAITING_MERGE', changeRequest: opened.changeRequest };
    }
    if (opened.status === 'shadow_skip') return { status: 'SHADOW' };
    return { status: 'SYNCED' }; // no_change: the file already holds this budget
  } catch (e) {
    // Provider down or refused: the project fails in this run and is retried with a growing delay (issue #16).
    return { status: 'FAILED', error: errorSummary(e) };
  }
}
