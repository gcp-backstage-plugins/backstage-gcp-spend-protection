/**
 * The `reversible-workload-stop` provider (issue #24, ADR 0003, decision `enforcement.cloud-run-zero`): stops the
 * running Compute Engine VMs of a project and scales its Cloud Run services to zero instances, and puts back exactly
 * what it changed.
 *
 * Rules:
 * - the state before is saved before each call; the call may then be lost, the lift still knows what to check;
 * - a resource that cannot be put back as it was is not touched, and is counted as left running;
 * - a lift starts only what this cap stopped, and leaves what somebody changed since;
 * - a stop is `enforced` only when everything it planned reads back as stopped;
 * - no quota is overridden: `quotaPreferences` has no delete (Cloud Quotas v1 discovery document), so a preference a
 *   cap created could not be removed.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  providerScope,
  SpendProtectionConfig,
  WorkloadStopConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { GcpSpendEnforcementProvider } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import type {
  RunBefore,
  VmBefore,
  WorkloadStop,
  WorkloadStopStore,
} from '../store/WorkloadStopStore';
import { errorSummary } from '../util/errorSummary';
import type { InventoryProject } from './nativeSpendCap';
import type {
  createWorkloadClients,
  Instance,
  RunService,
} from './workloadClients';

export const WORKLOAD_STOP_PROVIDER = 'reversible-workload-stop';

/** A stop takes effect within this long of its call (the graceful shutdown included). */
const STOP_WINDOW_MS = 15 * 60_000;
/** A call asked this recently may still take effect: a lift does not call a running resource restored yet. */
const IN_FLIGHT_MS = 2 * 60_000;
/** Between Google's clock and this backend's. */
const SKEW_MS = 5 * 60_000;

/** Why the provider cannot be used; undefined when it can. */
export function workloadStopProblem(
  config: SpendProtectionConfig | undefined,
): string | undefined {
  const stop = config?.enforcement.reversibleWorkloadStop;
  if (!stop || (!stop.computeEngine && !stop.cloudRunRegions.length)) {
    return 'enforcement.reversibleWorkloadStop names no resource type';
  }
  return stop.environments.length || stop.projects.length
    ? undefined
    : 'enforcement.reversibleWorkloadStop allows no environment and no project';
}

/** Why a running VM could not be put back as it was; undefined when it can. */
export function notRestorable(
  vm: Instance,
  reserved: ReadonlySet<string>,
): string | undefined {
  if (
    vm.metadata?.items?.some(
      i =>
        i.key === 'created-by' &&
        i.value?.includes('/instanceGroupManagers/'),
    )
  ) {
    return 'managed instance group';
  }
  if (vm.disks?.some(d => d.type === 'SCRATCH')) return 'Local SSD';
  if (
    vm.disks?.some(
      d => d.diskEncryptionKey && !d.diskEncryptionKey.kmsKeyName,
    )
  ) {
    return 'customer-supplied encryption key';
  }
  const s = vm.scheduling;
  if (
    s?.preemptible ||
    (s?.provisioningModel && s.provisioningModel !== 'STANDARD')
  ) {
    return 'not standard provisioning';
  }
  if (s?.terminationTime || s?.maxRunDuration || s?.instanceTerminationAction) {
    return 'limited run time';
  }
  for (const nic of vm.networkInterfaces ?? []) {
    if (nic.ipv6AccessConfigs?.length) return 'external IPv6 address';
    for (const access of nic.accessConfigs ?? []) {
      if (access.natIP && !reserved.has(access.natIP)) {
        return 'ephemeral external address';
      }
    }
  }
  return undefined;
}

const atZero = (scaling: Record<string, unknown> | undefined) =>
  scaling?.scalingMode === 'MANUAL' &&
  Number(scaling.manualInstanceCount ?? 0) === 0;

/** `projects/<p>/zones/<z>/instances/<i>` from the instance's `zone` URL. */
const vmName = (project: string, vm: Instance) =>
  `projects/${project}/zones/${vm.zone.split('/').pop()}/instances/${vm.name}`;
const short = (resource: string) => resource.split('/').pop()!;

