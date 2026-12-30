/**
 * What the API says of hard caps. A hard cap reads as enforced only when a cap is in force, or when the next crossing
 * would call a provider that stops something.
 */
import {
  CapGateRow,
  CapGateStore,
  CapSetting,
  capInForceOn,
  capSettingOf,
  sameCap,
  refusedRequest,
  appliesNothing,
} from '../store/CapGateStore';
import {
  capInForce,
  HardCapStatus,
  hardCapStatus,
  billingMonth,
  providerScope,
  SPEND_CAP_SERVICES,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { Cap, CapStore } from '../store/CapStore';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import {
  capAmountOf,
  DEFAULT_MAX_EXPORT_AGE_HOURS,
  ENFORCE_JOB,
  ENFORCEMENT_CHECK_KEY,
  environmentGapNow,
  EnforcementDeps,
  StoredCheck,
  StoredNativeCheck,
} from './enforceJob';
import {
  InventoryProject,
  NATIVE_CHECK_KEY,
  armedAmount,
  held,
  mayBeArmed,
  NATIVE_PROVIDER,
  nativeProblem,
} from './nativeSpendCap';
import type { NativeCap, NativeCapStore } from '../store/NativeCapStore';
import { RELEASED_NOTE } from './enforceJob';
import { availableProvider, ProviderRegistry } from './providers';
import { SPEND_SCAN_JOB } from '../billing/spendScan';
import { whenLive, WhenLive, WhenLiveUnknown } from './whenLive';
import { WORKLOAD_STOP_PROVIDER, workloadStopProblem } from './workloadStop';

export interface CapView {
  /** `lift_unconfirmed`: a lift was asked and its outcome is not known. */
  status: Cap['status'] | 'lift_unconfirmed';
  capAmount: number;
  currency: string;
  periodKey: string;
  provider: string;
  updatedAt: string;
  /** Google spend caps: the services Google paused; the others keep running. */
  pausedServices?: string[];
  /** While a lift is not confirmed: what it asks of a person. */
  note?: string;
  /** Workload stop: resources the cap could not stop and left running. */
  keptRunning?: number;
  /** Of a lifted cap: what the provider said came back or stays off. */
  outcome?: string;
  /** Lifted by a release: recorded as restored by hand, the provider was not called. */
  released?: boolean;
  /** Google spend caps: services with a cap still armed, not paused. */
  armedServices?: string[];
}

export interface CapChangeView {
  /** `open_request`: the saved cap is in force, and an open request carries something else. */
  state: 'waiting' | 'refused' | 'differs' | 'open_request';
  /** The change request that carries the saved setting. */
  changeRequestUrl?: string;
  /** An open request that carries something else than saved, and what its merge would do. */
  openRequest?: {
    url: string;
    carries: CapFigure;
    onMerge: 'applies' | 'nothing';
  };
  detail?: string;
  inForce: CapFigure;
}

type CapFigure = { capMode: 'SOFT' | 'HARD'; capAmount: number | null };

const figureOf = (
  saved: ProjectPolicy,
  setting: CapSetting | null | undefined,
): CapFigure => {
  const policy = capInForceOn(saved, setting);
  return { capMode: policy.capMode, capAmount: capAmountOf(policy) };
};

export const capChangeOf = (
  row: CapGateRow | undefined,
  saved: ProjectPolicy | undefined,
): CapChangeView | undefined => {
  if (!row || !saved) return undefined;
  const { problem } = row;
  const wanted = capSettingOf(saved);
  const open = row.requests.filter(r => r.state === 'open');
  const other = open.find(r => !sameCap(r.setting, wanted));
  const openRequest = other && {
    url: other.ref.url,
    carries: figureOf(saved, other.setting),
    onMerge: appliesNothing(other)
      ? ('nothing' as const)
      : ('applies' as const),
  };
  const inForce = figureOf(saved, row.inForce);
  const extra = openRequest ? { openRequest } : {};
  if (problem?.kind === 'differs') {
    return {
      state: 'differs',
      ...(problem.url ? { changeRequestUrl: problem.url } : {}),
      detail: problem.detail,
      inForce,
      ...extra,
    };
  }
  if (!row.inForce) {
    return openRequest && { state: 'open_request', openRequest, inForce };
  }
  const refused = refusedRequest(row.requests, wanted);
  if (refused) {
    return {
      state: 'refused',
      changeRequestUrl: refused.ref.url,
      inForce,
      ...extra,
    };
  }
  const own = open.find(r => sameCap(r.setting, wanted));
  return {
    state: 'waiting',
    ...(own ? { changeRequestUrl: own.ref.url } : {}),
    inForce,
    ...extra,
  };
};

export interface ProjectCapView {
  /** Of a hard cap policy only. */
  hardCap?: HardCapStatus;
  /** The record in force, else this month's latest; null when there is none. */
  cap: CapView | null;
  /** In shadow mode only (see `whenLive.ts`): absent where it is known that nothing would be stopped. */
  whenLive?: WhenLive['whenLive'];
  whenLiveReason?: WhenLiveUnknown;
  /** A saved hard cap that is not the one in force, or a budget file that differs (#96). */
  capChange?: CapChangeView;
  /**
   * Why a hard cap saved now would never be applied: the inventory, which the job asks, gives the project no
   * environment or another one than the save uses. Absent when it would.
   */
  /**
   * Google spend caps the plugin does not want anymore and has not proven disarmed, by service name: Google can still
   * pause them.
   */
  armedAtGoogle?: string[];
  /** Spend caps changed or removed by hand in Google, kept until restored; `googleAmount` null when removed. */
  changedInGoogle?: Array<{
    service: string;
    amount: number;
    googleAmount: number | null;
  }>;
  /** The billing export is not read: whether Google would pause a service at once cannot be told. */
  grossUnchecked?: boolean;
  /** Month-to-date gross cost of the services a spend cap would cover: at or above an amount, Google pauses at once. */
  serviceGross?: Array<{ service: string; gross: number }>;
  hardCapBlocker?:
    | 'environment_unknown'
    | 'environment_changed'
    | 'not_allowed'
    | 'excluded';
}

export interface EnforcementView {
  /** Whether hard caps are enforced on this installation at all. */
  installation(): Promise<HardCapStatus>;
  projects(
    policies: ProjectPolicy[],
    /** With the environment a save of each would use, and its month-to-date spend. */
    listed: Array<{
      projectId: string;
      environment: string | null;
      spend: number;
    }>,
  ): Promise<Map<string, ProjectCapView>>;
  /** In shadow mode: when the two jobs `whenLive` rests on last succeeded. Undefined once live. */
  liveJobs(): Promise<
    | {
        spendScanSucceededAt: string | null;
        enforceCapsSucceededAt: string | null;
      }
    | undefined
  >;
  /** Key paths of `enforcement` that are wrong: no new cap meanwhile. */
  problems(): readonly string[];
  /** Whether someone who is not FinOps may lift: not where the environment is `hard_admin_only`, or not known. */
  ownerMayLift(projectId: string): Promise<boolean>;
}

const spendCapName = (id: string) =>
  SPEND_CAP_SERVICES[id as keyof typeof SPEND_CAP_SERVICES]?.name ?? id;

/** Reasons for which a cap armed at Google is not one the page's status speaks for: it is told. */
const NOT_EXPECTED = new Set([
  'lifted',
  'shadow',
  'not_allowed',
  'excluded',
  'environment',
  'environment_changed',
  'margin_above_maximum',
  'below_minimum',
  'hard_admin_only',
]);

const pausedServices = (cap: Cap) => {
  if (cap.provider !== NATIVE_PROVIDER || cap.status !== 'enforced') return {};
  const state = cap.preState as
    | { services?: Array<{ serviceId: string }> }
    | undefined;
  return {
    pausedServices: (state?.services ?? []).map(s => spendCapName(s.serviceId)),
  };
};

/** What the note of a lifted cap says, a release told apart from what the provider answered. */
const ended = (note: string | null | undefined) => {
  if (!note) return {};
  const [first, ...rest] = note.split('\n');
  if (first !== RELEASED_NOTE) return { outcome: note };
  return {
    released: true,
    ...(rest.length ? { outcome: rest.join('\n') } : {}),
  };
};

/** Google spend caps of the project that stay armed beside the one that acted: their services can still be paused. */
const armedServices = (cap: Cap, rows: NativeCap[]) => {
  if (cap.provider !== NATIVE_PROVIDER) return {};
  const armed = rows.filter(
    r =>
      mayBeArmed(r) &&
      !['AWAITING_NEXT_PERIOD', 'ENFORCED'].includes(r.outputState ?? ''),
  );
  return armed.length
    ? { armedServices: armed.map(r => spendCapName(r.serviceId)).sort() }
    : {};
};

const keptRunning = (cap: Cap) => {
  if (cap.provider !== WORKLOAD_STOP_PROVIDER || !capInForce([cap])) return {};
  const state = cap.preState as { keptRunning?: number } | undefined;
  return state?.keptRunning ? { keptRunning: state.keptRunning } : {};
};

export function createEnforcementView(deps: {
  store: Pick<SpendStore, 'getState' | 'getPolicy' | 'jobHistory'>;
  /** A reader of projects for one request: the inventory is read at most once through it. */
  readProjects: () => (
    projectId: string,
  ) => Promise<InventoryProject | undefined>;
  nativeRecords: Pick<NativeCapStore, 'list'>;
  logger: EnforcementDeps['logger'];
  caps: Pick<CapStore, 'list'>;
  /** Present when a hard cap waits for the merge of the budget file (#96). */
  capGate?: Pick<CapGateStore, 'list'>;
  /** Undefined without a configuration: nothing is enforced. */
  config: SpendProtectionConfig | undefined;
  providers: ProviderRegistry;
  shadowMode: boolean;
  simulatedSpend: boolean;
  now: () => Date;
}): EnforcementView {
  const { config } = deps;
  const defaultProvider = config?.enforcement.defaultProvider ?? 'dry-run';
  const isNative = defaultProvider === NATIVE_PROVIDER;
  const maxAgeMs =
    (config?.enforcement.maxExportAgeHours ?? DEFAULT_MAX_EXPORT_AGE_HOURS) *
    3_600_000;
  /** The Google providers act only where their allow-list and label let them. */
  const outOfScope = async (
    readProject: ReturnType<typeof deps.readProjects>,
    projectId: string,
  ) => {
    let section;
    if (defaultProvider === NATIVE_PROVIDER) {
      section = config?.enforcement.nativeSpendCap;
    } else if (defaultProvider === WORKLOAD_STOP_PROVIDER) {
      section = config?.enforcement.reversibleWorkloadStop;
    }
    if (!section) return undefined;
    const allowed = providerScope(
      section,
      await readProject(projectId).catch(() => undefined),
    );
    return allowed.scope === 'out' ? allowed.reason : undefined;
  };
  const environments = () => {
    const readProject = deps.readProjects();
    return async (projectId: string) =>
      (await readProject(projectId))?.environment;
  };
  const read = async () => {
    // Read whatever the provider is now: caps armed before stay at Google until disarmed.
    const native = await deps.store.getState<StoredNativeCheck>(
      NATIVE_CHECK_KEY,
    );
    const check = await deps.store.getState<StoredCheck>(ENFORCEMENT_CHECK_KEY);
    const now = deps.now();
    const of = (id: string) => ({
      shadowMode: deps.shadowMode,
      billingExport: !!config?.billingExport.enabled,
      simulatedSpend: deps.simulatedSpend,
      provider: {
        id,
        ready:
          !!availableProvider(deps.providers, id) &&
          !(id === NATIVE_PROVIDER && nativeProblem(config)) &&
          !(id === WORKLOAD_STOP_PROVIDER && workloadStopProblem(config)),
      },
      configurationProblem: !!config?.enforcement.problems,
      check: check && {
        checkedAt: new Date(check.checkedAt),
        refused: check.refused,
      },
      now,
      maxCheckAgeHours:
        config?.enforcement.maxExportAgeHours ?? DEFAULT_MAX_EXPORT_AGE_HOURS,
    });
    /** Whether the project's Google spend caps are armed, as last read and as the policy stands. */
    const standing = (
      projectId: string,
      rows: NativeCap[],
      capAmount: number,
    ) => {
      const services = config?.enforcement.nativeSpendCap?.services ?? [];
      const age = native
        ? now.getTime() - Date.parse(native.checkedAt)
        : Number.POSITIVE_INFINITY;
      const reason = native?.projects[projectId];
      if (age > maxAgeMs) return 'not_checked' as const;
      if (reason === 'read_failed' || reason === 'unknown') {
        return 'not_checked' as const;
      }
      if (reason && reason !== 'armed') return reason;
      // Lifted since the last run: not armed for that service anymore.
      if (
        rows.some(
          r =>
            services.includes(r.serviceId as never) &&
            held(r, capAmount, billingMonth(now)),
        )
      ) {
        return 'lifted' as const;
      }
      // Saved since the last run: not armed at this amount yet.
      return reason === 'armed' &&
        services.every(s =>
          rows.some(
            r =>
              r.serviceId === s &&
              r.state === 'armed' &&
              r.amount === capAmount,
          ),
        )
        ? ('armed' as const)
        : ('not_armed' as const);
    };
    /** What the page says of the caps at Google, wanted or not. */
    const atGoogle = (
      projectId: string,
      rows: NativeCap[],
      policy: ProjectPolicy | undefined,
      hardCap: HardCapStatus | undefined,
    ) => {
      const configured: string[] =
        config?.enforcement.nativeSpendCap?.services ?? [];
      const wanted =
        isNative &&
        policy?.capMode === 'HARD' &&
        !deps.shadowMode &&
        !(
          hardCap &&
          !hardCap.enforced &&
          NOT_EXPECTED.has(hardCap.reason as string)
        );
      const armed = new Set([
        ...rows
          // A lifted or a paused one cannot pause anything more.
          .filter(
            r =>
              mayBeArmed(r) &&
              !['AWAITING_NEXT_PERIOD', 'ENFORCED'].includes(
                r.outputState ?? '',
              ) &&
              !(wanted && configured.includes(r.serviceId)),
          )
          .map(r => r.serviceId),
        ...(native?.stillArmed?.[projectId] ?? []),
      ]);
      const changed = rows.filter(r => r.state === 'by_hand');
      const gross = native?.gross?.[projectId];
      return {
        ...(armed.size
          ? { armedAtGoogle: [...armed].sort().map(spendCapName) }
          : {}),
        ...(changed.length && wanted
          ? {
              changedInGoogle: changed.map(r => ({
                service: spendCapName(r.serviceId),
                amount: r.amount,
                googleAmount: r.googleAmount ?? null,
              })),
            }
          : {}),
        ...(isNative && !native?.gross ? { grossUnchecked: true } : {}),
        ...(isNative && gross
          ? {
              serviceGross: Object.entries(gross).map(([id, amount]) => ({
                service: spendCapName(id),
                gross: amount,
              })),
            }
          : {}),
      };
    };
    return { check, now, of, standing, atGoogle };
  };
  return {
    problems: () => config?.enforcement.problems ?? [],
    async ownerMayLift(projectId) {
      const saved = (await deps.store.getPolicy(projectId))?.environment;
      let current: string | undefined;
      try {
        current = await environments()(projectId);
      } catch {
        return false;
      }
      const adminOnly = (name: string | null | undefined) =>
        !!name &&
        config?.environments[name]?.allowedCapModes === 'hard_admin_only';
      return (
        !!current &&
        !!config?.environments[current] &&
        !adminOnly(current) &&
        !adminOnly(saved)
      );
    },
    async liveJobs() {
      // Without a configuration nothing is known of any project: nothing is summed up.
      if (!deps.shadowMode || !config) return undefined;
      const at = async (job: string) =>
        (await deps.store.jobHistory(job)).succeededAt?.toISOString() ?? null;
      return {
        spendScanSucceededAt: await at(SPEND_SCAN_JOB),
        enforceCapsSucceededAt: await at(ENFORCE_JOB),
      };
    },
    async installation() {
      return hardCapStatus({
        ...(await read()).of(defaultProvider),
        ...(isNative ? { standing: 'armed' as const } : {}),
      });
    },
    async projects(saved, listed) {
      const projectIds = listed.map(p => p.projectId);
      const gate = new Map(
        (deps.capGate && projectIds.length
          ? await deps.capGate.list(projectIds)
          : []
        ).map(r => [r.projectId, r]),
      );
      const savedById = new Map(saved.map(p => [p.projectId, p]));
      // Shadow mode enforces and proposes nothing: it tells the saved cap.
      const policies = deps.shadowMode
        ? saved
        : saved.map(p => capInForceOn(p, gate.get(p.projectId)?.inForce));
      const readProject = deps.readProjects();
      const environmentOf = async (projectId: string) =>
        (await readProject(projectId))?.environment;
      const reader = { environmentOf, logger: deps.logger };
      const blockers = new Map(
        await Promise.all(
          listed.map(async ({ projectId, environment }) => {
            const current = await environmentOf(projectId).catch(
              () => undefined,
            );
            let blocker: ProjectCapView['hardCapBlocker'];
            if (!current) blocker = 'environment_unknown';
            else if (current !== environment) blocker = 'environment_changed';
            else blocker = await outOfScope(readProject, projectId);
            return [projectId, blocker] as const;
          }),
        ),
      );
      const { check, now, of, standing, atGoogle } = await read();
      const nativeRows = projectIds.length
        ? await deps.nativeRecords.list()
        : [];
      const periodKey = billingMonth(now);
      const all = projectIds.length ? await deps.caps.list(projectIds) : [];
      const byId = new Map(policies.map(p => [p.projectId, p]));
      const gaps = new Map(
        await Promise.all(
          policies
            .filter(p => p.capMode === 'HARD')
            .map(
              async p =>
                [
                  p.projectId,
                  await environmentGapNow(reader, config, p),
                ] as const,
            ),
        ),
      );
      const scopes = new Map(
        await Promise.all(
          projectIds.map(
            async id => [id, await outOfScope(readProject, id)] as const,
          ),
        ),
      );
      // What the first live runs would do, asked of the same rules with shadow mode off.
      const liveVerdicts = new Map<string, WhenLive>();
      if (deps.shadowMode && config) {
        const [enforceCaps, spendScan] = await Promise.all([
          deps.store.jobHistory(ENFORCE_JOB),
          deps.store.jobHistory(SPEND_SCAN_JOB),
        ]);
        const savedPolicies = new Map(saved.map(p => [p.projectId, p]));
        for (const { projectId: id, spend } of listed) {
          const policy = savedPolicies.get(id);
          if (!policy) continue;
          const liveCap = async (p: ProjectPolicy) => ({
            values: p,
            environmentGap: await environmentGapNow(reader, config, p),
          });
          const said = whenLive({
            inForce: await liveCap(capInForceOn(policy, gate.get(id)?.inForce)),
            saved: await liveCap(policy),
            records: all.filter(c => c.projectId === id),
            spend,
            providerId: defaultProvider,
            googleSpendCap: isNative,
            providerReady: of(defaultProvider).provider.ready,
            configurationProblem: !!config.enforcement.problems,
            billingExport: !!config.billingExport.enabled,
            simulatedSpend: deps.simulatedSpend,
            outOfScope: !!scopes.get(id),
            inventoryRead: await environmentOf(id).then(
              () => true,
              () => false,
            ),
            currencyMismatch: !!check?.currencyMismatch.includes(id),
            exportRefused: check?.refused ?? null,
            enforceCaps,
            spendScan,
            now,
            maxAgeMs,
          });
          if (said) liveVerdicts.set(id, said);
        }
      }
      return new Map(
        projectIds.map(id => {
          const records = all.filter(c => c.projectId === id);
          const shown =
            capInForce(records) ??
            records.filter(c => c.periodKey === periodKey).pop();
          const policy = byId.get(id);
          const capAmount = policy && capAmountOf(policy);
          // A cap in force is shown as such whatever the policy says now.
          const scopeGap = scopes.get(id);
          const hardCap =
            policy && (policy.capMode === 'HARD' || capInForce(records))
              ? hardCapStatus({
                  ...of(defaultProvider),
                  environmentGap: gaps.get(id),
                  ...(scopeGap ? { scopeGap } : {}),
                  currencyMismatch: !!check?.currencyMismatch.includes(id),
                  ...(isNative
                    ? {
                        standing: standing(
                          id,
                          nativeRows.filter(r => r.projectId === id),
                          armedAmount(capAmount ?? 0, policy?.currency),
                        ),
                      }
                    : {}),
                  crossing: {
                    records,
                    periodKey,
                    capAmount: capAmount ?? 0,
                  },
                })
              : undefined;
          const found = capChangeOf(gate.get(id), savedById.get(id));
          // In shadow mode nothing is proposed: a wait without a request would never end.
          const change =
            deps.shadowMode &&
            found?.state === 'waiting' &&
            !found.changeRequestUrl &&
            !found.openRequest
              ? undefined
              : found;
          // Saved as a hard cap, and no cap in force until the merge.
          const waits =
            !hardCap &&
            !!change &&
            change.state !== 'open_request' &&
            savedById.get(id)?.capMode === 'HARD';
          return [
            id,
            {
              ...atGoogle(
                id,
                nativeRows.filter(r => r.projectId === id),
                policy,
                hardCap,
              ),
              ...(hardCap ? { hardCap } : {}),
              ...(waits
                ? {
                    hardCap: {
                      enforced: false as const,
                      reason:
                        change.state === 'refused'
                          ? ('merge_refused' as const)
                          : ('waits_for_merge' as const),
                    },
                  }
                : {}),
              ...(change ? { capChange: change } : {}),
              ...liveVerdicts.get(id),
              ...(blockers.get(id) ? { hardCapBlocker: blockers.get(id) } : {}),
              cap: shown
                ? {
                    status:
                      shown.liftRequestedAt && capInForce([shown])
                        ? ('lift_unconfirmed' as const)
                        : shown.status,
                    capAmount: shown.capAmount,
                    currency: shown.currency,
                    periodKey: shown.periodKey,
                    provider: shown.provider,
                    updatedAt: shown.updatedAt.toISOString(),
                    ...pausedServices(shown),
                    ...(shown.liftNote &&
                    shown.liftRequestedAt &&
                    capInForce([shown])
                      ? { note: shown.liftNote }
                      : {}),
                    // Once a lift ended: what came back and what stays off.
                    ...(shown.status === 'lifted' ? ended(shown.liftNote) : {}),
                    ...keptRunning(shown),
                    ...armedServices(
                      shown,
                      nativeRows.filter(r => r.projectId === id),
                    ),
                  }
                : null,
            },
          ] as const;
        }),
      );
    },
  };
}
