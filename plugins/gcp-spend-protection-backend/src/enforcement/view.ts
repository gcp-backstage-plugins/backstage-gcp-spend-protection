/**
 * What the API says of hard caps. A hard cap reads as enforced only when a cap is in force, or when the next crossing
 * would call a provider that stops something.
 */
import {
  capInForce,
  HardCapStatus,
  hardCapStatus,
  monthProgress,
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
} from './enforceJob';
import { availableProvider, ProviderRegistry } from './providers';

export interface CapView {
  /** `lift_unconfirmed`: a lift was asked and its outcome is not known. */
  status: Cap['status'] | 'lift_unconfirmed';
  capAmount: number;
  currency: string;
  periodKey: string;
  provider: string;
  updatedAt: string;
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
  hardCapBlocker?: 'environment_unknown' | 'environment_changed';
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

export function createEnforcementView(deps: {
  store: Pick<SpendStore, 'getState' | 'getPolicy'>;
  /** A reader of environments for one request: the inventory is read at most once through it. */
  readEnvironments: () => EnforcementDeps['environmentOf'];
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
  const read = async () => {
    const check = await deps.store.getState<StoredCheck>(ENFORCEMENT_CHECK_KEY);
    const now = deps.now();
    const of = (id: string) => ({
      shadowMode: deps.shadowMode,
      billingExport: !!config?.billingExport.enabled,
      simulatedSpend: deps.simulatedSpend,
      provider: { id, ready: !!availableProvider(deps.providers, id) },
      configurationProblem: !!config?.enforcement.problems,
      check: check && {
        checkedAt: new Date(check.checkedAt),
        refused: check.refused,
      },
      now,
      maxCheckAgeHours:
        config?.enforcement.maxExportAgeHours ?? DEFAULT_MAX_EXPORT_AGE_HOURS,
    });
    return { check, now, of };
  };
  const defaultProvider = config?.enforcement.defaultProvider ?? 'dry-run';
  return {
    problems: () => config?.enforcement.problems ?? [],
    async ownerMayLift(projectId) {
      const saved = (await deps.store.getPolicy(projectId))?.environment;
      let current: string | undefined;
      try {
        current = await deps.readEnvironments()(projectId);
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
      return hardCapStatus((await read()).of(defaultProvider));
    },
    async projects(policies, listed) {
      const projectIds = listed.map(p => p.projectId);
      const environmentOf = deps.readEnvironments();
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
            return [projectId, blocker] as const;
          }),
        ),
      );
      const { check, now, of } = await read();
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
      return new Map(
        projectIds.map(id => {
          const records = all.filter(c => c.projectId === id);
          const shown =
            capInForce(records) ??
            records.filter(c => c.periodKey === periodKey).pop();
          const policy = byId.get(id);
          const capAmount = policy && capAmountOf(policy);
          // A cap in force is shown as such whatever the policy says now.
          const hardCap =
            policy && (policy.capMode === 'HARD' || capInForce(records))
              ? hardCapStatus({
                  ...of(defaultProvider),
                  environmentGap: gaps.get(id),
                  currencyMismatch: !!check?.currencyMismatch.includes(id),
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
                  }
                : null,
            },
          ] as const;
        }),
      );
    },
  };
}
