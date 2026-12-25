/**
 * What the API says of hard caps. A hard cap reads as enforced only when a cap is in force, or when the next crossing
 * would call a provider that stops something.
 */
import {
  capInForce,
  HardCapStatus,
  hardCapStatus,
  monthProgress,
  providerScope,
  SPEND_CAP_SERVICES,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { Cap, CapStore } from '../store/CapStore';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import {
  capAmountOf,
  DEFAULT_MAX_EXPORT_AGE_HOURS,
  ENFORCEMENT_CHECK_KEY,
  environmentGapNow,
  EnforcementDeps,
  StoredCheck,
  StoredNativeCheck,
} from './enforceJob';
import {
  InventoryProject,
  NATIVE_CHECK_KEY,
  NATIVE_PROVIDER,
  nativeProblem,
} from './nativeSpendCap';
import type { NativeCap, NativeCapStore } from '../store/NativeCapStore';
import { availableProvider, ProviderRegistry } from './providers';
import {
  WORKLOAD_STOP_PROVIDER,
  workloadStopProblem,
} from './workloadStop';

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
  /** Workload stop: resources the cap could not stop and left running. */
  keptRunning?: number;
}

export interface ProjectCapView {
  /** Of a hard cap policy only. */
  hardCap?: HardCapStatus;
  /** The record in force, else this month's latest; null when there is none. */
  cap: CapView | null;
  /**
   * Why a hard cap saved now would never be applied: the inventory, which the job asks, gives the project no
   * environment or another one than the save uses. Absent when it would.
   */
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
    /** With the environment a save of each would use. */
    listed: Array<{ projectId: string; environment: string | null }>,
  ): Promise<Map<string, ProjectCapView>>;
  /** Key paths of `enforcement` that are wrong: no new cap meanwhile. */
  problems(): readonly string[];
  /** Whether someone who is not FinOps may lift: not where the environment is `hard_admin_only`, or not known. */
  ownerMayLift(projectId: string): Promise<boolean>;
}

const pausedServices = (cap: Cap) => {
  if (cap.provider !== NATIVE_PROVIDER || cap.status !== 'enforced') return {};
  const state = cap.preState as
    | { services?: Array<{ serviceId: string }> }
    | undefined;
  return {
    pausedServices: (state?.services ?? []).map(
      s =>
        SPEND_CAP_SERVICES[s.serviceId as keyof typeof SPEND_CAP_SERVICES]
          ?.name ?? s.serviceId,
    ),
  };
};

const keptRunning = (cap: Cap) => {
  if (cap.provider !== WORKLOAD_STOP_PROVIDER || !capInForce([cap])) return {};
  const state = cap.preState as { keptRunning?: number } | undefined;
  return state?.keptRunning ? { keptRunning: state.keptRunning } : {};
};

export function createEnforcementView(deps: {
  store: Pick<SpendStore, 'getState' | 'getPolicy'>;
  /** A reader of projects for one request: the inventory is read at most once through it. */
  readProjects: () => (
    projectId: string,
  ) => Promise<InventoryProject | undefined>;
  nativeRecords: Pick<NativeCapStore, 'list'>;
  logger: EnforcementDeps['logger'];
  caps: Pick<CapStore, 'list'>;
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
    const native =
      defaultProvider === NATIVE_PROVIDER
        ? await deps.store.getState<StoredNativeCheck>(NATIVE_CHECK_KEY)
        : undefined;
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
    return { check, now, of, standing };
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
    async installation() {
      return hardCapStatus({
        ...(await read()).of(defaultProvider),
        ...(isNative ? { standing: 'armed' as const } : {}),
      });
    },
    async projects(policies, listed) {
      const projectIds = listed.map(p => p.projectId);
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
      const { check, now, of, standing } = await read();
      const nativeRows =
        isNative && projectIds.length ? await deps.nativeRecords.list() : [];
      const { periodKey } = monthProgress(now);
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
                          capAmount ?? 0,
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
          return [
            id,
            {
              ...(hardCap ? { hardCap } : {}),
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
                    ...keptRunning(shown),
                  }
                : null,
            },
          ] as const;
        }),
      );
    },
  };
}
