/**
 * The `gcp-native-spend-cap` provider (issue #25, ADR 0003). Google enforces a spend cap budget by itself when the gross
 * cost of its one service reaches its amount, and no call pauses a service now
 * (https://docs.cloud.google.com/billing/docs/how-to/budget-api-spend-cap). So the plugin arms the budgets before the
 * crossing and reads their state; `liftCap` sets `spendCap.inputState` to `AWAITING_NEXT_PERIOD`.
 *
 * Rules:
 * - a budget is created or changed only for a project in scope, read now; unknown changes nothing;
 * - what the plugin wants is saved before the call that creates or changes a budget;
 * - a budget somebody changed, lifted or removed is left as it is until the policy is saved again;
 * - a cap no longer wanted is turned back into an alerts-only budget ("To convert a spend cap budget to a regular
 *   budget, specify `spend_cap` in the `update_mask` and omit `spend_cap`", `Budget.spendCap`, discovery document
 *   revision 20261214). Nothing is deleted.
 *
 * Every function runs under the project's enforcement lock.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  AuditLog,
  NotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  billingAccountIdOf,
  budgetAmountIs,
  buildSpendCapBudget,
  capInForce,
  CloudBillingBudget,
  environmentGate,
  EnvironmentGap,
  isSpendCapOf,
  monthProgress,
  providerScope,
  SPEND_CAP_SERVICES,
  spendCapDisplayName,
  spendCapState,
  SpendProtectionConfig,
  toMoney,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { GcpSpendEnforcementProvider } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { randomUUID } from 'node:crypto';
import type { BudgetsClient } from '../budgets/budgetsClient';
import type { Cap, CapStore } from '../store/CapStore';
import type { NativeCap, NativeCapStore } from '../store/NativeCapStore';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import { errorSummary } from '../util/errorSummary';
import { shadowWriteKeepingWrites } from '../util/shadowWriteKeepingWrites';

export const NATIVE_PROVIDER = 'gcp-native-spend-cap';
/** State key of the last reconciliation: why each project is, or is not, armed. */
export const NATIVE_CHECK_KEY = 'enforcement.native';
const ACTOR = 'job:enforce-caps';

type ServiceId = keyof typeof SPEND_CAP_SERVICES;

/** A project as gcp-core's inventory says it now. */
export interface InventoryProject {
  projectId: string;
  environment?: string;
  labels?: Record<string, string>;
  billingAccountId?: string;
  projectNumber?: string;
}

export type NativeReason =
  | 'armed'
  | 'not_armed'
  | 'by_hand'
  | 'lifted'
  | 'not_allowed'
  | 'excluded'
  | 'unknown'
  | 'read_failed'
  | EnvironmentGap;

export interface NativeDeps {
  budgets: BudgetsClient;
  records: NativeCapStore;
  caps: CapStore;
  store: Pick<SpendStore, 'getPolicy'>;
  config: SpendProtectionConfig | undefined;
  /** The plugin's or gcp-core's shadow mode. */
  shadowMode: boolean;
  /** Undefined: not listed. Throws when the inventory cannot be read. */
  lookup: (projectId: string) => Promise<InventoryProject | undefined>;
  /** This installation's label (database secret and base URL). */
  installation: () => Promise<string>;
  audit: AuditLog;
  notifications: NotificationProvider;
  recipients: string[];
  logger: LoggerService;
  now: () => Date;
}

const serviceName = (id: string) =>
  SPEND_CAP_SERVICES[id as ServiceId]?.name ?? id;

const isMissing = (e: unknown) =>
  e instanceof GcpCoreError && e.code === 'NOT_FOUND';

type Wanted =
  | { scope: 'in'; policy: ProjectPolicy; amount: number }
  | { scope: 'out'; reason: NativeReason }
  | { scope: 'unknown'; reason: NativeReason };

