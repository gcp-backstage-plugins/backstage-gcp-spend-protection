/**
 * The `gcp-native-spend-cap` provider (issue #25, ADR 0003). Google enforces a spend cap budget by itself when the gross
 * cost of its one service reaches its amount, and no call pauses a service now
 * (https://docs.cloud.google.com/billing/docs/how-to/budget-api-spend-cap). So the plugin arms the budgets before the
 * crossing and reads their state; `liftCap` sets `spendCap.inputState` to `AWAITING_NEXT_PERIOD`.
 *
 * Rules:
 * - a budget is created or changed only for a project in scope, read now; unknown changes nothing;
 * - what the plugin wants is saved before the call that creates or changes a budget;
 * - a lift holds for the month of the cap and the month of the lift, until the cap amount is raised, whatever happens
 *   in between;
 * - while the policy asks for a cap, an amount changed by hand in Google is kept and shown; it is written back only by a
 *   save that changes the amount or by the restore action. A budget removed or converted by hand likewise;
 * - a cap no longer wanted, changed by hand or not, is turned back into an alerts-only budget ("To convert a spend cap budget to a regular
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
  billingMonth,
  budgetAmountIs,
  buildSpendCapBudget,
  capInForce,
  CloudBillingBudget,
  environmentGate,
  EnvironmentGap,
  isSpendCapOf,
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

/**
 * Google pauses at this amount: never below what was asked, never zero, rounded up to the smallest unit of the
 * currency (none for the yen), at most the cent.
 */
export const armedAmount = (capAmount: number, currency?: string | null) => {
  const digits = currency
    ? new Intl.NumberFormat('en', {
        style: 'currency',
        currency,
      }).resolvedOptions().maximumFractionDigits ?? 2
    : 2;
  const unit = 10 ** Math.min(digits, 2);
  return Math.max(
    1,
    Math.ceil(Math.round(capAmount * unit * 100) / 100) / unit,
  );
};

/** How long a refused creation waits before it is asked again, unless the policy is saved. */
const REFUSED_RETRY_MS = 24 * 3_600_000;

/** Reconciliations that do not find a budget whose creation was not answered, before it is created again. */
const LOST_RUNS = 3;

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

/** A refusal: Google changed nothing. */
const isRefusal = (e: unknown) =>
  e instanceof GcpCoreError &&
  ['FORBIDDEN', 'NOT_FOUND', 'INVALID_REQUEST', 'CONFLICT'].includes(e.code);

const googleAmountOf = (budget: CloudBillingBudget) => {
  const money = budget.amount?.specifiedAmount;
  return money
    ? Number(money.units ?? 0) + (money.nanos ?? 0) / 1e9
    : null;
};

/** Whether a cap may still be armed at Google: only what was read, or written, as disarmed is not. */
export const mayBeArmed = (row: NativeCap) =>
  !['disarmed', 'dry_run', 'refused'].includes(row.state) &&
  !(row.budgetName && row.checkedAt && row.outputState === null);

/**
 * A lift seen in Google that was not recorded yet: what to keep of it, once. Its month is the one the budget was last
 * read in before it: Google ends a pause with its month and may be late to say so, so a pause seen lifted just after
 * midnight was lifted, or paused, before it.
 */
const liftSeen = (
  row: NativeCap,
  budget: CloudBillingBudget | undefined,
  now: Date,
): Partial<NativeCap> | undefined => {
  if (!budget || spendCapState(budget) !== 'AWAITING_NEXT_PERIOD') {
    return undefined;
  }
  if (row.pauseLifted) return undefined;
  const period = billingMonth(row.checkedAt ?? now);
  return {
    pauseLifted: true,
    liftAmount: Math.max(row.amount, googleAmountOf(budget) ?? 0),
    liftPeriod: period,
  };
};

/** Whether a lift of this billing month still holds the service at this amount. */
export const held = (row: NativeCap | undefined, amount: number, period: string) =>
  !!row &&
  row.liftAmount !== null &&
  row.liftAmount !== undefined &&
  amount <= row.liftAmount &&
  row.liftPeriod === period;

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
  inventoryRead: boolean,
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
  if (!inventoryRead) {
    return { scope: 'unknown', reason: 'environment_unknown' };
  }
  // Gone from the inventory, which was read: what is armed for it is disarmed.
  if (!project) return { scope: 'out', reason: 'environment_unknown' };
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
  return { scope: 'in', policy, amount: armedAmount(amount, policy.currency) };
}

