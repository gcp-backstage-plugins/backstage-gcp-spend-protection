/**
 * Hard-cap enforcement (issue #23, ADR 0003). The `enforce-caps` job re-reads the month-to-date spend from the billing
 * export (never a notification), and for a crossing of `threshold × (1 + margin)` records the cap, then calls the
 * provider. A failed or stale read enforces nothing. A record is written before the call, so a lost answer or a stopped
 * replica leaves a cap that is shown as not confirmed, asked again with the same id, and liftable.
 *
 * Calls for one project run one at a time, across replicas and between the job and a lift (advisory lock).
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import { WORKLOAD_STOP_PROVIDER } from './workloadStop';
import { redactText } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  AuditLog,
  BigQueryReader,
  NotificationProvider,
  withAdvisoryLock,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  capInForce,
  EnforcementCheck,
  EnvironmentGap,
  environmentGate,
  GCP_SPEND_PROTECTION_PLUGIN_ID,
  hardCapAmount,
  billingMonth,
  planCap,
  SPEND_CAP_SERVICES,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type {
  EnforceCapResult,
  LiftCapResult,
  PreCapState,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { randomUUID } from 'node:crypto';
import { Knex } from 'knex';
import {
  buildEnforcementQueries,
  buildGrossServiceQuery,
  MAX_RESULT_ROWS,
} from '../billing/queries';
import type { Cap, CapStore } from '../store/CapStore';
import { retryDelayMs } from '../store/OutboxStore';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import { errorSummary } from '../util/errorSummary';
import { shadowWriteKeepingWrites } from '../util/shadowWriteKeepingWrites';
import {
  NATIVE_CHECK_KEY,
  NATIVE_PROVIDER,
  NativeDeps,
  NativeReason,
  reconcileProject,
} from './nativeSpendCap';
import { availableProvider, ProviderRegistry } from './providers';
import { MAX_PRE_STATE_BYTES } from './webhookProvider';

export const ENFORCE_JOB = 'enforce-caps';
export const FOLLOW_LIFTS_JOB = 'follow-lifts';
export const ENFORCEMENT_CHECK_KEY = 'enforcement.check';
export const DEFAULT_ENFORCE_CRON = '35 */2 * * *';
export const DEFAULT_MAX_EXPORT_AGE_HOURS = 24;
const DEFAULT_MAX_CAPS_PER_RUN = 5;
export const MAX_ATTEMPTS = 5;
/** A late answer waits for the project to be free: longer than any lift holds it. */
const LATE_RETRY_MS = 1000;
/** Deadline of a provider call, part of the contract of `-node`. */
const PROVIDER_TIMEOUT_MS = 90_000;
/** How often a late answer asks for the project again: half an hour at one a second, longer than any lift. */
const LATE_LOCK_ATTEMPTS = 1800;
const ACTOR = `system:${ENFORCE_JOB}`;

/** What the job last saw, as stored in `spend_state`. */
export interface StoredCheck {
  checkedAt: string;
  refused: EnforcementCheck['refused'];
  /** Projects whose billing export currency is not their policy's. */
  currencyMismatch: string[];
}

export interface EnforcementDeps {
  knex: Knex;
  store: Pick<
    SpendStore,
    | 'listPolicies'
    | 'getPolicy'
    | 'getState'
    | 'setState'
    | 'startJobRun'
    | 'finishJobRun'
  >;
  caps: CapStore;
  bigQuery: Pick<BigQueryReader, 'query'>;
  config: SpendProtectionConfig;
  providers: ProviderRegistry;
  /** The plugin's or gcp-core's shadow mode. */
  shadowMode: boolean;
  /** gcp-core's clients are simulated: nothing is enforced on simulated spend. */
  simulatedSpend: boolean;
  audit: AuditLog;
  notifications: NotificationProvider;
  /** `notifications.finopsRecipients`. */
  recipients: string[];
  logger: LoggerService;
  now: () => Date;
  /** The environment of a project as gcp-core's inventory says now; undefined when it does not. */
  environmentOf: (projectId: string) => Promise<string | undefined>;
  /** The Google spend caps (issue #25); absent in the unit tests of the other providers. */
  native?: NativeDeps;
  /** What a cap mail adds when a newer setting waits for the merge of its budget file (#96). */
  waiting?: (projectId: string) => Promise<string | undefined>;
  /** Tests only. */
  providerTimeoutMs?: number;
  /** Tests only: the wait between two tries of a late answer. */
  lateRetryMs?: number;
}

export interface EnforcementCounts {
  enforced: number;
  dryRun: number;
  failed: number;
  unknown: number;
  /** Left for the next run: `maxCapsPerRun` was reached. */
  deferred: number;
  /** A crossing whose provider cannot be called. */
  unavailable: number;
  /** A crossing held back by a cap whose lift is not confirmed. */
  blocked: number;
  /** Lifts asked again. */
  liftsRetried: number;
  /** A hard cap not applied because of the project's environment, as read now. */
  environment: number;
}

export type EnforcementSummary =
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string }
  | ({ status: 'succeeded' } & EnforcementCounts);

const lockKey = (projectId: string) =>
  `${GCP_SPEND_PROTECTION_PLUGIN_ID}:cap:${projectId}`;

/**
 * The cap amount of a HARD policy, to four decimals as stored: the one the owner confirmed. Null for a soft cap or
 * without a margin.
 */
export const capAmountOf = (policy: ProjectPolicy): number | null =>
  policy.capMode !== 'HARD' || policy.hardCapMarginPct === null
    ? null
    : Math.round(
        hardCapAmount(policy.monthlyThreshold, policy.hardCapMarginPct) * 1e4,
      ) / 1e4;