/** What the configuration and the project, read now, say of a spend cap. */
function wanted(
  deps: NativeDeps,
  policy: ProjectPolicy | undefined,
  amount: number | null,
  project: InventoryProject | undefined,
): Wanted {
  const config = deps.config;
  // A mistake in `enforcement`, or no configuration: nothing is known of what is wanted.
  if (!config || config.enforcement.problems) {
    return { scope: 'unknown', reason: 'unknown' };
  }
  if (!policy || amount === null) return { scope: 'out', reason: 'not_armed' };
  if (!policy.currency) return { scope: 'unknown', reason: 'unknown' };
  const native = config.enforcement.nativeSpendCap;
  if (
    config.enforcement.defaultProvider !== NATIVE_PROVIDER ||
    !native?.services.length
  ) {
    return { scope: 'out', reason: 'not_allowed' };
  }
  const allowed = providerScope(native, project);
  if (allowed.scope === 'unknown') {
    return { scope: 'unknown', reason: 'environment_unknown' };
  }
  if (allowed.scope === 'out') {
    return { scope: 'out', reason: allowed.reason };
  }
  const gap = environmentGate({
    saved: policy.environment,
    current: project?.environment,
    environments: config.environments,
    policy: {
      monthlyThreshold: policy.monthlyThreshold,
      marginPct: policy.hardCapMarginPct,
      savedByAdmin: policy.savedByAdmin ?? false,
    },
  });
  if (gap === 'environment_unknown') return { scope: 'unknown', reason: gap };
  if (gap) return { scope: 'out', reason: gap };
  return { scope: 'in', policy, amount };
}

/** One write through the shadow boundary. */
async function write<T>(
  deps: NativeDeps,
  shadow: boolean,
  action: string,
  projectId: string,
  details: Record<string, unknown>,
  call: () => Promise<T>,
): Promise<T | undefined> {
  const written = await shadowWriteKeepingWrites<T>({
    shadowMode: shadow,
    logger: deps.logger,
    action,
    target: projectId,
    actor: ACTOR,
    audit: deps.audit,
    details,
    write: call,
  });
  return written.executed ? written.result : undefined;
}