/** One write through the shadow boundary. */
async function write<T>(
  deps: Omit<NativeDeps, 'audit'> & { audit?: AuditLog },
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

async function mail(deps: NativeDeps, projectId: string, text: string) {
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

interface Arming {
  /** Whether this run may still arm or amend one more project (`maxCapsPerRun`). */
  full(): boolean;
  /** Counted once per project, and only for a write that succeeded. */
  used(): void;
}

export interface ReconcileResult {
  reason: NativeReason;
  /** Services Google has paused. */
  enforced: string[];
  deferred: boolean;
  /** Services not wanted anymore that are not proven disarmed. */
  stillArmed: string[];
}

/**
 * Brings the spend caps of one project in line with what is wanted, and records what Google says of them.
 * `observe`: read only. `restore`: write Backstage's amounts back over changes made by hand.
 */
export async function reconcileProject(
  deps: NativeDeps,
  projectId: string,
  options: {
    capAmount: (policy: ProjectPolicy) => number | null;
    arming?: Arming;
    observe?: boolean;
    restore?: boolean;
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
  let target = wanted(deps, policy, amount, project, inventoryRead);
  const nothing = { enforced: [], deferred: false };
  // Nothing armed and nothing to arm: no call.
  if (target.scope !== 'in' && !rows.length) {
    return { reason: target.reason, ...nothing, stillArmed: [] };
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
      try {
        listed = listed.concat(
          await deps.budgets.listForScope(id, `projects/${projectId}`),
        );
      } catch (e) {
        // A project that is gone may not list: its budgets are still read by name.
        if (!inventoryRead || project) throw e;
      }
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
    return {
      reason: 'read_failed',
      ...nothing,
      stillArmed:
        target.scope === 'out'
          ? rows.filter(mayBeArmed).map(r => r.serviceId)
          : [],
    };
  }

  const now = deps.now();
  const periodKey = billingMonth(now);
  const installation = await deps.installation();
  /** The marker of the plugin's budget of a service: found again at each run. */
  const nameOf = (serviceId: string) =>
    spendCapDisplayName(installation, serviceId as ServiceId, projectId);
  /**
   * Whether the budget is a spend cap of this project and service. A budget filtering on a number the inventory does
   * not give cannot be judged, unless the listing scoped to the project holds it.
   */
  const ofThis = (
    budget: CloudBillingBudget,
    serviceId: string,
  ): 'yes' | 'no' | 'unknown' => {
    const target_ = { projectId, serviceId };
    const projects = budget.budgetFilter?.projects ?? [];
    const scoped =
      projects.length === 1 && listed.some(b => b.name === budget.name)
        ? projects[0].slice('projects/'.length)
        : project?.projectNumber;
    if (isSpendCapOf(budget, { ...target_, projectNumber: scoped })) {
      return 'yes';
    }
    return !project?.projectNumber && /^projects\/\d+$/.test(projects[0] ?? '')
      ? 'unknown'
      : 'no';
  };
  const marked = (serviceId: string) =>
    listed.filter(
      b =>
        b.displayName === nameOf(serviceId) &&
        ofThis(b, serviceId) === 'yes',
    );

  const byService = new Map(rows.map(r => [r.serviceId, r]));
  const save = async (row: NativeCap) => {
    byService.set(row.serviceId, row);
    await deps.records.save(row);
  };
  for (const row of rows) {
    if (row.state !== 'creating' || row.budgetName) continue;
    const found = marked(row.serviceId)[0];
    if (found) {
      current.set(row.serviceId, found);
      await save({
        ...row,
        budgetName: found.name!,
        state: 'armed',
        lostRuns: 0,
      });
    }
  }

  /** Turns one budget into an alerts-only one. A paused service stays until lifted. */
  const disarmBudget = async (
    serviceId: string,
    budget: CloudBillingBudget,
  ): Promise<boolean> => {
    if (spendCapState(budget) === 'ENFORCED') return false;
    // Undoes a write of the plugin: made in shadow mode too, as a lift is.
    await write(
      deps,
      false,
      'cap.native.disarm',
      projectId,
      { serviceId, budget: budget.name },
      () =>
        deps.budgets.patch({ name: budget.name!, etag: budget.etag }, [
          'spendCap',
        ]),
    );
    return true;
  };

  const disarm = async (row: NativeCap) => {
    if (row.state === 'disarmed' || row.state === 'refused') return;
    if (row.state === 'dry_run') return;
    const budget = current.get(row.serviceId);
    if (!row.budgetName) {
      // Its creation was not answered and it is not listed yet: not proven absent before a few runs.
      const lostRuns = (row.lostRuns ?? 0) + 1;
      await save({
        ...row,
        lostRuns,
        state: lostRuns >= LOST_RUNS ? 'disarmed' : row.state,
      });
      return;
    }
    // Lifted in Google: that must survive the conversion, which leaves no trace of it.
    const lifted = liftSeen(row, budget, now);
    if (lifted) await auditConsoleLift(deps, projectId, row, lifted);
    if (budget?.spendCap) {
      if (!(await disarmBudget(row.serviceId, budget))) return;
      current.set(row.serviceId, { ...budget, spendCap: undefined });
    }
    await save({
      ...row,
      ...lifted,
      state: 'disarmed',
      outputState: null,
      googleAmount: null,
      checkedAt: now,
      updatedAt: now,
    });
  };

  let deferred = false;
  const roomFor = () => {
    if (!options.arming?.full()) return true;
    deferred = true;
    return false;
  };
  const arm = async (serviceId: ServiceId, cap: number, currency: string) => {
    let row = byService.get(serviceId);
    let budget = current.get(serviceId);
    // Refused: asked again after a while, or once the policy is saved again.
    if (
      row?.state === 'refused' &&
      row.amount === cap &&
      row.billingAccountId === account &&
      target.scope === 'in' &&
      target.policy.updatedAt <= row.updatedAt &&
      now.getTime() - row.updatedAt.getTime() < REFUSED_RETRY_MS
    ) {
      return;
    }
    if (row && row.billingAccountId !== account) {
      await disarm(row);
      // Still paused on the old account: its name is kept until it is lifted.
      if (budget && spendCapState(budget) === 'ENFORCED') return;
      current.delete(serviceId);
      budget = undefined;
      row = byService.get(serviceId);
      row = row && { ...row, budgetName: null, state: 'disarmed' };
    }
    if (row?.budgetName && ['armed', 'by_hand', 'creating'].includes(row.state)) {
      const verdict = budget?.spendCap ? ofThis(budget, serviceId) : 'no';
      if (verdict === 'unknown') return;
      const changed = verdict === 'no' || !budgetAmountIs(budget!, row.amount);
      if (row.state === 'by_hand' || (row.state === 'armed' && changed)) {
        // Kept as somebody made it, unless a save changed the amount or the restore action asks.
        if (!options.restore && cap === row.amount) {
          if (row.state !== 'by_hand') {
            deps.logger.warn(
              `spend cap of ${projectId} for ${serviceName(
                serviceId,
              )} was changed or removed outside the plugin: left as it is until restored`,
            );
            await save({ ...row, state: 'by_hand', updatedAt: now });
          }
          return;
        }
      }
    }
    const ours =
      !!budget?.spendCap &&
      row?.state !== 'disarmed' &&
      ofThis(budget, serviceId) === 'yes';
    if (row && budget && ours) {
      const state = spendCapState(budget);
      // An enforced budget cannot be edited; a lifted one is armed again only by a higher amount.
      if (state === 'ENFORCED') return;
      if (budgetAmountIs(budget, cap)) {
        if (row.state !== 'armed' || row.amount !== cap) {
          await save({ ...row, amount: cap, state: 'armed', updatedAt: now });
        }
        return;
      }
      if (state === 'AWAITING_NEXT_PERIOD' && cap <= row.amount) return;
      if (!roomFor()) return;
      const money = toMoney(cap, currency);
      // Saved first: a lost answer leaves a row the next run reads again.
      await save({ ...row, amount: cap, state: 'creating', updatedAt: now });
      await write(
        deps,
        false,
        'cap.native.amend',
        projectId,
        { serviceId, budget: budget.name, amount: cap },
        () =>
          deps.budgets.patch(
            {
              name: budget!.name!,
              etag: budget!.etag,
              amount: { specifiedAmount: money },
              spendCap: { inputState: 'CONFIGURED' },
            },
            ['amount.specifiedAmount', 'spendCap.inputState'],
          ),
      );
      options.arming?.used();
      await save({ ...row, amount: cap, state: 'armed', updatedAt: now });
      current.set(serviceId, {
        ...budget,
        amount: { specifiedAmount: money },
        spendCap: { outputState: 'CONFIGURED' },
      });
      return;
    }
    // Its creation was not answered: it may still appear, so no second one for a few runs.
    if (row?.state === 'creating' && !row.budgetName) {
      const lostRuns = (row.lostRuns ?? 0) + 1;
      if (lostRuns < LOST_RUNS) {
        await save({ ...row, lostRuns });
        return;
      }
    }
    if (!deps.shadowMode && !roomFor()) return;
    // A budget of ours that somebody scoped elsewhere is disarmed before another is made.
    if (budget?.spendCap && row?.state !== 'disarmed') {
      if (!(await disarmBudget(serviceId, budget))) return;
      current.delete(serviceId);
    }
    const next: NativeCap = {
      ...row,
      projectId,
      serviceId,
      billingAccountId: account!,
      budgetName: null,
      amount: cap,
      currency,
      state: deps.shadowMode ? 'dry_run' : 'creating',
      outputState: null,
      googleAmount: null,
      checkedAt: null,
      lostRuns: 0,
      updatedAt: now,
    };
    // Shadow mode says once what it would create.
    if (deps.shadowMode && row?.state === 'dry_run' && row.amount === cap) {
      return;
    }
    /** The same creation was refused last time: a repeat of the same refusal is not written again. */
    const repeat =
      row?.state === 'refused' &&
      row.amount === cap &&
      row.billingAccountId === account;
    await save(next);
    let created: CloudBillingBudget | undefined;
    const details = { serviceId, amount: cap, currency };
    const auditArm = (outcome: string) =>
      deps.audit.append({
        actor: ACTOR,
        action: 'cap.native.arm',
        target: projectId,
        dryRun: false,
        details: { ...details, outcome },
      });
    try {
      created = await write(
        repeat ? { ...deps, audit: undefined } : deps,
        deps.shadowMode,
        'cap.native.arm',
        projectId,
        details,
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
      // Not written by the call: a repeat that succeeds has its row.
      if (repeat && created) await auditArm('executed');
    } catch (e) {
      const refusal = isRefusal(e) ? (e as GcpCoreError).code : undefined;
      if (refusal) await save({ ...next, state: 'refused', refusal });
      if (repeat && refusal !== row!.refusal) await auditArm('failed');
      throw e;
    }
    if (created) {
      options.arming?.used();
      await save({ ...next, budgetName: created.name!, state: 'armed' });
      current.set(serviceId, created);
    }
  };

  const configured: ServiceId[] =
    deps.config?.enforcement.nativeSpendCap?.services ?? [];
  const services: ServiceId[] = target.scope === 'in' ? configured : [];
  const records = await deps.caps.list([projectId]);
  /** A lift of a cap of another provider holds the whole project (`planCap`'s rule). */
  const heldByOther = (cap: number) =>
    records.some(
      r =>
        r.status === 'lifted' &&
        r.provider !== NATIVE_PROVIDER &&
        (r.periodKey === periodKey ||
          (!!r.liftedAt && billingMonth(r.liftedAt) === periodKey)) &&
        Math.max(r.capAmount, r.heldUpTo ?? 0) >= cap,
    );
  const isHeld = (serviceId: string) =>
    target.scope === 'in' &&
    (held(byService.get(serviceId), target.amount, periodKey) ||
      heldByOther(target.amount));

  let failed = false;
  const each = async (serviceId: string, task: () => Promise<void>) => {
    try {
      await task();
    } catch (e) {
      failed = true;
      deps.logger.error(
        `spend cap of ${projectId} for ${serviceName(serviceId)}: ${errorSummary(
          e,
        )}`,
      );
    }
  };
  /** Budgets with our marker beside the one the plugin holds: a creation that was listed late. */
  const extras = new Set<string>();
  if (!options.observe && target.scope !== 'unknown') {
    for (const serviceId of new Set<string>([...services, ...byService.keys()])) {
      for (const extra of marked(serviceId)) {
        if (extra.name === byService.get(serviceId)?.budgetName) continue;
        extras.add(serviceId);
        await each(serviceId, async () => {
          if (await disarmBudget(serviceId, extra)) extras.delete(serviceId);
        });
      }
      await each(serviceId, async () => {
        const row = byService.get(serviceId);
        if (!services.includes(serviceId as ServiceId)) {
          if (row) await disarm(row);
          return;
        }
        const { policy: p, amount: cap } = target as Extract<
          Wanted,
          { scope: 'in' }
        >;
        // Shadow mode: nothing is created, and what is armed is disarmed.
        if (deps.shadowMode && row && row.state !== 'dry_run') {
          await disarm(row);
          return;
        }
        if (isHeld(serviceId)) {
          // What would pause it again is disarmed; a lifted or a paused one is as Google keeps it.
          const budget = current.get(serviceId);
          if (row && budget && spendCapState(budget) === 'CONFIGURED') {
            await disarm(row);
          }
          return;
        }
        await arm(serviceId as ServiceId, cap, p.currency!);
      });
    }
  }

  // What Google says now, of every budget of the plugin: those it holds, and any other with its marker.
  const enforced: Paused[] = [];
  const paused: string[] = [];
  const before = capInForce(await deps.caps.list([projectId]))?.preState as
    | { services?: Array<{ budget: string | null }> }
    | undefined;
  for (const serviceId of Object.keys(SPEND_CAP_SERVICES)) {
    for (const extra of marked(serviceId)) {
      if (extra.name === byService.get(serviceId)?.budgetName) continue;
      if (spendCapState(extra) !== 'ENFORCED') continue;
      enforced.push({
        serviceId,
        budget: extra.name!,
        amount: googleAmountOf(extra) ?? 0,
        currency: extra.amount.specifiedAmount?.currencyCode,
      });
      if (!before?.services?.some(s => s.budget === extra.name)) {
        paused.push(serviceId);
      }
    }
  }
  for (const row of [...byService.values()]) {
    if (!row.budgetName) continue;
    const budget = current.get(row.serviceId);
    const state = budget ? spendCapState(budget) : undefined;
    const inGoogle = budget ? googleAmountOf(budget) : null;
    if (state === 'ENFORCED') {
      enforced.push({
        serviceId: row.serviceId,
        budget: row.budgetName,
        // The amount really in force, one raised by hand included.
        amount: inGoogle ?? row.amount,
        currency: row.currency,
      });
      if (row.outputState !== 'ENFORCED') paused.push(row.serviceId);
    }
    // Lifted in Google by somebody: a lift like another, recorded when the state changes.
    const liftedThere = liftSeen(row, budget, now);
    if (liftedThere) {
      await auditConsoleLift(deps, projectId, row, liftedThere);
    }
    // Armed again, or paused anew after a lift: the next lift is another one.
    const newPause =
      state === 'CONFIGURED' ||
      (state === 'ENFORCED' && row.outputState === 'AWAITING_NEXT_PERIOD');
    await save({
      ...row,
      ...(newPause ? { pauseLifted: false } : {}),
      outputState: state ?? null,
      googleAmount: budget?.spendCap ? googleAmountOf(budget) : null,
      checkedAt: now,
      ...liftedThere,
    });
  }
  await recordEnforced(
    deps,
    projectId,
    policy,
    [...byService.values()],
    enforced,
  );
  if (paused.length) {
    await mail(
      deps,
      projectId,
      // Once each, whatever the number of its budgets.
      `Google spend cap reached, ${[...new Set(paused)]
        .map(serviceName)
        .join(', ')} paused.`,
    );
  }

  const stillArmed = [...byService.values()]
    .filter(
      row =>
        mayBeArmed(row) &&
        (!services.includes(row.serviceId as ServiceId) ||
          deps.shadowMode ||
          (isHeld(row.serviceId) && row.outputState === 'CONFIGURED')),
    )
    .map(r => r.serviceId)
    .concat([...extras])
    // What is not known to be unwanted is not said to be.
    .filter(() => target.scope !== 'unknown');

  let reason: NativeReason;
  if (target.scope !== 'in') reason = target.reason;
  else if (services.some(s => byService.get(s)?.state === 'by_hand')) {
    reason = 'by_hand';
  } else {
    const armed = services.every(s => {
      const row = byService.get(s);
      return (
        row?.state === 'armed' &&
        !!current.get(s)?.spendCap &&
        row.amount === (target as Extract<Wanted, { scope: 'in' }>).amount &&
        row.outputState !== 'AWAITING_NEXT_PERIOD'
      );
    });
    const lifted = services.some(
      s => isHeld(s) || byService.get(s)?.outputState === 'AWAITING_NEXT_PERIOD',
    );
    if (armed && !failed) reason = 'armed';
    else reason = lifted ? 'lifted' : 'not_armed';
  }
  return {
    reason,
    enforced: enforced.map(p => p.serviceId),
    deferred,
    stillArmed,
  };
}

/** A budget of the plugin Google has paused. */
interface Paused {
  serviceId: string;
  budget: string;
  amount: number;
  currency?: string;
}

async function auditConsoleLift(
  deps: NativeDeps,
  projectId: string,
  row: NativeCap,
  lift: Partial<NativeCap>,
) {
  await deps.audit.append({
    actor: ACTOR,
    action: 'cap.native.lifted_in_google',
    target: projectId,
    dryRun: false,
    details: {
      serviceId: row.serviceId,
      budget: row.budgetName,
      amount: lift.liftAmount,
      month: lift.liftPeriod,
    },
  });
}

/** The cap record follows what Google says: a paused service is a cap in force, none paused ends it. */
async function recordEnforced(
  deps: NativeDeps,
  projectId: string,
  policy: ProjectPolicy | undefined,
  rows: NativeCap[],
  enforced: Paused[],
): Promise<void> {
  const records = await deps.caps.list([projectId]);
  const inForce = capInForce(records);
  const now = deps.now();
  const periodKey = billingMonth(now);
  if (inForce && inForce.provider !== NATIVE_PROVIDER) {
    if (enforced.length) {
      deps.logger.error(
        `${projectId}: Google paused ${enforced
          .map(p => serviceName(p.serviceId))
          .join(', ')} while a cap of ${
          inForce.provider
        } holds the project: lift it first`,
      );
    }
    return;
  }
  const state = {
    services: enforced.map(p => ({ serviceId: p.serviceId, budget: p.budget })),
  };
  const actions = enforced.map(
    p => `${serviceName(p.serviceId)}: paused by Google`,
  );
  if (!enforced.length) {
    if (!inForce) return;
    // Lifted this month: it holds. Ended by Google with the month: it holds nothing.
    const lifted = rows.some(
      r =>
        r.outputState === 'AWAITING_NEXT_PERIOD' && r.liftPeriod === periodKey,
    );
    await deps.caps.save(
      {
        ...inForce,
        status: 'lifted',
        error: null,
        liftedAt: lifted || inForce.liftRequestedAt ? now : null,
        liftedBy: inForce.liftRequestedBy ?? ACTOR,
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
  if (inForce) {
    // A lift asked and not confirmed is asked again by the job.
    if (inForce.liftRequestedAt) return;
    if (JSON.stringify(inForce.preState) === JSON.stringify(state)) return;
    await deps.caps.save(
      { ...inForce, preState: state, updatedAt: now },
      { action: 'enforce', status: 'enforced', actor: ACTOR, actions },
    );
    return;
  }
  const amount = Math.max(...enforced.map(p => p.amount));
  const cap: Cap = {
    id: randomUUID(),
    projectId,
    periodKey,
    capAmount: amount,
    monthlyThreshold: policy?.monthlyThreshold ?? amount,
    marginPct: policy?.hardCapMarginPct ?? 0,
    // Google compares the gross cost of one service, which the Budgets API does not give.
    currentSpend: 0,
    currency: enforced[0].currency ?? rows[0]?.currency ?? '',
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
 * `liftCap` lifts every budget of the plugin that pauses a service of the project, and answers `lifted` only when
 * none does; caps not reached stay armed. It carries no `problem`: a configuration that arms nothing must still lift
 * what is paused.
 */
export function createNativeSpendCapProvider(deps: {
  budgets: BudgetsClient;
  records: NativeCapStore;
  /** The amount the project would be armed at now: a lift holds up to it. */
  capAmount: (projectId: string) => Promise<number | null>;
  /** This installation's label: the marker of its budgets. */
  installation: () => Promise<string>;
  /** The billing account the project is on now, besides those its caps were made on. */
  account: (projectId: string) => Promise<string | undefined>;
  now: () => Date;
}): GcpSpendEnforcementProvider {
  /** Every spend cap budget of the plugin on the project, by name: those it holds and any other with its marker. */
  const ours = async (projectId: string) => {
    const rows = await deps.records.list(projectId);
    const found = new Map<string, string>();
    for (const row of rows) {
      if (row.budgetName) found.set(row.budgetName, row.serviceId);
    }
    // The recorded caps name their billing account: the lift asks for no more than that.
    const accounts = new Set(rows.map(r => r.billingAccountId));
    const now = billingAccountIdOf(
      (await deps.account(projectId).catch(() => undefined)) ?? '',
    );
    if (now) accounts.add(now);
    let installation = '';
    try {
      installation = await deps.installation();
    } catch (e) {
      return { found, unlisted: e };
    }
    const marker = new Map(
      Object.keys(SPEND_CAP_SERVICES).map(s => [
        spendCapDisplayName(installation, s as ServiceId, projectId),
        s,
      ]),
    );
    let unlisted: unknown;
    for (const account of accounts) {
      try {
        for (const b of await deps.budgets.listForScope(
          account,
          `projects/${projectId}`,
        )) {
          const serviceId = marker.get(b.displayName);
          if (serviceId && b.spendCap) found.set(b.name!, serviceId);
        }
      } catch (e) {
        unlisted = e;
      }
    }
    return { found, unlisted };
  };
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
      const { found: budgets, unlisted } = await ours(projectId);
      const kept = preState as
        | { services?: Array<{ serviceId: string; budget: string | null }> }
        | undefined;
      for (const s of kept?.services ?? []) {
        if (s.budget) budgets.set(s.budget, s.serviceId);
      }
      // A policy that cannot be read does not stop a lift: the hold is then Google's amount.
      const amountNow = await deps.capAmount(projectId).catch(() => null);
      const periodKey = billingMonth(deps.now());
      /**
       * Saved before the call, and only for what is paused: the service is then not armed again this billing month
       * at or below the amount that was in force at Google, or the policy's if higher.
       */
      const hold = async (serviceId: string, inGoogle: number) => {
        const row = (await deps.records.list(projectId)).find(
          r => r.serviceId === serviceId,
        );
        if (!row) return;
        await deps.records.save({
          ...row,
          pauseLifted: true,
          liftAmount: Math.max(
            row.liftPeriod === periodKey ? row.liftAmount ?? 0 : 0,
            inGoogle,
            amountNow ?? 0,
          ),
          liftPeriod: periodKey,
        });
      };
      const actions: string[] = [];
      const errors: string[] = unlisted
        ? [`the budgets could not all be listed: ${errorSummary(unlisted)}`]
        : [];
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
          await hold(serviceId, googleAmountOf(budget!) ?? 0);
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
            errors.push(`${service}: still paused, the lift is not confirmed`);
          } else {
            actions.push(
              `${service}: lifted until the next month (up to one hour to resume)`,
            );
          }
        } catch (e) {
          errors.push(`${service}: still paused or unknown: ${errorSummary(e)}`);
        }
      }
      return errors.length
        ? { status: 'failed', actions, error: errors.join('; ') }
        : { status: 'lifted', actions };
    },
  };
}
