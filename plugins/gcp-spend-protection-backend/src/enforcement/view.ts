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
  environmentAllowsHardCap,
  StoredCheck,
} from './enforceJob';
import { availableProvider, ProviderRegistry } from './providers';

export interface CapView {
  status: Cap['status'];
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
}

export interface EnforcementView {
  /** Whether hard caps are enforced on this installation at all. */
  installation(): Promise<HardCapStatus>;
  projects(
    policies: ProjectPolicy[],
    projectIds: string[],
  ): Promise<Map<string, ProjectCapView>>;
}

export function createEnforcementView(deps: {
  store: Pick<SpendStore, 'getState'>;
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
    async installation() {
      return hardCapStatus((await read()).of(defaultProvider));
    },
    async projects(policies, projectIds) {
      const { check, now, of } = await read();
      const { periodKey } = monthProgress(now);
      const all = projectIds.length ? await deps.caps.list(projectIds) : [];
      const byId = new Map(policies.map(p => [p.projectId, p]));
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
                  ...of(policy.enforcementProvider ?? defaultProvider),
                  environmentAllows:
                    !!config &&
                    environmentAllowsHardCap(config, policy.environment),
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
              cap: shown
                ? {
                    status: shown.status,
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