/** A refusal: Google changed nothing. */
const refused = (e: unknown) =>
  e instanceof GcpCoreError &&
  ['FORBIDDEN', 'NOT_FOUND', 'INVALID_REQUEST', 'CONFLICT'].includes(e.code);

const isMissing = (e: unknown) =>
  e instanceof GcpCoreError && e.code === 'NOT_FOUND';

export interface WorkloadStopDeps {
  clients: ReturnType<typeof createWorkloadClients>;
  records: WorkloadStopStore;
  config: () => WorkloadStopConfig | undefined;
  /** The project as the inventory says it now. */
  lookup: (projectId: string) => Promise<InventoryProject | undefined>;
  logger: LoggerService;
  now: () => Date;
}

const count = (items: string[]) => {
  const by = new Map<string, number>();
  for (const i of items) by.set(i, (by.get(i) ?? 0) + 1);
  return [...by].map(([what, n]) => `${n} ${what}`);
};

export function createWorkloadStopProvider(
  deps: WorkloadStopDeps,
): GcpSpendEnforcementProvider {
  const { clients, records, logger } = deps;
  return {
    id: WORKLOAD_STOP_PROVIDER,
    reversible: true,

    async enforceCap({ capId, projectId, signal }) {
      const nothing = (error: string) => ({
        status: 'failed' as const,
        nothingApplied: true,
        actions: [],
        error,
      });
      const config = deps.config();
      if (!config) return nothing('the provider is not configured');
      const scope = providerScope(config, await deps.lookup(projectId));
      if (scope.scope !== 'in') {
        return nothing(
          scope.scope === 'out'
            ? `the project may not be stopped: ${scope.reason}`
            : 'the project is not in the inventory',
        );
      }
      if (await records.open(capId, projectId)) {
        return nothing('the lift of this cap was asked');
      }
      const known = new Map(
        (await records.list(capId)).map(r => [r.resource, r]),
      );
      const errors: string[] = [];
      const kept: string[] = [];
      const excluded = (labels: Record<string, string> | undefined) =>
        Object.prototype.hasOwnProperty.call(labels ?? {}, config.excludeLabel);

      /** What to stop, and the state before of each. */
      const plan: Array<{ stop: WorkloadStop; service?: RunService }> = [];
      const add = (
        resource: string,
        kind: WorkloadStop['kind'],
        before: WorkloadStop['before'],
        service?: RunService,
      ) => {
        const row = known.get(resource);
        plan.push({
          stop: row ?? {
            capId,
            resource,
            projectId,
            kind,
            state: 'planned',
            before,
            askedAt: null,
            updatedAt: deps.now(),
          },
          service,
        });
      };

      if (config.computeEngine) {
        try {
          const [vms, addresses] = await Promise.all([
            clients.listInstances(projectId),
            clients.listAddresses(projectId),
          ]);
          if (vms.unreachable.length) {
            errors.push(`not listed: ${vms.unreachable.join(', ')}`);
          }
          const reserved = new Set(
            addresses.items
              .filter(a => a.addressType !== 'INTERNAL' && a.address)
              .map(a => a.address!),
          );
          for (const vm of vms.items) {
            const resource = vmName(projectId, vm);
            const row = known.get(resource);
            if (!['RUNNING', 'STAGING', 'PROVISIONING'].includes(vm.status)) {
              continue;
            }
            if (excluded(vm.labels)) {
              kept.push('excluded by label');
              continue;
            }
            // Started again by somebody since this cap saw it: theirs.
            const before = row?.before as VmBefore | undefined;
            if (
              row &&
              (row.state === 'left' ||
                before!.id !== vm.id ||
                before!.lastStartTimestamp !== (vm.lastStartTimestamp ?? null))
            ) {
              await records.save({
                ...row,
                state: 'left',
                updatedAt: deps.now(),
              });
              kept.push('started again by hand');
              continue;
            }
            const why = notRestorable(vm, reserved);
            if (why) {
              kept.push(`VM with ${why}`);
              continue;
            }
            add(resource, 'vm', {
              v: 1,
              id: vm.id,
              lastStartTimestamp: vm.lastStartTimestamp ?? null,
            });
          }
        } catch (e) {
          errors.push(`Compute Engine not listed: ${errorSummary(e)}`);
        }
      }
      for (const region of config.cloudRunRegions) {
        try {
          for (const service of await clients.listServices(projectId, region)) {
            if (atZero(service.scaling)) continue;
            if (excluded(service.labels)) {
              kept.push('excluded by label');
              continue;
            }
            // Scaled up again by somebody since this cap stopped it: theirs.
            const row = known.get(service.name);
            if (row && (row.state === 'stopped' || row.state === 'left')) {
              await records.save({
                ...row,
                state: 'left',
                updatedAt: deps.now(),
              });
              kept.push('started again by hand');
              continue;
            }
            add(
              service.name,
              'run',
              { v: 1, uid: service.uid, scaling: service.scaling ?? null },
              service,
            );
          }
        } catch (e) {
          errors.push(
            `Cloud Run not listed in ${region}: ${errorSummary(e)}`,
          );
        }
      }

      const within = plan.slice(0, config.maxResources);
      if (plan.length > within.length) {
        errors.push(
          `${plan.length - within.length} resource(s) above maxResources`,
        );
      }
      // Everything is saved before the first call.
      for (const { stop } of within) {
        if (!known.has(stop.resource)) await records.save(stop);
      }

      for (const { stop, service } of within) {
        if (signal.aborted) {
          errors.push('out of time');
          break;
        }
        // Another replica may have been asked to lift meanwhile.
        if (await records.liftAsked(capId)) {
          errors.push('the lift of this cap was asked');
          break;
        }
        const asked = {
          ...stop,
          state: 'planned' as const,
          askedAt: deps.now(),
          updatedAt: deps.now(),
        };
        await records.save(asked);
        try {
          if (stop.kind === 'vm') await clients.stopInstance(stop.resource);
          else {
            await clients.patchScaling(
              service!,
              { scalingMode: 'MANUAL', manualInstanceCount: 0 },
              'scaling.scalingMode,scaling.manualInstanceCount',
            );
          }
          await records.save({ ...asked, state: 'stopped' });
        } catch (e) {
          if (refused(e)) await records.save({ ...asked, state: 'refused' });
          errors.push(`${short(stop.resource)}: ${errorSummary(e)}`);
        }
      }

      // Accepted is not done: read back.
      let stopped = 0;
      for (const row of await records.list(capId)) {
        if (row.state !== 'stopped' && row.state !== 'planned') continue;
        try {
          const done =
            row.kind === 'vm'
              ? ['STOPPING', 'PENDING_STOP', 'TERMINATED'].includes(
                  (await clients.getInstance(row.resource)).status,
                )
              : atZero((await clients.getService(row.resource)).scaling);
          if (done) stopped++;
          else errors.push(`${short(row.resource)}: still running`);
        } catch (e) {
          if (!isMissing(e)) {
            errors.push(`${short(row.resource)}: ${errorSummary(e)}`);
          }
        }
      }
      const actions = [
        `stopped: ${stopped} resource(s)`,
        ...count(kept).map(k => `left running: ${k}`),
      ];
      const preState = { stopped, keptRunning: kept.length };
      if (errors.length) {
        logger.warn(
          `${WORKLOAD_STOP_PROVIDER}: ${projectId}: ${errors.join('; ')}`,
        );
        return {
          status: 'failed',
          nothingApplied: !(await records.list(capId)).some(
            r => r.state === 'stopped' || r.state === 'planned',
          ),
          actions,
          error: errors.join('; ').slice(0, 500),
          preState,
        };
      }
      if (!stopped && kept.length) {
        return {
          ...nothing(
            `nothing could be stopped: ${count(kept).join(', ')} left running`,
          ),
          actions,
          preState,
        };
      }
      return { status: 'enforced', actions, preState };
    },

    async liftCap(projectId, _actor, { capId, signal }) {
      // From now on no enforce of this cap stops anything.
      await records.askLift(capId, projectId, deps.now());
      const actions: string[] = [];
      const errors: string[] = [];
      const restored: string[] = [];
      const save = (row: WorkloadStop, state: WorkloadStop['state']) =>
        records.save({ ...row, state, updatedAt: deps.now() });
      const leave = async (row: WorkloadStop, why: string) => {
        await save(row, 'left');
        actions.push(`${short(row.resource)}: left as it is, ${why}`);
      };
      /** Whether a change Google dates `at` can be the stop asked for this row. */
      const ours = (row: WorkloadStop, at: string | undefined) => {
        const time = at ? Date.parse(at) : Number.NaN;
        const asked = row.askedAt?.getTime() ?? Number.NaN;
        return time >= asked - SKEW_MS && time <= asked + STOP_WINDOW_MS;
      };
      const inFlight = (row: WorkloadStop) =>
        !!row.askedAt &&
        deps.now().getTime() - row.askedAt.getTime() < IN_FLIGHT_MS;
      const started: WorkloadStop[] = [];
      for (const row of await records.list(capId)) {
        if (row.state !== 'stopped' && row.state !== 'planned') continue;
        const name = short(row.resource);
        if (signal.aborted) {
          errors.push(`${name}: not asked, out of time`);
          continue;
        }
        if (row.before.v !== 1) {
          errors.push(`${name}: saved by a newer version, restore it by hand`);
          continue;
        }
        try {
          if (row.kind === 'vm') {
            const before = row.before as VmBefore;
            const vm = await clients.getInstance(row.resource);
            if (vm.id !== before.id) await leave(row, 'it was recreated');
            else if (['STOPPING', 'PENDING_STOP'].includes(vm.status)) {
              errors.push(`${name}: still stopping`);
            } else if (
              ['RUNNING', 'STAGING', 'PROVISIONING'].includes(vm.status)
            ) {
              // Running and never confirmed stopped: the stop may still be on its way.
              if (row.state === 'planned' && inFlight(row)) {
                errors.push(`${name}: its stop may still be under way`);
              } else {
                await save(row, 'restored');
                actions.push(`${name}: already ${vm.status}`);
              }
            } else if (vm.status !== 'TERMINATED') {
              await leave(row, `it is ${vm.status}`);
            } else if (
              (vm.lastStartTimestamp ?? null) !== before.lastStartTimestamp ||
              !ours(row, vm.lastStopTimestamp)
            ) {
              await leave(row, 'it was stopped by somebody else');
            } else {
              await clients.startInstance(row.resource);
              started.push(row);
            }
          } else {
            const before = row.before as RunBefore;
            const service = await clients.getService(row.resource);
            if (service.uid !== before.uid) {
              await leave(row, 'it was recreated');
            } else if (
              !atZero(service.scaling) ||
              // Not known to be ours: only if it changed when the stop was asked.
              (row.state === 'planned' && !ours(row, service.updateTime))
            ) {
              await leave(row, 'its scaling was changed since');
            } else {
              await clients.patchScaling(
                service,
                before.scaling ?? { scalingMode: 'AUTOMATIC' },
                'scaling',
              );
              started.push(row);
            }
          }
        } catch (e) {
          if (isMissing(e)) await leave(row, 'it no longer exists');
          else errors.push(`${name}: ${errorSummary(e)}`);
        }
      }
      for (const row of started) {
        try {
          const running =
            row.kind === 'vm'
              ? ['RUNNING', 'STAGING', 'PROVISIONING'].includes(
                  (await clients.getInstance(row.resource)).status,
                )
              : !atZero((await clients.getService(row.resource)).scaling) ||
                atZero((row.before as RunBefore).scaling ?? undefined);
          if (running) {
            await save(row, 'restored');
            restored.push(short(row.resource));
          } else errors.push(`${short(row.resource)}: not started yet`);
        } catch (e) {
          errors.push(`${short(row.resource)}: ${errorSummary(e)}`);
        }
      }
      actions.unshift(`restored: ${restored.length} resource(s)`);
      return errors.length
        ? {
            status: 'failed',
            actions,
            error: errors.join('; ').slice(0, 500),
          }
        : { status: 'lifted', actions };
    },
  };
}
