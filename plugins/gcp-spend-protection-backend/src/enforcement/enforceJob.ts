/**
 * Hard-cap enforcement (issue #23, ADR 0003). The `enforce-caps` job re-reads the month-to-date spend from the billing
 * export (never a notification), and for a crossing of `threshold × (1 + margin)` records the cap, then calls the
 * provider. A failed or stale read enforces nothing. A record is written before the call, so a lost answer or a stopped
 * replica leaves a cap that is shown as not confirmed, asked again with the same id, and liftable.
 *
 * Calls for one project run one at a time, across replicas and between the job and a lift (advisory lock).
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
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
  GCP_SPEND_PROTECTION_PLUGIN_ID,
  hardCapAmount,
  monthProgress,
  planCap,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type {
  EnforceCapResult,
  LiftCapResult,
  PreCapState,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { randomUUID } from 'node:crypto';
import { Knex } from 'knex';
import { buildEnforcementQueries, MAX_RESULT_ROWS } from '../billing/queries';
import type { Cap, CapStore } from '../store/CapStore';
import { retryDelayMs } from '../store/OutboxStore';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import { errorSummary } from '../util/errorSummary';
import { shadowWriteKeepingWrites } from '../util/shadowWriteKeepingWrites';
import { availableProvider, ProviderRegistry } from './providers';
import { MAX_PRE_STATE_BYTES } from './webhookProvider';

export const ENFORCE_JOB = 'enforce-caps';
export const ENFORCEMENT_CHECK_KEY = 'enforcement.check';
export const DEFAULT_ENFORCE_CRON = '35 */2 * * *';
export const DEFAULT_MAX_EXPORT_AGE_HOURS = 24;
const DEFAULT_MAX_CAPS_PER_RUN = 5;
const MAX_ATTEMPTS = 5;
const PROVIDER_TIMEOUT_MS = 90_000;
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
    'listPolicies' | 'getPolicy' | 'setState' | 'startJobRun' | 'finishJobRun'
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
}

export type EnforcementSummary =
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string }
  | ({ status: 'succeeded' } & EnforcementCounts);

const lockKey = (projectId: string) =>
  `${GCP_SPEND_PROTECTION_PLUGIN_ID}:cap:${projectId}`;

/** The cap amount of a HARD policy, to four decimals as stored; null for a soft cap or without a margin. */
export const capAmountOf = (policy: ProjectPolicy): number | null =>
  policy.capMode !== 'HARD' || policy.hardCapMarginPct === null
    ? null
    : Math.round(
        hardCapAmount(policy.monthlyThreshold, policy.hardCapMarginPct) * 1e4,
      ) / 1e4;

export const environmentAllowsHardCap = (
  config: SpendProtectionConfig,
  environment: string | null,
): boolean =>
  !!environment &&
  Object.prototype.hasOwnProperty.call(config.environments, environment) &&
  config.environments[environment].allowedCapModes !== 'soft_only';

/** A provider call that never answers must not hold the project for ever. */
async function answered<T>(call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('provider did not answer')),
          PROVIDER_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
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

async function tellFinOps(deps: EnforcementDeps, cap: Cap) {
  if (!deps.recipients.length) return;
  const what = {
    enforced: 'the hard cap was applied',
    unknown: 'the hard cap is not confirmed: check the project, lift if needed',
    failed: 'the hard cap could not be applied',
    dry_run: 'the hard cap would apply; nothing was stopped',
    applying: 'the hard cap is being applied',
    lifted: 'the hard cap was lifted',
  }[cap.status];
  try {
    const sent = await deps.notifications.send({
      to: deps.recipients,
      subject: `Hard cap of ${cap.projectId}`,
      text: `${cap.projectId}: ${what}. Month-to-date spend ${cap.currentSpend} ${cap.currency}, cap ${cap.capAmount} ${cap.currency}, provider ${cap.provider}.`,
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
  };
  // Written before the call: whatever happens next, the plugin knows it asked. A shadow run asks nothing.
  if (!deps.shadowMode) await deps.caps.save(claimed);

  let result: EnforceCapResult | undefined;
  let error: string | null = null;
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
      outcomeOf: r => ({ outcome: r.status }),
      // Shadow mode never gets here.
      write: () =>
        answered(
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
          }),
        ),
    });
    if (written.executed) result = written.result;
  } catch (e) {
    // The provider may have acted before it threw.
    error = errorSummary(e);
    if (deps.shadowMode) throw e;
  }

  let status: Cap['status'];
  if (deps.shadowMode) status = 'dry_run';
  else if (result?.status === 'enforced') status = 'enforced';
  else if (result?.status === 'dry_run') status = 'dry_run';
  // Once in doubt, a later refusal does not say that the first call did nothing.
  else if (result?.status === 'failed' && result.nothingApplied && !inDoubt) {
    status = 'failed';
  } else status = 'unknown';
  const retried = status === 'failed' || status === 'unknown';
  const done: Cap = {
    ...claimed,
    status,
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
  if (previous?.status !== status) await tellFinOps(deps, done);
  return done;
}