/** Why the environment of the project, read now, keeps it from being capped; null when it does not. */
export async function environmentGapNow(
  deps: Pick<EnforcementDeps, 'environmentOf' | 'logger'>,
  config: SpendProtectionConfig | undefined,
  policy: ProjectPolicy,
): Promise<EnvironmentGap | null> {
  let current: string | undefined;
  try {
    current = await deps.environmentOf(policy.projectId);
  } catch (e) {
    deps.logger.warn(
      `environment of ${policy.projectId} not read: ${errorSummary(e)}`,
    );
  }
  return environmentGate({
    saved: policy.environment,
    current,
    environments: config?.environments ?? {},
    policy: {
      monthlyThreshold: policy.monthlyThreshold,
      marginPct: policy.hardCapMarginPct,
      savedByAdmin: policy.savedByAdmin ?? false,
    },
  });
}

class Deadline extends Error {}

/** A provider call that does not answer in time is signalled to stop, and no longer waited for. */
async function answered<T>(
  call: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  late?: (result: T) => Promise<void>,
): Promise<T> {
  const abort = new AbortController();
  const running = call(abort.signal);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      running,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Deadline()), timeoutMs);
      }),
    ]);
  } catch (e) {
    if (e instanceof Deadline) {
      abort.abort();
      // It may still be running: what it says later counts.
      running.then(late, () => {}).catch(() => {});
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A provider that answers `enforced` after its deadline has stopped the project: the record says so again, also after a
 * lift, so that it shows and can be lifted.
 */
async function lateAnswer(
  deps: EnforcementDeps,
  claimed: Cap,
  result: EnforceCapResult,
): Promise<void> {
  if (result.status !== 'enforced') return;
  const { projectId, id } = claimed;
  const record = async () => {
    const cap = (await deps.caps.list([projectId])).find(c => c.id === id);
    if (!cap || cap.status === 'enforced') return;
    const liftAsked = !!cap.liftRequestedAt;
    const stopped: Cap = {
      ...cap,
      status: 'enforced',
      preState: keptState(deps, projectId, result.preState) ?? cap.preState,
      error: liftAsked
        ? 'stopped by a late answer after the lift was asked'
        : null,
      // Stopped after a lift was asked: the lift is asked again by the job.
      nextAttemptAt: null,
      liftAttempts: 0,
      updatedAt: deps.now(),
    };
    await deps.caps.save(stopped, {
      action: 'enforce',
      status: 'late',
      actor: ACTOR,
      actions: result.actions.slice(0, 20).map(redactText),
    });
    await deps.audit.append({
      actor: ACTOR,
      action: 'cap.enforce',
      target: projectId,
      dryRun: false,
      details: { capId: id, outcome: 'late_enforced' },
    });
    if (liftAsked) {
      deps.logger.error(
        `${projectId}: the provider stopped the project after its lift was asked: lift again`,
      );
    }
    await tellFinOps(deps, stopped);
  };
  try {
    for (let attempt = 0; attempt < LATE_LOCK_ATTEMPTS; attempt++) {
      const outcome = await withAdvisoryLock(
        deps.knex,
        lockKey(projectId),
        record,
      );
      if (outcome.acquired) return;
      await new Promise(r => setTimeout(r, deps.lateRetryMs ?? LATE_RETRY_MS));
    }
    throw new Error('the project stayed locked');
  } catch (e) {
    deps.logger.error(
      `${projectId}: late enforce answer of cap ${id} not recorded, check the project and lift: ${errorSummary(
        e,
      )}`,
    );
  }
}

function keptState(
  deps: EnforcementDeps,
  projectId: string,
  state: PreCapState | undefined,
): PreCapState | undefined {
  if (state === undefined) return undefined;
  if (Buffer.byteLength(JSON.stringify(state)) <= MAX_PRE_STATE_BYTES) {
    return state;
  }
  deps.logger.error(
    `${projectId}: the provider's pre-cap state is above ${MAX_PRE_STATE_BYTES} bytes and is not kept; the lift will not receive it`,
  );
  return undefined;
}

async function tellFinOps(
  deps: Pick<
    EnforcementDeps,
    'notifications' | 'recipients' | 'logger' | 'waiting'
  >,
  cap: Cap,
  actions: string[] = [],
  /** How many of the lines the mail carries. */
  lines = 20,
) {
  if (!deps.recipients.length) return;
  const waits = await deps.waiting?.(cap.projectId).catch(() => undefined);
  const state = cap.liftRequestedAt && cap.status !== 'lifted';
  // A lift that says what a person has to do speaks for itself.
  const what = {
    enforced: 'the hard cap was applied',
    unknown: 'the hard cap is not confirmed: check the project, lift if needed',
    failed: 'the hard cap could not be applied',
    dry_run: 'the hard cap would apply; nothing was stopped',
    applying: 'the hard cap is being applied',
    lifted: 'the hard cap was lifted',
  }[cap.status];
  const said = state
    ? 'the lift is not confirmed, and no new cap is applied until it is'
    : what;
  try {
    const sent = await deps.notifications.send({
      to: deps.recipients,
      subject: `Hard cap of ${cap.projectId}`,
      text: `${cap.projectId}: ${said}. Month-to-date spend ${
        cap.currentSpend
      } ${cap.currency}, cap ${cap.capAmount} ${cap.currency}, provider ${
        cap.provider
      }.${actions
        .slice(0, lines)
        .map(a => `\n${redactText(a)}`)
        .join('')}${waits ? `\n${waits}` : ''}`,
      topic: 'spend.cap',
      severity: 'normal',
    });
    if (sent.status === 'failed') {
      deps.logger.warn(`${cap.projectId}: cap notification not sent`);
    }
  } catch (e) {
    deps.logger.warn(
      `${cap.projectId}: cap notification not sent: ${errorSummary(e)}`,
    );
  }
}

/** One provider call (or its shadow record) for a crossing. Runs under the project's lock. */
async function applyCap(
  deps: EnforcementDeps,
  previous: Cap | undefined,
  crossing: Omit<
    Cap,
    | 'id'
    | 'status'
    | 'shadow'
    | 'attempts'
    | 'nextAttemptAt'
    | 'error'
    | 'createdAt'
    | 'updatedAt'
    | 'liftedAt'
    | 'liftedBy'
    | 'liftRequestedAt'
    | 'heldUpTo'
    | 'unanswered'
  >,
): Promise<Cap> {
  const now = deps.now();
  const inDoubt =
    previous?.status === 'applying' || previous?.status === 'unknown';
  const claimed: Cap = {
    ...crossing,
    id: previous?.id ?? randomUUID(),
    preState: previous?.preState,
    status: 'applying',
    shadow: deps.shadowMode,
    attempts: (previous?.attempts ?? 0) + 1,
    nextAttemptAt: null,
    error: null,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    liftedAt: null,
    liftedBy: null,
    liftRequestedAt: null,
    heldUpTo: null,
    unanswered: previous?.unanswered ?? false,
  };
  // Written before the call: whatever happens next, the plugin knows it asked. A shadow run asks nothing.
  if (!deps.shadowMode) await deps.caps.save(claimed);

  let result: EnforceCapResult | undefined;
  let error: string | null = null;
  let unanswered = claimed.unanswered;
  try {
    const written = await shadowWriteKeepingWrites<EnforceCapResult>({
      shadowMode: deps.shadowMode,
      logger: deps.logger,
      action: 'cap.enforce',
      target: claimed.projectId,
      actor: ACTOR,
      audit: deps.audit,
      details: {
        capId: claimed.id,
        provider: claimed.provider,
        capAmount: claimed.capAmount,
        currentSpend: claimed.currentSpend,
      },
      // The actions name the resources, a bounded list.
      outcomeOf: r => ({
        outcome: r.status,
        actions: r.actions.slice(0, 20).map(redactText),
      }),
      // Shadow mode never gets here.
      write: () =>
        answered(
          signal =>
            availableProvider(deps.providers, claimed.provider)!.enforceCap({
              capId: claimed.id,
              projectId: claimed.projectId,
              periodKey: claimed.periodKey,
              monthlyThreshold: claimed.monthlyThreshold,
              hardCapMarginPct: claimed.marginPct,
              capAmount: claimed.capAmount,
              currentSpend: claimed.currentSpend,
              currency: claimed.currency,
              triggerReason: 'month-to-date net cost of the billing export',
              dryRun: false,
              signal,
            }),
          deps.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS,
          late => lateAnswer(deps, claimed, late),
        ),
    });
    if (written.executed) result = written.result;
  } catch (e) {
    // The provider may have acted before it threw.
    error =
      e instanceof Deadline
        ? 'provider did not answer in time'
        : errorSummary(e);
    unanswered = true;
    if (deps.shadowMode) throw e;
  }

  let status: Cap['status'];
  if (deps.shadowMode) status = 'dry_run';
  else if (result?.status === 'enforced') status = 'enforced';
  // A dry_run answer to a call asked again says nothing of what the first one did.
  else if (result?.status === 'dry_run' && !inDoubt) status = 'dry_run';
  // Once in doubt, a later refusal does not say that the first call did nothing.
  else if (result?.status === 'failed' && result.nothingApplied && !inDoubt) {
    status = 'failed';
  } else status = 'unknown';
  // Under way, nothing wrong: no attempt is counted and nobody is told to look.
  const underWay = status === 'unknown' && !!result?.pending;
  if (underWay) claimed.attempts -= 1;
  const retried = status === 'failed' || status === 'unknown';
  const done: Cap = {
    ...claimed,
    status,
    unanswered,
    preState:
      keptState(deps, claimed.projectId, result?.preState) ?? claimed.preState,
    error: error ?? (result?.error ? redactText(result.error) : null),
    nextAttemptAt: retried
      ? new Date(now.getTime() + retryDelayMs(claimed.attempts))
      : null,
    updatedAt: deps.now(),
  };
  await deps.caps.save(done, {
    action: 'enforce',
    status,
    actor: ACTOR,
    actions: (result?.actions ?? []).slice(0, 20).map(redactText),
    error: done.error,
  });
  if (retried) {
    deps.logger.warn(
      `${ENFORCE_JOB}: ${done.projectId}: ${status}: ${done.error ?? ''}`,
    );
  }
  // Told once per state; an answer "under way" told nothing, so what follows it is news.
  if (!underWay && (previous?.status !== status || !previous.attempts)) {
    const why = retried && done.error ? [done.error] : [];
    await tellFinOps(deps, done, [...why, ...(result?.actions ?? [])]);
  }
  return done;
}

/** Asks again, with the same cap id, the lifts whose outcome is not known; a bounded number of times each. */
async function retryLifts(deps: EnforcementDeps): Promise<number> {
  const due = (c: Cap) =>
    !!c.liftRequestedAt &&
    !!capInForce([c]) &&
    (c.liftAttempts ?? 0) < MAX_ATTEMPTS &&
    (!c.nextAttemptAt || c.nextAttemptAt <= deps.now());
  const retried = { count: 0 };
  for (const listed of (await deps.caps.list()).filter(due)) {
    try {
      await withAdvisoryLock(deps.knex, lockKey(listed.projectId), async () => {
        const cap = (await deps.caps.list([listed.projectId])).find(
          c => c.id === listed.id,
        );
        if (!cap || !due(cap)) return;
        retried.count++;
        const amountNow = await deps.store.getPolicy(cap.projectId).then(
          policy => (policy ? capAmountOf(policy) : null),
          () => null,
        );
        await liftOne(deps, cap, {
          actor: cap.liftRequestedBy ?? ACTOR,
          auditActor: ACTOR,
          amountNow,
        });
      });
    } catch (e) {
      deps.logger.error(
        `${ENFORCE_JOB}: lift of ${
          listed.projectId
        } not asked again: ${errorSummary(e)}`,
      );
    }
  }
  return retried.count;
}

/** At most `max` projects armed or amended in one run; a write that fails counts for nothing. */
function armingCeiling(max: number) {
  let armed = 0;
  return {
    forOneProject() {
      let counted = false;
      return {
        full: () => !counted && armed >= max,
        used() {
          if (!counted) armed++;
          counted = true;
        },
      };
    },
  };
}

export interface StoredNativeCheck {
  checkedAt: string;
  projects: Record<string, NativeReason>;
  /** Services of each project not wanted anymore and not proven disarmed. */
  stillArmed?: Record<string, string[]>;
  /** Month-to-date gross cost of the services a spend cap covers, from the billing export. */
  gross?: Record<string, Record<string, number>>;
}

/**
 * Arms, amends, disarms and reads the Google spend caps of every project with a hard cap or with a cap armed before.
 * Needs no billing export: Google measures the spend itself. `maxCapsPerRun` bounds the projects armed or amended.
 */
async function runNativeCaps(deps: EnforcementDeps): Promise<void> {
  const { native, config, logger } = deps;
  if (!native) return;
  const rows = await native.records.list();
  const hard =
    config.enforcement.defaultProvider === NATIVE_PROVIDER
      ? (await deps.store.listPolicies()).filter(p => p.capMode === 'HARD')
      : [];
  const projects = new Set([
    ...hard.map(p => p.projectId),
    ...rows.map(r => r.projectId),
  ]);
  if (
    !projects.size &&
    config.enforcement.defaultProvider !== NATIVE_PROVIDER
  ) {
    return;
  }
  const max = config.enforcement.maxCapsPerRun ?? DEFAULT_MAX_CAPS_PER_RUN;
  const deferred: string[] = [];
  const reasons: StoredNativeCheck['projects'] = {};
  const stillArmed: Record<string, string[]> = {};
  const before = await deps.store.getState<StoredNativeCheck>(NATIVE_CHECK_KEY);
  const ceiling = armingCeiling(max);
  // A workload stop not settled keeps every new cap off the project, Google's included (#148).
  const unsettled = new Set(
    (await deps.caps.list())
      .filter(c => c.provider === WORKLOAD_STOP_PROVIDER && !!c.liftRequestedAt)
      .filter(c => !!capInForce([c]))
      .map(c => c.projectId),
  );
  for (const projectId of projects) {
    const arming = unsettled.has(projectId)
      ? { full: () => true, used: () => {} }
      : ceiling.forOneProject();
    try {
      await withAdvisoryLock(deps.knex, lockKey(projectId), async () => {
        const result = await reconcileProject(native, projectId, {
          capAmount: capAmountOf,
          arming,
        });
        reasons[projectId] = result.reason;
        if (result.stillArmed.length) {
          stillArmed[projectId] = result.stillArmed;
          // Said once, in the audit log and to FinOps, while it lasts.
          if (!before?.stillArmed?.[projectId]) {
            await reportStillArmed(deps, projectId, result.stillArmed);
          }
        }
        return result.deferred;
      }).then(outcome => {
        if (outcome.acquired && outcome.result) deferred.push(projectId);
      });
    } catch (e) {
      reasons[projectId] = 'read_failed';
      if (before?.stillArmed?.[projectId]) {
        stillArmed[projectId] = before.stillArmed[projectId];
      }
      logger.error(`${ENFORCE_JOB}: ${projectId}: ${errorSummary(e)}`);
    }
  }
  if (deferred.length) {
    logger.info(
      `${ENFORCE_JOB}: ${deferred.length} project(s) left for the next run (maxCapsPerRun)`,
    );
  }
  const now = deps.now();
  await deps.store.setState(
    NATIVE_CHECK_KEY,
    {
      checkedAt: now.toISOString(),
      projects: reasons,
      stillArmed,
      gross: await grossByService(deps),
    },
    now,
  );
}

async function reportStillArmed(
  deps: EnforcementDeps,
  projectId: string,
  services: string[],
): Promise<void> {
  const names = services
    .map(
      s => SPEND_CAP_SERVICES[s as keyof typeof SPEND_CAP_SERVICES]?.name ?? s,
    )
    .join(', ');
  deps.logger.error(
    `${projectId}: a cap is still armed at Google for ${names}, which the plugin no longer wants`,
  );
  await deps.audit.append({
    actor: ACTOR,
    action: 'cap.native.still_armed',
    target: projectId,
    dryRun: false,
    details: { services },
  });
  await tell(
    deps,
    projectId,
    `a cap is still armed at Google for ${names}: Google can pause it. It could not be disarmed yet; the plugin tries again.`,
  );
}

async function tell(
  deps: Pick<EnforcementDeps, 'notifications' | 'recipients' | 'logger'>,
  projectId: string,
  text: string,
) {
  if (!deps.recipients.length) return;
  try {
    await deps.notifications.send({
      to: deps.recipients,
      subject: `Hard cap of ${projectId}`,
      text: `${projectId}: ${text}`,
      topic: 'spend.cap',
      severity: 'normal',
    });
  } catch (e) {
    deps.logger.warn(
      `${projectId}: cap notification not sent: ${errorSummary(e)}`,
    );
  }
}

/**
 * Month-to-date gross cost by project and eligible service, for the warning before a save that Google would pause a
 * service at once. Undefined when it is not read: no warning.
 */
async function grossByService(
  deps: EnforcementDeps,
): Promise<StoredNativeCheck['gross']> {
  const { config } = deps;
  const table = config.billingExport.bigqueryTable;
  const services = config.enforcement.nativeSpendCap?.services ?? [];
  if (
    config.enforcement.defaultProvider !== NATIVE_PROVIDER ||
    !config.billingExport.enabled ||
    !table ||
    !services.length
  ) {
    return undefined;
  }
  try {
    const rows = await deps.bigQuery.query<Record<string, unknown>>(
      buildGrossServiceQuery({
        table,
        now: deps.now(),
        services,
        location: config.billingExport.location,
        maxBytesBilled: config.billingExport.maxBytesBilled,
      }),
    );
    const gross: NonNullable<StoredNativeCheck['gross']> = {};
    for (const r of rows) {
      (gross[String(r.project_id)] ??= {})[String(r.service_id)] = Number(
        r.gross_cost,
      );
    }
    return gross;
  } catch (e) {
    deps.logger.warn(
      `${ENFORCE_JOB}: gross cost by service not read: ${errorSummary(e)}`,
    );
    return undefined;
  }
}

/**
 * The explicit action on spend caps changed by hand: Backstage's amounts are written back, under the project's lock.
 * False when a cap could not be written, or the project is busy.
 */
export async function restoreSpendCaps(
  deps: Pick<EnforcementDeps, 'knex'> & {
    store: Pick<SpendStore, 'getState' | 'setState'>;
    native: NativeDeps;
  },
  projectId: string,
  capAmount: (policy: ProjectPolicy) => number | null,
): Promise<boolean> {
  const outcome = await withAdvisoryLock(
    deps.knex,
    lockKey(projectId),
    async () => {
      // A project held by a workload stop not settled gets no new cap this way either (#148).
      const held = capInForce(await deps.native.caps.list([projectId]));
      const unsettled =
        held?.provider === WORKLOAD_STOP_PROVIDER && !!held.liftRequestedAt;
      const result = await reconcileProject(deps.native, projectId, {
        capAmount,
        restore: true,
        ...(unsettled ? { arming: { full: () => true, used: () => {} } } : {}),
      });
      // The page says what holds now, without waiting for the job.
      const check = await deps.store.getState<StoredNativeCheck>(
        NATIVE_CHECK_KEY,
      );
      if (check) {
        await deps.store.setState(
          NATIVE_CHECK_KEY,
          {
            ...check,
            projects: { ...check.projects, [projectId]: result.reason },
          },
          deps.native.now(),
        );
      }
      return result.reason === 'armed' || result.reason === 'lifted';
    },
  );
  return outcome.acquired && outcome.result;
}

/**
 * Lets the provider of each cap in force keep what it can only learn shortly after its calls (`followCap`), under the
 * project's lock.
 */
async function followStops(deps: EnforcementDeps): Promise<void> {
  for (const listed of await deps.caps.list()) {
    const provider = capInForce([listed])
      ? availableProvider(deps.providers, listed.provider)
      : undefined;
    if (!provider?.followCap) continue;
    try {
      await withAdvisoryLock(deps.knex, lockKey(listed.projectId), () =>
        answered(
          signal =>
            provider.followCap!(listed.projectId, {
              capId: listed.id,
              signal,
            }),
          deps.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS,
        ),
      );
    } catch (e) {
      deps.logger.warn(
        `${FOLLOW_LIFTS_JOB}: ${listed.projectId} not followed: ${errorSummary(
          e,
        )}`,
      );
    }
  }
}

/** Between two runs of the enforcement job: the stops and the lifts under way. */
export async function followLifts(deps: EnforcementDeps): Promise<number> {
  await followStops(deps);
  return retryLifts(deps);
}

export async function runEnforcement(
  deps: EnforcementDeps,
): Promise<EnforcementSummary> {
  const { config, store, logger } = deps;
  // First, and whatever else is wrong: a lift asked and not answered is asked again.
  const liftsRetried = await retryLifts(deps);
  try {
    await runNativeCaps(deps);
  } catch (e) {
    logger.error(`${ENFORCE_JOB}: spend caps not handled: ${errorSummary(e)}`);
  }
  const table = config.billingExport.bigqueryTable;
  if (!config.billingExport.enabled || !table) {
    return { status: 'skipped', reason: 'billing export disabled' };
  }
  const now = deps.now();
  const runId = await store.startJobRun(ENFORCE_JOB, now);
  const finish = async (summary: EnforcementSummary) => {
    const { status, ...details } = summary;
    await store.finishJobRun(runId, status, deps.now(), details);
    return summary;
  };
  const record = (check: Omit<StoredCheck, 'checkedAt'>) =>
    store.setState(
      ENFORCEMENT_CHECK_KEY,
      { checkedAt: now.toISOString(), ...check },
      now,
    );
  try {
    let spend: Map<string, { cost: number; currency: string }>;
    let exportTime: number;
    try {
      const q = buildEnforcementQueries({
        table,
        now,
        location: config.billingExport.location,
        maxBytesBilled: config.billingExport.maxBytesBilled,
      });
      const [fresh, rows] = await Promise.all([
        deps.bigQuery.query<Record<string, unknown>>(q.freshness),
        deps.bigQuery.query<Record<string, unknown>>(q.monthToDate),
      ]);
      if (rows.length > MAX_RESULT_ROWS) throw new Error('row limit reached');
      const at = fresh[0]?.export_time;
      exportTime = at
        ? new Date(at as string | Date).getTime()
        : Number.NEGATIVE_INFINITY;
      spend = new Map(
        rows.map(r => {
          const cost = Number(r.month_to_date_net_cost);
          if (r.month_to_date_net_cost === null || !Number.isFinite(cost)) {
            throw new Error('non-numeric cost in the billing export result');
          }
          return [
            String(r.project_id),
            { cost, currency: String(r.currency) },
          ] as const;
        }),
      );
    } catch (e) {
      const error = errorSummary(e);
      logger.error(`${ENFORCE_JOB}: spend not read, nothing capped: ${error}`);
      await record({ refused: 'read_failed', currencyMismatch: [] });
      return await finish({ status: 'failed', error });
    }
    const maxAge =
      config.enforcement.maxExportAgeHours ?? DEFAULT_MAX_EXPORT_AGE_HOURS;
    if (!(now.getTime() - exportTime <= maxAge * 3_600_000)) {
      logger.warn(
        `${ENFORCE_JOB}: the billing export has no row exported within ${maxAge} hours, nothing capped`,
      );
      await record({ refused: 'stale_export', currencyMismatch: [] });
      return await finish({ status: 'skipped', reason: 'stale export' });
    }

    const policies = await store.listPolicies();
    const currencyMismatch = policies
      .filter(p => {
        const row = spend.get(p.projectId);
        return row && row.currency !== p.currency;
      })
      .map(p => p.projectId);
    await record({ refused: null, currencyMismatch });

    const counts: EnforcementCounts = {
      enforced: 0,
      dryRun: 0,
      failed: 0,
      unknown: 0,
      deferred: 0,
      unavailable: 0,
      environment: 0,
      blocked: 0,
      liftsRetried,
    };
    if (config.enforcement.problems) {
      logger.error(
        `${ENFORCE_JOB}: no new cap until the configuration is corrected: ${config.enforcement.problems.join(
          ', ',
        )}`,
      );
      return await finish({ status: 'skipped', reason: 'configuration' });
    }
    if (deps.simulatedSpend && !deps.shadowMode) {
      logger.warn(
        `${ENFORCE_JOB}: gcp-core's clients are simulated, nothing is capped on simulated spend`,
      );
      return await finish({ status: 'skipped', reason: 'simulated spend' });
    }
    const periodKey = billingMonth(now);
    const max = config.enforcement.maxCapsPerRun ?? DEFAULT_MAX_CAPS_PER_RUN;
    const calls = { made: 0 };
    const errors: string[] = [];
    // Google enforces its spend caps itself (above): a crossing calls no provider.
    const byProvider =
      config.enforcement.defaultProvider === NATIVE_PROVIDER
        ? []
        : policies.filter(p => p.capMode === 'HARD');
    for (const listed of byProvider) {
      const { projectId } = listed;
      try {
        await withAdvisoryLock(deps.knex, lockKey(projectId), async () => {
          // Read under the lock: a save or a lift just before counts.
          const policy = await store.getPolicy(projectId);
          const capAmount = policy && capAmountOf(policy);
          const row = spend.get(projectId);
          if (
            !policy ||
            capAmount === null ||
            capAmount === undefined ||
            !row ||
            row.currency !== policy.currency ||
            row.cost < capAmount
          ) {
            return;
          }
          // The environment of this moment, never the one of the last save.
          const gap = await environmentGapNow(deps, config, policy);
          if (gap) {
            counts.environment++;
            logger.warn(
              `${ENFORCE_JOB}: ${projectId} reached its hard cap and is not capped: ${gap}`,
            );
            return;
          }
          // The provider of the configuration as it is now.
          const provider = config.enforcement.defaultProvider;
          const records = await deps.caps.list([projectId]);
          const plan = planCap({
            records,
            periodKey,
            capAmount,
            provider,
            shadow: deps.shadowMode,
            now,
            maxAttempts: MAX_ATTEMPTS,
          });
          if (plan.action === 'none') {
            const held = capInForce(records);
            if (held?.liftRequestedAt) {
              counts.blocked++;
              logger.warn(
                `${ENFORCE_JOB}: ${projectId} reached its hard cap and is not capped: the lift of its last cap is not confirmed; check the project, then lift or release`,
              );
              if (held.blockedPeriod !== periodKey) {
                await deps.caps.save({
                  ...held,
                  blockedPeriod: periodKey,
                  updatedAt: deps.now(),
                });
                await tellFinOps(deps, { ...held, currentSpend: row.cost });
              }
            }
            return;
          }
          // A shadow record calls nothing, so it needs no provider and counts for no ceiling.
          if (!deps.shadowMode) {
            if (!availableProvider(deps.providers, provider)) {
              counts.unavailable++;
              logger.warn(
                `${ENFORCE_JOB}: ${projectId} reached its hard cap but the provider ${provider} is not available: nothing is stopped`,
              );
              return;
            }
            if (calls.made >= max) {
              counts.deferred++;
              return;
            }
            calls.made++;
          }
          const cap = await applyCap(
            deps,
            plan.action === 'retry' ? plan.record : undefined,
            {
              projectId,
              periodKey,
              capAmount,
              monthlyThreshold: policy.monthlyThreshold,
              marginPct: policy.hardCapMarginPct!,
              currentSpend: row.cost,
              currency: row.currency,
              provider,
            },
          );
          if (cap.status === 'dry_run') counts.dryRun++;
          else if (cap.status === 'enforced') counts.enforced++;
          else if (cap.status === 'failed') counts.failed++;
          else counts.unknown++;
        });
      } catch (e) {
        errors.push(projectId);
        logger.error(`${ENFORCE_JOB}: ${projectId}: ${errorSummary(e)}`);
      }
    }
    if (errors.length) {
      return await finish({
        status: 'failed',
        error: `not handled: ${errors.join(', ')}`,
      });
    }
    return await finish({ status: 'succeeded', ...counts });
  } catch (e) {
    const error = errorSummary(e);
    logger.error(`${ENFORCE_JOB} failed: ${error}`);
    return finish({ status: 'failed', error });
  }
}

export type LiftOutcome =
  | { ok: true; cap: Cap }
  | {
      ok: false;
      reason:
        | 'busy'
        | 'not_capped'
        | 'provider_unavailable'
        | 'provider_failed'
        /** Under way at the provider: followed, not failed. */
        | 'pending';
    };

type LiftDeps = Pick<
  EnforcementDeps,
  | 'knex'
  | 'store'
  | 'caps'
  | 'providers'
  | 'shadowMode'
  | 'audit'
  | 'logger'
  | 'now'
  | 'providerTimeoutMs'
  | 'notifications'
  | 'recipients'
> & {
  /** Reads what a provider did on its own before a lift; false when it could not be read. */
  observe?: (projectId: string) => Promise<boolean>;
};

/**
 * Lifts the cap of a project, also a cap not confirmed. The provider is called even in shadow mode: it undoes a write
 * the plugin really made. It is asked for the record in force, for those whose call was never answered (it may have
 * finished since), and with nothing else for the latest it was asked about: `not_capped` is answered only for a project
 * no provider was ever asked to cap. Asking again with nothing in force changes no hold. `release` records the cap as
 * lifted without calling the provider, for a project restored by hand.
 *
 * The request is recorded before the provider is called: from then on no `enforce` is sent for that record, and until
 * the provider answers, the lift reads as not confirmed and is asked again.
 */
export async function liftProjectCap(
  deps: LiftDeps,
  options: { projectId: string; actor: string; release?: boolean },
): Promise<LiftOutcome> {
  const { projectId, actor, release } = options;
  const outcome = await withAdvisoryLock(
    deps.knex,
    lockKey(projectId),
    async (): Promise<LiftOutcome> => {
      // Google may have paused a service since the last run of the job.
      // Whatever fails in reading, the lift goes on with what is recorded.
      const observed = await (async () =>
        (await deps.observe?.(projectId)) ?? true)().catch(e => {
        deps.logger.warn(
          `${projectId}: not read before the lift: ${errorSummary(e)}`,
        );
        return false;
      });
      const records = await deps.caps.list([projectId]);
      const held = capInForce(records);
      const asked = records.filter(c => !c.shadow);
      const targets = [
        ...new Set([
          ...(held ? [held] : asked.slice(-1)),
          ...asked.filter(c => c.unanswered),
        ]),
      ];
      if (!targets.length) {
        return {
          ok: false,
          reason: observed ? 'not_capped' : 'provider_failed',
        };
      }
      const amountNow = await deps.store.getPolicy(projectId).then(
        policy => (policy ? capAmountOf(policy) : null),
        () => null,
      );
      let first: Cap | undefined;
      let refused: Refusal | undefined;
      for (const cap of targets) {
        const lifted = await liftOne(deps, cap, {
          actor,
          auditActor: actor,
          release,
          amountNow,
        });
        // A failure is told before a lift merely under way.
        if ('reason' in lifted) {
          if (!refused || refused === 'pending') refused = lifted.reason;
        } else first ??= lifted;
      }
      return refused
        ? { ok: false, reason: refused }
        : { ok: true, cap: first! };
    },
  );
  return outcome.acquired ? outcome.result : { ok: false, reason: 'busy' };
}

/** First line of the note of a released cap: what follows is what was off, and nothing is asked anymore. */
export const RELEASED_NOTE =
  'Released: recorded as restored by hand, the provider was not called.';

/**
 * What was off when a cap is released: from the records of a provider that keeps them, else what was last said. Empty
 * when nothing is known to be off.
 */
async function lastReadOff(deps: LiftDeps, cap: Cap): Promise<string[]> {
  const provider = availableProvider(deps.providers, cap.provider) as
    | { stillOff?(capId: string): Promise<string[]> }
    | undefined;
  try {
    const off = await provider?.stillOff?.(cap.id);
    if (off) {
      return off.length ? ['As last read before the release:', ...off] : [];
    }
  } catch (e) {
    deps.logger.warn(
      `${cap.projectId}: not read what was off: ${errorSummary(e)}`,
    );
  }
  return cap.liftNote
    ? ['Said before the release:', ...cap.liftNote.split('\n')]
    : [];
}

/** A line of a lift's report without its reason in brackets. */
const subjectOf = (line: string) => line.split(' (')[0];

type Refusal = 'provider_unavailable' | 'provider_failed' | 'pending';

async function liftOne(
  deps: LiftDeps,
  cap: Cap,
  options: {
    /** Who asked: told to the provider. */
    actor: string;
    /** Who acts now: the job, when it asks again. */
    auditActor: string;
    release?: boolean;
    amountNow: number | null;
  },
): Promise<Cap | { reason: Refusal }> {
  const { actor, auditActor, release, amountNow } = options;
  const { projectId } = cap;
  const inForce = !!capInForce([cap]);
  // The job asking again what did not end: written only when something changed.
  const repeat = auditActor === ACTOR && !!cap.error && !!cap.liftRequestedAt;
  /** The first ask, or a person asking again for a cap still in force; a release asks for no lift. */
  const personAsks =
    !cap.liftRequestedAt || (auditActor !== ACTOR && !release && inForce);
  /** A person asking again for a lift already asked. */
  const again = !!cap.liftRequestedAt && auditActor !== ACTOR && !release;
  const asked: Cap = {
    ...cap,
    // A lift covers the cap as it was when a person asked it: the job's retries never widen it.
    heldUpTo: Math.max(
      cap.heldUpTo ?? 0,
      cap.capAmount,
      personAsks ? amountNow ?? 0 : 0,
    ),
    liftRequestedAt: cap.liftRequestedAt ?? deps.now(),
    liftRequestedBy: actor,
    // A person asking again spends none of the tries the job has left.
    liftAttempts: (cap.liftAttempts ?? 0) + (again ? 0 : 1),
    nextAttemptAt: null,
    updatedAt: deps.now(),
  };
  await deps.caps.save(
    asked,
    repeat
      ? undefined
      : {
          action: 'lift_requested',
          status: asked.status,
          actor: auditActor,
          actions: [],
        },
  );
  let retryAfter: number | undefined;
  let report: string | undefined;
  let answeredNow = false;
  let actions: string[] = [];
  /** Lines a built-in provider says it has already told: not news for a mail. */
  let saidBefore: string[] = [];
  let refusal: { reason: Refusal; error: string } | undefined;
  if (release) {
    await deps.audit.append({
      actor: auditActor,
      action: 'cap.release',
      target: projectId,
      dryRun: false,
      details: { capId: cap.id, provider: cap.provider },
    });
  } else {
    const provider = availableProvider(deps.providers, cap.provider);
    if (!provider) {
      refusal = {
        reason: 'provider_unavailable',
        error: `the provider ${cap.provider} is not available`,
      };
    } else {
      try {
        const written = await shadowWriteKeepingWrites<LiftCapResult>({
          shadowMode: false,
          logger: deps.logger,
          action: 'cap.lift',
          target: projectId,
          actor: auditActor,
          audit: repeat ? undefined : deps.audit,
          details: {
            capId: cap.id,
            provider: cap.provider,
            pluginShadowMode: deps.shadowMode,
          },
          outcomeOf: r => ({
            outcome: r.status,
            actions: r.actions.slice(0, 20).map(redactText),
          }),
          write: () =>
            answered(
              signal =>
                provider.liftCap(projectId, actor, {
                  capId: cap.id,
                  preState: cap.preState,
                  signal,
                  ...(auditActor !== ACTOR ? { askedByPerson: true } : {}),
                }),
              deps.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS,
            ),
        });
        const result = written.executed ? written.result : undefined;
        actions = (result?.actions ?? []).slice(0, 20).map(redactText);
        retryAfter = result?.retryAfterSeconds;
        answeredNow = !!result;
        saidBefore = (result as { saidBefore?: string[] })?.saidBefore ?? [];
        // Line by line: a long report is not cut in the middle of another's line.
        report = result?.report?.split('\n').map(redactText).join('\n');
        if (result?.status !== 'lifted') {
          refusal = {
            reason: retryAfter === undefined ? 'provider_failed' : 'pending',
            error: redactText(result?.error ?? 'not lifted'),
          };
        }
      } catch (e) {
        refusal = {
          reason: 'provider_failed',
          error:
            e instanceof Deadline
              ? 'provider did not answer in time'
              : errorSummary(e),
        };
      }
    }
  }
  const now = deps.now();
  /** Audit and log of a repeat, when what it says changed. */
  const changed = !repeat || (refusal?.error ?? null) !== cap.error;
  if (repeat && changed && !release) {
    await deps.audit.append({
      actor: auditActor,
      action: 'cap.lift',
      target: projectId,
      dryRun: false,
      details: { capId: cap.id, outcome: refusal?.error ?? 'lifted', actions },
    });
  }
  // Mailed when something new is said of a resource, not when the same is worded otherwise.
  const said = new Set(
    [...(cap.liftNote ?? '').split('\n'), ...saidBefore].map(subjectOf),
  );
  const news =
    !!report && report.split('\n').some(line => !said.has(subjectOf(line)));
  // What holds now; kept when the provider could not be asked.
  const note = answeredNow ? report ?? null : cap.liftNote;
  if (refusal) {
    const { error } = refusal;
    if (changed) {
      deps.logger.warn(`cap of ${projectId} not lifted: ${error}`);
    }
    const pending = refusal.reason === 'pending';
    // Under way or waiting: no attempt is spent, so it is followed until it ends.
    // A good pass: the attempts count the failures since it.
    if (pending) asked.liftAttempts = 0;
    const next = new Date(
      now.getTime() +
        (pending
          ? retryAfter! * 1000
          : retryDelayMs(Math.max(1, asked.liftAttempts!))),
    );
    // Nor does it push the job's next try back.
    const due = again && cap.nextAttemptAt ? cap.nextAttemptAt : null;
    const failed: Cap = {
      ...asked,
      error,
      liftNote: note,
      nextAttemptAt: due && due < next ? due : next,
      updatedAt: now,
    };
    await deps.caps.save(
      failed,
      changed
        ? {
            action: 'lift',
            status: 'failed',
            actor: auditActor,
            actions,
            error,
          }
        : undefined,
    );
    // The job asks no more: said once, whether or not the project is near its next cap.
    if (inForce && !pending && !again && asked.liftAttempts === MAX_ATTEMPTS) {
      await tellFinOps(deps, failed, [
        'the plugin does not ask again by itself: lift again once it is fixed, or have FinOps release the cap.',
        error,
        ...actions,
      ]);
    } else if (news) await tellFinOps(deps, failed, report!.split('\n'));
    return { reason: refusal.reason };
  }
  // Nothing was in force: the provider was asked again, and no hold changes.
  const lifted: Cap = inForce
    ? {
        ...asked,
        status: 'lifted',
        error: null,
        updatedAt: now,
        liftedAt: now,
        liftedBy: actor,
      }
    : { ...asked, error: null, updatedAt: now };
  // What an earlier attempt said goes only when the provider says something else: nothing else proves it wrong.
  if (report) lifted.liftNote = report;
  const offAtRelease =
    release && inForce ? await lastReadOff(deps, cap) : undefined;
  if (offAtRelease) {
    lifted.liftNote = [RELEASED_NOTE, ...offAtRelease].join('\n');
  }
  await deps.caps.save(lifted, {
    action: release ? 'release' : 'lift',
    status: 'lifted',
    actor: auditActor,
    actions,
  });
  // The end of a lift, told when the provider has something to say of it: every line, however many.
  if (inForce && report && (news || report !== cap.liftNote)) {
    await tellFinOps(deps, lifted, report.split('\n'), Infinity);
  }
  if (offAtRelease) {
    await tellFinOps(
      deps,
      lifted,
      [
        'the cap was released: recorded as restored by hand, the provider was not called.',
        ...offAtRelease,
      ],
      Infinity,
    );
  }
  return lifted;
}