async function read(
  budgets: BudgetsClient,
  name: string,
  listed: CloudBillingBudget[],
): Promise<CloudBillingBudget | undefined> {
  const found = listed.find(b => b.name === name);
  if (found) return found;
  try {
    return await budgets.get(name);
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

interface Arming {
  /** Whether this run may still arm or amend a project (`maxCapsPerRun`). */
  take(): boolean;
}

export interface ReconcileResult {
  reason: NativeReason;
  /** Services Google has paused. */
  enforced: string[];
  deferred: boolean;
}

/**
 * Brings the spend caps of one project in line with what is wanted, and records what Google says of them.
 * `observe`: read only.
 */
export async function reconcileProject(
  deps: NativeDeps,
  projectId: string,
  options: {
    capAmount: (policy: ProjectPolicy) => number | null;
    arming?: Arming;
    observe?: boolean;
  },
): Promise<ReconcileResult> {
  const policy = await deps.store.getPolicy(projectId);
  const amount = policy ? options.capAmount(policy) : null;
  const rows = await deps.records.list(projectId);
  let project: InventoryProject | undefined;
  let inventoryRead = true;
  try {
    project = await deps.lookup(projectId);
  } catch (e) {
    inventoryRead = false;
    deps.logger.warn(
      `spend caps of ${projectId}: gcp-core inventory not read: ${errorSummary(
        e,
      )}`,
    );
  }
  let target = wanted(deps, policy, amount, project);
  if (!inventoryRead && target.scope !== 'out') {
    target = { scope: 'unknown', reason: 'environment_unknown' };
  }
  const nothing = { enforced: [], deferred: false };
  // Nothing armed and nothing to arm: no call.
  if (target.scope !== 'in' && !rows.length) {
    return { reason: target.reason, ...nothing };
  }
  const account = billingAccountIdOf(
    project?.billingAccountId ?? deps.config?.billingAccountId ?? '',
  );
  if (target.scope === 'in' && !account) {
    target = { scope: 'unknown', reason: 'unknown' };
  }
  let listed: CloudBillingBudget[] = [];
  const current = new Map<string, CloudBillingBudget | undefined>();
  try {
    const accounts = new Set(rows.map(r => r.billingAccountId));
    if (account && target.scope === 'in') accounts.add(account);
    for (const id of accounts) {
      listed = listed.concat(
        await deps.budgets.listForScope(id, `projects/${projectId}`),
      );
    }
    for (const row of rows) {
      if (row.budgetName) {
        current.set(
          row.serviceId,
          await read(deps.budgets, row.budgetName, listed),
        );
      }
    }
  } catch (e) {
    deps.logger.error(
      `spend caps of ${projectId} not read, nothing changed: ${errorSummary(e)}`,
    );
    return { reason: 'read_failed', ...nothing };
  }

  const now = deps.now();
  const installation = await deps.installation();
  const nameOf = (serviceId: string) =>
    spendCapDisplayName(installation, serviceId as ServiceId, projectId);
  /** A budget whose creation was not answered: ours by its name, its filter and its amount. */
  const lost = (row: NativeCap) =>
    listed.find(
      b =>
        b.displayName === nameOf(row.serviceId) &&
        isSpendCapOf(b, {
          projectId,
          projectNumber: project?.projectNumber,
          serviceId: row.serviceId,
        }) &&
        budgetAmountIs(b, row.amount),
    );
  const byService = new Map(rows.map(r => [r.serviceId, r]));
  const save = async (row: NativeCap) => {
    byService.set(row.serviceId, row);
    await deps.records.save(row);
  };
  for (const row of rows) {
    if (row.state !== 'creating' || row.budgetName) continue;
    const found = lost(row);
    if (found) {
      current.set(row.serviceId, found);
      await save({ ...row, budgetName: found.name!, state: 'armed' });
    }
  }

  /** Turns a cap the plugin no longer wants into an alerts-only budget. A paused service stays until lifted. */
  const disarm = async (row: NativeCap) => {
    if (row.state === 'disarmed' || row.state === 'by_hand') return;
    const budget = current.get(row.serviceId);
    if (budget && spendCapState(budget) === 'ENFORCED') return;
    if (budget?.spendCap) {
      // Undoes a write of the plugin: made in shadow mode too, as a lift is.
      await write(
        deps,
        false,
        'cap.native.disarm',
        projectId,
        { serviceId: row.serviceId, budget: row.budgetName },
        () =>
          deps.budgets.patch({ name: budget.name!, etag: budget.etag }, [
            'spendCap',
          ]),
      );
      current.set(row.serviceId, { ...budget, spendCap: undefined });
    }
    await save({ ...row, state: 'disarmed', updatedAt: now });
  };

  let deferred = false;
  const arm = async (serviceId: ServiceId, cap: number, currency: string) => {
    let row = byService.get(serviceId);
    const budget = current.get(serviceId);
    const saved = target.scope === 'in' ? target.policy.updatedAt : now;
    if (row && row.billingAccountId !== account) {
      await disarm(row);
      // Still paused on the old account: its name is kept until it is lifted.
      if (budget && spendCapState(budget) === 'ENFORCED') return;
      current.delete(serviceId);
      row = undefined;
    }
    if (row?.state === 'by_hand' && saved <= row.updatedAt) return;
    const live = row && row.state === 'armed';
    if (row && live && row.budgetName) {
      const state = budget && spendCapState(budget);
      const byHand =
        !budget ||
        !state ||
        !isSpendCapOf(budget, {
          projectId,
          projectNumber: project?.projectNumber,
          serviceId,
        }) ||
        !budgetAmountIs(budget, row.amount);
      if (byHand) {
        deps.logger.warn(
          `spend cap of ${projectId} for ${serviceName(
            serviceId,
          )} was changed or removed outside the plugin: left as it is; save the policy again to arm it`,
        );
        await save({ ...row, state: 'by_hand', updatedAt: now });
        return;
      }
    }
    const money = toMoney(cap, currency);
    const ofThis =
      !!budget &&
      isSpendCapOf(budget, {
        projectId,
        projectNumber: project?.projectNumber,
        serviceId,
      });
    const existing = row && ofThis ? current.get(serviceId) : undefined;
    if (existing && row && row.state !== 'disarmed') {
      const state = spendCapState(existing);
      // An enforced budget cannot be edited; a lifted one is armed again only by a higher amount.
      if (state === 'ENFORCED') return;
      if (budgetAmountIs(existing, cap)) {
        if (row.state !== 'armed') {
          await save({ ...row, amount: cap, state: 'armed', updatedAt: now });
        }
        return;
      }
      if (state === 'AWAITING_NEXT_PERIOD' && cap <= row.amount) return;
      if (options.arming && !options.arming.take()) {
        deferred = true;
        return;
      }
      // Saved first: a lost answer leaves a row whose amount is not the budget's, read again.
      await save({ ...row, amount: cap, state: 'creating', updatedAt: now });
      await write(
        deps,
        false,
        'cap.native.amend',
        projectId,
        { serviceId, budget: existing.name, amount: cap },
        () =>
          deps.budgets.patch(
            {
              name: existing.name!,
              etag: existing.etag,
              amount: { specifiedAmount: money },
              spendCap: { inputState: 'CONFIGURED' },
            },
            ['amount.specifiedAmount', 'spendCap.inputState'],
          ),
      );
      await save({ ...row, amount: cap, state: 'armed', updatedAt: now });
      current.set(serviceId, {
        ...existing,
        amount: { specifiedAmount: money },
        spendCap: { outputState: 'CONFIGURED' },
      });
      return;
    }
    if (!deps.shadowMode && options.arming && !options.arming.take()) {
      deferred = true;
      return;
    }
    const next: NativeCap = {
      projectId,
      serviceId,
      billingAccountId: account!,
      budgetName: null,
      amount: cap,
      currency,
      state: deps.shadowMode ? 'dry_run' : 'creating',
      outputState: null,
      checkedAt: null,
      updatedAt: now,
    };
    // Shadow mode says once what it would create.
    if (
      deps.shadowMode &&
      row?.state === 'dry_run' &&
      row.amount === cap &&
      row.billingAccountId === account
    ) {
      return;
    }
    await save(next);
    const created = await write(
      deps,
      deps.shadowMode,
      'cap.native.arm',
      projectId,
      { serviceId, amount: cap, currency },
      () =>
        deps.budgets.create(
          account!,
          buildSpendCapBudget({
            displayName: nameOf(serviceId),
            projectId,
            serviceId,
            amount: cap,
            currency,
          }),
        ),
    );
    if (created) {
      await save({ ...next, budgetName: created.name!, state: 'armed' });
      current.set(serviceId, created);
    }
  };

  let failed = false;
  if (!options.observe && target.scope !== 'unknown') {
    const services: ServiceId[] =
      target.scope === 'in'
        ? deps.config!.enforcement.nativeSpendCap!.services
        : [];
    for (const serviceId of services) {
      try {
        const { policy: p, amount: cap } = target as Extract<
          Wanted,
          { scope: 'in' }
        >;
        // Shadow mode: nothing is created, and what is armed is disarmed.
        const row = byService.get(serviceId);
        if (deps.shadowMode && row && row.state !== 'dry_run') {
          await disarm(row);
          continue;
        }
        await arm(serviceId, cap, p.currency!);
      } catch (e) {
        failed = true;
        deps.logger.error(
          `spend cap of ${projectId} for ${serviceName(
            serviceId,
          )}: ${errorSummary(e)}`,
        );
      }
    }
    for (const row of [...byService.values()]) {
      if (services.includes(row.serviceId as ServiceId)) continue;
      try {
        await disarm(row);
      } catch (e) {
        failed = true;
        deps.logger.error(
          `spend cap of ${projectId} for ${serviceName(
            row.serviceId,
          )} not disarmed: ${errorSummary(e)}`,
        );
      }
    }
  }

  // What Google says now, of every budget the plugin holds that is still a spend cap.
  const enforced: string[] = [];
  let lifted = false;
  for (const row of byService.values()) {
    const budget = current.get(row.serviceId);
    const state = budget ? spendCapState(budget) : undefined;
    if (state === 'ENFORCED') enforced.push(row.serviceId);
    if (state === 'AWAITING_NEXT_PERIOD') lifted = true;
    if (row.budgetName) {
      await save({ ...row, outputState: state ?? null, checkedAt: now });
    }
  }
  if (!failed) {
    await recordEnforced(deps, projectId, policy, [...byService.values()], {
      enforced,
    });
  }

  let reason: NativeReason;
  const services =
    deps.config?.enforcement.nativeSpendCap?.services ?? ([] as ServiceId[]);
  if (target.scope !== 'in') reason = target.reason;
  else if (services.some(s => byService.get(s)?.state === 'by_hand')) {
    reason = 'by_hand';
  } else if (
    failed ||
    !services.every(s => {
      const row = byService.get(s);
      return (
        row?.state === 'armed' &&
        !!current.get(s)?.spendCap &&
        row.amount === target.amount
      );
    })
  ) {
    // A lifted cap left at a higher amount reads as lifted.
    reason = lifted ? 'lifted' : 'not_armed';
  } else reason = lifted ? 'lifted' : 'armed';
  return { reason, enforced, deferred };
}

/** The cap record follows what Google says: a paused service is a cap in force, none paused ends it. */
async function recordEnforced(
  deps: NativeDeps,
  projectId: string,
  policy: ProjectPolicy | undefined,
  rows: NativeCap[],
  observed: { enforced: string[] },
): Promise<void> {
  const records = await deps.caps.list([projectId]);
  const held = capInForce(records);
  const now = deps.now();
  const { enforced } = observed;
  if (held && held.provider !== NATIVE_PROVIDER) {
    if (enforced.length) {
      deps.logger.error(
        `${projectId}: Google paused ${enforced
          .map(serviceName)
          .join(', ')} while a cap of ${
          held.provider
        } holds the project: lift it first`,
      );
    }
    return;
  }
  const state = {
    services: rows
      .filter(r => enforced.includes(r.serviceId))
      .map(r => ({ serviceId: r.serviceId, budget: r.budgetName })),
  };
  const actions = enforced.map(s => `${serviceName(s)}: paused by Google`);
  if (!enforced.length) {
    if (!held) return;
    await deps.caps.save(
      {
        ...held,
        status: 'lifted',
        error: null,
        liftedAt: now,
        liftedBy: held.liftRequestedBy ?? ACTOR,
        updatedAt: now,
      },
      {
        action: 'release',
        status: 'lifted',
        actor: ACTOR,
        actions: ['no spend cap of the project is enforced anymore'],
      },
    );
    return;
  }
  if (held) {
    // A lift asked and not confirmed is asked again by the job.
    if (held.liftRequestedAt) return;
    if (JSON.stringify(held.preState) === JSON.stringify(state)) return;
    await deps.caps.save(
      { ...held, preState: state, updatedAt: now },
      { action: 'enforce', status: 'enforced', actor: ACTOR, actions },
    );
    return;
  }
  const amount = rows.find(r => enforced.includes(r.serviceId))!.amount;
  const cap: Cap = {
    id: randomUUID(),
    projectId,
    periodKey: monthProgress(now).periodKey,
    capAmount: amount,
    monthlyThreshold: policy?.monthlyThreshold ?? amount,
    marginPct: policy?.hardCapMarginPct ?? 0,
    // Google compares the gross cost of one service, which the Budgets API does not give.
    currentSpend: 0,
    currency: rows[0].currency,
    provider: NATIVE_PROVIDER,
    status: 'enforced',
    shadow: false,
    attempts: 1,
    nextAttemptAt: null,
    preState: state,
    error: null,
    createdAt: now,
    updatedAt: now,
    liftedAt: null,
    liftedBy: null,
  };
  await deps.caps.save(cap, {
    action: 'enforce',
    status: 'enforced',
    actor: ACTOR,
    actions,
  });
  await deps.audit.append({
    actor: ACTOR,
    action: 'cap.enforce',
    target: projectId,
    dryRun: false,
    details: { capId: cap.id, outcome: 'enforced_by_google', ...state },
  });
  if (!deps.recipients.length) return;
  try {
    await deps.notifications.send({
      to: deps.recipients,
      subject: `Hard cap of ${projectId}`,
      text: `${projectId}: Google spend cap reached, ${enforced
        .map(serviceName)
        .join(', ')} paused. Cap ${cap.capAmount} ${
        cap.currency
      } of gross cost per service, provider ${NATIVE_PROVIDER}.`,
      topic: 'spend.cap',
      severity: 'normal',
    });
  } catch (e) {
    deps.logger.warn(
      `${projectId}: cap notification not sent: ${errorSummary(e)}`,
    );
  }
}

/** Why the provider cannot be used; undefined when it can. */
export function nativeProblem(
  config: SpendProtectionConfig | undefined,
): string | undefined {
  const native = config?.enforcement.nativeSpendCap;
  if (!native?.services.length) {
    return 'enforcement.nativeSpendCap.services is empty';
  }
  return native.environments.length || native.projects.length
    ? undefined
    : 'enforcement.nativeSpendCap allows no environment and no project';
}

/**
 * The provider. `enforceCap` pauses nothing: Google does, on its own, for a budget armed by `reconcileProject`.
 * `liftCap` lifts the enforced caps of the project; caps not reached stay armed. It carries no `problem`: a
 * configuration that arms nothing must still lift what is paused.
 */
export function createNativeSpendCapProvider(deps: {
  budgets: BudgetsClient;
  records: NativeCapStore;
}): GcpSpendEnforcementProvider {
  return {
    id: NATIVE_PROVIDER,
    reversible: true,
    async enforceCap() {
      return {
        status: 'failed',
        nothingApplied: true,
        actions: [],
        error: 'Google enforces a spend cap itself; no call pauses a service',
      };
    },
    async liftCap(projectId, _actor, { preState, signal }) {
      const budgets = new Map<string, string>();
      for (const row of await deps.records.list(projectId)) {
        if (row.budgetName) budgets.set(row.budgetName, row.serviceId);
      }
      const kept = preState as
        | { services?: Array<{ serviceId: string; budget: string | null }> }
        | undefined;
      for (const s of kept?.services ?? []) {
        if (s.budget) budgets.set(s.budget, s.serviceId);
      }
      const actions: string[] = [];
      const errors: string[] = [];
      for (const [name, serviceId] of budgets) {
        const service = serviceName(serviceId);
        if (signal.aborted) {
          errors.push(`${service}: not asked, out of time`);
          continue;
        }
        try {
          const budget = await read(deps.budgets, name, []);
          const state = budget && spendCapState(budget);
          if (state === 'CONFIGURED') {
            actions.push(`${service}: not reached, still armed`);
          }
          if (state !== 'ENFORCED') continue;
          await deps.budgets.patch(
            {
              name,
              etag: budget!.etag,
              spendCap: { inputState: 'AWAITING_NEXT_PERIOD' },
            },
            ['spendCap.inputState'],
          );
          const after = await read(deps.budgets, name, []);
          if (after && spendCapState(after) === 'ENFORCED') {
            errors.push(`${service}: the lift is not confirmed yet`);
          } else {
            actions.push(
              `${service}: lifted until the next month (up to one hour to resume)`,
            );
          }
        } catch (e) {
          errors.push(`${service}: ${errorSummary(e)}`);
        }
      }
      return errors.length
        ? { status: 'failed', actions, error: errors.join('; ') }
        : { status: 'lifted', actions };
    },
  };
}
