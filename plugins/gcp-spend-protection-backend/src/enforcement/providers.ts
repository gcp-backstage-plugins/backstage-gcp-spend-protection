import type { LoggerService } from '@backstage/backend-plugin-api';
import type { GcpSpendEnforcementProvider } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';

export type ProviderRegistry = Map<
  string,
  GcpSpendEnforcementProvider & { problem?: string }
>;

export const createProviderRegistry = (
  providers: Array<GcpSpendEnforcementProvider & { problem?: string }>,
): ProviderRegistry => new Map(providers.map(p => [p.id, p]));

/** The `dry-run` provider (ADR 0003): logs, and stops nothing. */
export function createDryRunProvider(
  logger: LoggerService,
): GcpSpendEnforcementProvider {
  return {
    id: 'dry-run',
    reversible: true,
    async enforceCap({ projectId, capAmount, currentSpend, currency }) {
      logger.info(
        `dry-run: ${projectId} would be capped (${currentSpend} of ${capAmount} ${currency}); nothing is stopped`,
      );
      return { status: 'dry_run', actions: ['logged'] };
    },
    async liftCap() {
      return { status: 'lifted', actions: [] };
    },
  };
}

/** The provider of an id, when it can be called. */
export const availableProvider = (
  registry: ProviderRegistry,
  id: string,
): GcpSpendEnforcementProvider | undefined => {
  const provider = registry.get(id);
  return provider && !provider.problem ? provider : undefined;
};