export async function runEnforcement(
  deps: EnforcementDeps,
): Promise<EnforcementSummary> {
  const { config, store, logger } = deps;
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
    };
    if (deps.simulatedSpend && !deps.shadowMode) {
      logger.warn(
        `${ENFORCE_JOB}: gcp-core's clients are simulated, nothing is capped on simulated spend`,
      );
      return await finish({ status: 'skipped', reason: 'simulated spend' });
    }
    const { periodKey } = monthProgress(now);
    const max = config.enforcement.maxCapsPerRun ?? DEFAULT_MAX_CAPS_PER_RUN;
    const calls = { made: 0 };
    const errors: string[] = [];
    for (const listed of policies.filter(p => p.capMode === 'HARD')) {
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
            !environmentAllowsHardCap(config, policy.environment) ||
            !row ||
            row.currency !== policy.currency ||
            row.cost < capAmount
          ) {
            return;
          }
          const provider =
            policy.enforcementProvider ?? config.enforcement.defaultProvider;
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
          if (plan.action === 'none') return;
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
        | 'provider_failed';
    };

/**
 * Lifts the cap in force of a project, also a cap not confirmed. The provider is called even in shadow mode: it undoes
 * a write the plugin really made (shadow mode records no cap in force). `release` records the cap as lifted without
 * calling the provider, for a project restored by hand.
 */
export async function liftProjectCap(
  deps: Pick<
    EnforcementDeps,
    'knex' | 'caps' | 'providers' | 'shadowMode' | 'audit' | 'logger' | 'now'
  >,
  options: { projectId: string; actor: string; release?: boolean },
): Promise<LiftOutcome> {
  const { projectId, actor, release } = options;
  const outcome = await withAdvisoryLock(
    deps.knex,
    lockKey(projectId),
    async (): Promise<LiftOutcome> => {
      const cap = capInForce(await deps.caps.list([projectId]));
      if (!cap) return { ok: false, reason: 'not_capped' };
      let actions: string[] = [];
      if (release) {
        await deps.audit.append({
          actor,
          action: 'cap.release',
          target: projectId,
          dryRun: false,
          details: { capId: cap.id, provider: cap.provider },
        });
      } else {
        const provider = availableProvider(deps.providers, cap.provider);
        if (!provider) return { ok: false, reason: 'provider_unavailable' };
        let error: string | undefined;
        try {
          const written = await shadowWriteKeepingWrites<LiftCapResult>({
            shadowMode: false,
            logger: deps.logger,
            action: 'cap.lift',
            target: projectId,
            actor,
            audit: deps.audit,
            details: {
              capId: cap.id,
              provider: cap.provider,
              pluginShadowMode: deps.shadowMode,
            },
            outcomeOf: r => ({ outcome: r.status }),
            write: () =>
              answered(
                provider.liftCap(projectId, actor, {
                  capId: cap.id,
                  preState: cap.preState,
                }),
              ),
          });
          const result = written.executed ? written.result : undefined;
          actions = (result?.actions ?? []).slice(0, 20).map(redactText);
          if (result?.status !== 'lifted') {
            error = redactText(result?.error ?? 'not lifted');
          }
        } catch (e) {
          error = errorSummary(e);
        }
        if (error !== undefined) {
          deps.logger.warn(`cap of ${projectId} not lifted: ${error}`);
          await deps.caps.log(
            cap,
            { action: 'lift', status: 'failed', actor, actions, error },
            deps.now(),
          );
          return { ok: false, reason: 'provider_failed' };
        }
      }
      const now = deps.now();
      const lifted: Cap = {
        ...cap,
        status: 'lifted',
        error: null,
        nextAttemptAt: null,
        updatedAt: now,
        liftedAt: now,
        liftedBy: actor,
      };
      await deps.caps.save(lifted, {
        action: release ? 'release' : 'lift',
        status: 'lifted',
        actor,
        actions,
      });
      return { ok: true, cap: lifted };
    },
  );
  return outcome.acquired ? outcome.result : { ok: false, reason: 'busy' };
}
