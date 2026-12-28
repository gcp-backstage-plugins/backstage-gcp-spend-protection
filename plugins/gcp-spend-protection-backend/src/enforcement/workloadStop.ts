/**
 * The `reversible-workload-stop` provider (issue #24, ADR 0003, decision `enforcement.cloud-run-zero`): stops running
 * Compute Engine VMs and scales Cloud Run services to zero instances, and puts back exactly what it changed.
 *
 * Rules:
 * - only a kind that the documentation says can be stopped and started again is stopped (`notRestorable`); anything
 *   else, or unknown, stays up and is named;
 * - the state before is saved before each call;
 * - whose stop it is, is proven: the operation of a VM carries the `requestId` of the call
 *   (`Operation.clientOperationId`), a Cloud Run service carries the cap id in an annotation. No delay says it;
 * - what proves a stop is saved within minutes (`followCap`): Compute Engine "retains completed operations for at least
 *   the minimum retention period of 1 hour, and up to the maximum retention period of 14 days"
 *   (https://docs.cloud.google.com/compute/docs/instances/viewing-compute-operations, read 2026-12-25). What a lift
 *   reads otherwise (the VM's id, status and last start; the service's uid, scaling and annotations) is part of the
 *   resource and lasts with it;
 * - `lifted` is said only when each resource is read back running, or is left as it is and named with the reason. A VM
 *   the cap may have stopped that stays off is never `lifted` (proposed `enforcement.workload-stop-stays-off`);
 * - a stop is `enforced` only when everything it planned reads back as stopped and every list was complete;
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
import { randomUUID } from 'node:crypto';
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
  ZoneOperation,
} from './workloadClients';

export const WORKLOAD_STOP_PROVIDER = 'reversible-workload-stop';

/** The annotation of a Cloud Run service this cap scaled to zero. */
export const CAP_ANNOTATION = 'gcp-spend-protection/cap';
/** A call asked this recently may not show anywhere yet. */
const IN_FLIGHT_MS = 2 * 60_000;
/** A lift stops here and goes on at the next try: the call has 90 seconds. */
const LIFT_BUDGET_MS = 45_000;
const MAX_NAMES = 10;

/**
 * Machine series of the Compute Engine "Machine families resource and comparison guide"
 * (https://docs.cloud.google.com/compute/docs/machine-resource, read 2026-12-25), shared-core `f1` and `g1` included.
 * A machine type of another series, a TPU among them, is not known to start again: "You can't restart TPU compute
 * instances" (https://docs.cloud.google.com/compute/docs/instances/stop-start-instance#limitations).
 */
const SERIES = new Set(
  (
    'e2 n1 n2 n2d n4 n4a n4d t2a t2d c2 c2d c3 c3d c4 c4a c4d c4n h3 h4d z3 z4d z4m ' +
    'm1 m2 m3 m4 m4n x4 x5 a2 a3 a4 a4x a5x g2 g4 f1 g1'
  ).split(' '),
);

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

/** The series of a machine type URL; `custom-…` is N1. */
const seriesOf = (machineType: string | undefined) => {
  const type = machineType?.split('/').pop();
  if (!type || type.endsWith('-metal')) return undefined;
  const first = type.split('-')[0];
  return first === 'custom' ? 'n1' : first;
};

/**
 * Why a running VM is not one the documentation says can be stopped and started again as it was; undefined when it is.
 * What a field does not say is a reason to leave the VM up.
 */
export function notRestorable(
  vm: Instance,
  reserved: ReadonlySet<string>,
): string | undefined {
  // First: what most VMs with a public address have. Released on stop
  // (https://docs.cloud.google.com/compute/docs/instances/instance-lifecycle).
  for (const nic of vm.networkInterfaces ?? []) {
    for (const access of nic.accessConfigs ?? []) {
      if (access.natIP && !reserved.has(access.natIP)) {
        return 'temporary public address';
      }
    }
    if (nic.ipv6AccessConfigs?.length) return 'external IPv6 address';
  }
  const series = seriesOf(vm.machineType);
  if (!series || !SERIES.has(series)) return 'TPU or unknown machine type';
  // A group may recreate or revert a VM changed by the instances API
  // (https://docs.cloud.google.com/compute/docs/instance-groups/working-with-managed-instances).
  if (
    vm.metadata?.items?.some(
      i =>
        i.key === 'created-by' && i.value?.includes('/instanceGroupManagers/'),
    )
  ) {
    return 'managed instance group';
  }
  // Data is lost on stop (https://docs.cloud.google.com/compute/docs/disks/local-ssd).
  if (vm.disks?.some(d => d.type === 'SCRATCH')) return 'Local SSD';
  if (!vm.disks?.length || vm.disks.some(d => d.type !== 'PERSISTENT')) {
    return 'unknown disk';
  }
  // Starting needs the key, which the plugin does not have (stop-start-instance, "Restart a compute instance").
  if (
    vm.disks.some(d => d.diskEncryptionKey && !d.diskEncryptionKey.kmsKeyName)
  ) {
    return 'customer-supplied encryption key';
  }
  // Spot and preemptible: no guaranteed capacity (https://docs.cloud.google.com/compute/docs/instances/create-use-spot).
  const s = vm.scheduling;
  if (
    s?.preemptible ||
    (s?.provisioningModel && s.provisioningModel !== 'STANDARD')
  ) {
    return 'Spot or other non-standard provisioning';
  }
  // Stopped or deleted by Google (https://docs.cloud.google.com/compute/docs/instances/limit-vm-runtime).
  if (s?.terminationTime || s?.maxRunDuration || s?.instanceTerminationAction) {
    return 'run time limit';
  }
  // Proposed (`enforcement.workload-stop-excluded`): a schedule would start or stop it behind the cap
  // (https://docs.cloud.google.com/compute/docs/instances/schedule-instance-start-stop).
  if (vm.resourcePolicies?.length) return 'instance schedule or other policy';
  // Proposed: a cluster node, labelled by the service
  // (https://docs.cloud.google.com/dataproc/docs/guides/creating-managing-labels).
  if (vm.labels?.['goog-dataproc-cluster-name']) return 'Dataproc node';
  return undefined;
}

const atZero = (scaling: Record<string, unknown> | undefined) =>
  scaling?.scalingMode === 'MANUAL' &&
  Number(scaling.manualInstanceCount ?? 0) === 0;

const STARTING = ['PROVISIONING', 'STAGING'];
const STOPPING = ['STOPPING', 'PENDING_STOP'];
/** An operation not listed this long after its call is not looked for anymore. */
const NEVER_LISTED_MS = 10 * 60_000;
/** A `requestId` is not sent again once Google may have forgotten its operation. */
const REQUEST_REUSE_MS = 30 * 60_000;
/** A VM that stays off is looked at again this often: started by hand, it leaves the list. */
const STAYS_OFF_RETRY_S = 300;
/** Failed starts are asked again this long at most (proposed, `enforcement.workload-start-limit`). */
const START_GIVE_UP_MS = 7 * 24 * 3_600_000;
const UNPROVEN = 'nothing proves that this cap stopped it';
/** The waits after failed starts: 5 minutes, doubled, at most 6 hours. */
const startWaitMs = (failures: number) =>
  Math.min(5 * 2 ** Math.max(0, failures - 1), 360) * 60_000;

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

const failedWith = (op: ZoneOperation) =>
  op.error?.errors?.map(e => e.code ?? e.message).join(', ') || undefined;

export interface WorkloadStopDeps {
  clients: ReturnType<typeof createWorkloadClients>;
  records: WorkloadStopStore;
  config: () => WorkloadStopConfig | undefined;
  /** The project as the inventory says it now. */
  lookup: (projectId: string) => Promise<InventoryProject | undefined>;
  logger: LoggerService;
  now: () => Date;
}

/** `n resource(s): a, b, c (+m more)`. */
const named = (names: string[]) =>
  `${names.slice(0, MAX_NAMES).join(', ')}${
    names.length > MAX_NAMES ? ` (+${names.length - MAX_NAMES} more)` : ''
  }`;

const byReason = (kept: Array<{ name: string; reason: string }>) => {
  const groups = new Map<string, string[]>();
  for (const k of kept) {
    groups.set(k.reason, [...(groups.get(k.reason) ?? []), k.name]);
  }
  return groups;
};

interface Survey {
  stoppable: Array<{
    resource: string;
    kind: WorkloadStop['kind'];
    before: WorkloadStop['before'];
    service?: RunService;
  }>;
  /** Left running, each with why. */
  kept: Array<{ name: string; reason: string }>;
  /** What could not be listed: the survey is partial. */
  missing: string[];
  /** Every running VM and every service listed, for what was planned before. */
  seen: Map<string, { vm?: Instance; service?: RunService }>;
}

/** What a cap would stop in the project, and what it would leave up. Reads only. */
export async function surveyWorkloads(
  clients: ReturnType<typeof createWorkloadClients>,
  config: WorkloadStopConfig,
  projectId: string,
): Promise<Survey> {
  const survey: Survey = {
    stoppable: [],
    kept: [],
    missing: [],
    seen: new Map(),
  };
  const excluded = (labels: Record<string, string> | undefined) =>
    Object.prototype.hasOwnProperty.call(labels ?? {}, config.excludeLabel);
  if (config.computeEngine) {
    try {
      const [vms, addresses] = await Promise.all([
        clients.listInstances(projectId),
        clients.listAddresses(projectId),
      ]);
      survey.missing.push(
        ...vms.unreachable.map(u => `VMs of ${u}`),
        ...addresses.unreachable.map(u => `addresses of ${u}`),
      );
      const reserved = new Set(
        addresses.items
          .filter(a => a.addressType !== 'INTERNAL' && a.address)
          .map(a => a.address!),
      );
      for (const vm of vms.items) {
        const resource = vmName(projectId, vm);
        survey.seen.set(resource, { vm });
        if (vm.status === 'REPAIRING') {
          survey.kept.push({ name: vm.name, reason: 'being repaired' });
          continue;
        }
        if (STARTING.includes(vm.status)) {
          // Not running yet, and about to be: the stop is not complete without it.
          survey.missing.push(`${vm.name} is still starting`);
          continue;
        }
        if (vm.status !== 'RUNNING') continue;
        const reason = excluded(vm.labels)
          ? 'excluded by label'
          : notRestorable(vm, reserved);
        if (reason) {
          survey.kept.push({ name: vm.name, reason });
          continue;
        }
        survey.stoppable.push({
          resource,
          kind: 'vm',
          before: {
            v: 1,
            id: vm.id,
            lastStartTimestamp: vm.lastStartTimestamp ?? null,
          },
        });
      }
    } catch (e) {
      survey.missing.push(`Compute Engine (${errorSummary(e)})`);
    }
  }
  for (const region of config.cloudRunRegions) {
    try {
      const services = await clients.listServices(projectId, region);
      survey.missing.push(
        ...services.unreachable.map(u => `Cloud Run of ${u}`),
      );
      for (const service of services.items) {
        survey.seen.set(service.name, { service });
        if (atZero(service.scaling)) continue;
        if (excluded(service.labels)) {
          survey.kept.push({
            name: short(service.name),
            reason: 'excluded by label',
          });
          continue;
        }
        survey.stoppable.push({
          resource: service.name,
          kind: 'run',
          before: { v: 1, uid: service.uid, scaling: service.scaling ?? null },
          service,
        });
      }
    } catch (e) {
      survey.missing.push(`Cloud Run in ${region} (${errorSummary(e)})`);
    }
  }
  return survey;
}

/** What a cap would do now, as the page says it before the cap. */
export interface WorkloadPreview {
  wouldStop: number;
  /** Count by reason, the temporary public address first. */
  wouldStayUp: Array<{ reason: string; count: number }>;
  /** Not everything could be listed. */
  partial: boolean;
}

export async function previewWorkloads(
  clients: ReturnType<typeof createWorkloadClients>,
  config: WorkloadStopConfig,
  projectId: string,
): Promise<WorkloadPreview> {
  const survey = await surveyWorkloads(clients, config, projectId);
  const first = 'temporary public address';
  return {
    wouldStop: survey.stoppable.length,
    wouldStayUp: [...byReason(survey.kept)]
      .map(([reason, names]) => ({ reason, count: names.length }))
      .sort(
        (a, b) =>
          Number(b.reason === first) - Number(a.reason === first) ||
          b.count - a.count,
      ),
    partial: !!survey.missing.length,
  };
}

const GIVE_BACK =
  'Give the plugin back the permission to read and change what it cannot restore, or restore it by hand, or have FinOps release the cap.';
/** Marks a restore fault that a later read did not meet: no longer true, but already said. */
const PASSED = 'passed: ';
const hasPassed = (why: string | null | undefined) => !!why?.startsWith(PASSED);
const passed = (why: string | null | undefined) =>
  why && !hasPassed(why) ? `${PASSED}${why}` : why;

/** One line for each resource a lift left as it is, with why. */
const leftAsItIs = (rows: WorkloadStop[]) =>
  rows
    .filter(r => r.state === 'left' && r.restoreError && !r.startError)
    .map(r => `${short(r.resource)}: left as it is, ${r.restoreError}`);

export function createWorkloadStopProvider(
  deps: WorkloadStopDeps,
): GcpSpendEnforcementProvider & {
  /** For a release, from the records alone. */
  stillOff(capId: string): Promise<string[]>;
} {
  const { clients, records, logger } = deps;
  const recent = (at: Date | null) =>
    !!at && deps.now().getTime() - at.getTime() < IN_FLIGHT_MS;
  const save = (row: WorkloadStop, change: Partial<WorkloadStop>) =>
    records.save({ ...row, ...change, updatedAt: deps.now() });
  /** The operation of this row's stop; undefined when Google holds none. */
  const stopOperation = (row: WorkloadStop) =>
    row.requestId
      ? clients.findOperation(
          row.resource,
          (row.before as VmBefore).id,
          row.requestId,
        )
      : Promise.resolve(undefined);

  /**
   * Looks for the operation of a VM's stop and keeps what it proves. True once it can never be proven, or is.
   */
  const prove = async (row: WorkloadStop): Promise<WorkloadStop> => {
    if (row.kind !== 'vm' || row.proven || row.unprovable) return row;
    const op = await stopOperation(row);
    let change: Partial<WorkloadStop> | undefined;
    if (op?.status === 'DONE') {
      change = failedWith(op)
        ? { unprovable: true }
        : { proven: true, state: 'stopped' };
    } else if (
      !op &&
      !!row.askedAt &&
      deps.now().getTime() - row.askedAt.getTime() > NEVER_LISTED_MS
    ) {
      change = { unprovable: true };
    }
    if (!change) return row;
    await save(row, change);
    return { ...row, ...change };
  };

  return {
    id: WORKLOAD_STOP_PROVIDER,
    reversible: true,

    async followCap(_projectId, { capId, signal }) {
      for (const row of await records.list(capId)) {
        if (signal.aborted) return;
        if (row.state !== 'stopped' && row.state !== 'planned') continue;
        try {
          await prove(row);
        } catch (e) {
          logger.warn(
            `${WORKLOAD_STOP_PROVIDER}: stop of ${short(
              row.resource,
            )} not followed: ${errorSummary(e)}`,
          );
        }
      }
    },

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
      const survey = await surveyWorkloads(clients, config, projectId);
      const errors = survey.missing.map(m => `not listed: ${m}`);
      const kept = [...survey.kept];

      /** What to stop now, with the state before of each. */
      const plan: Array<{ stop: WorkloadStop; service?: RunService }> = [];
      for (const found of survey.stoppable) {
        const row = known.get(found.resource);
        // Running again after this cap stopped it: somebody's, left alone.
        const startedSince =
          row &&
          (row.state === 'left' ||
            (row.state === 'stopped' &&
              (row.kind === 'run' ||
                (row.before as VmBefore).lastStartTimestamp !==
                  (found.before as VmBefore).lastStartTimestamp)));
        if (startedSince) {
          await save(row, { state: 'left' });
          kept.push({
            name: short(found.resource),
            reason: 'started again by hand',
          });
          continue;
        }
        const stop: WorkloadStop = {
          capId,
          resource: found.resource,
          projectId,
          kind: found.kind,
          state: 'planned',
          // Read again while nothing of this cap is applied: what somebody changed meanwhile is the state before.
          before: found.before,
          // The same request again is ignored by Google once done; after a refusal, a new one.
          requestId:
            row?.state === 'planned' &&
            row.requestId &&
            deps.now().getTime() - (row.askedAt?.getTime() ?? 0) <
              REQUEST_REUSE_MS
              ? row.requestId
              : randomUUID(),
          askedAt: row?.askedAt ?? null,
          updatedAt: deps.now(),
        };
        plan.push({ stop, service: found.service });
      }
      const within = plan.slice(0, config.maxResources);
      if (plan.length > within.length) {
        errors.push(
          `${plan.length - within.length} resource(s) above maxResources`,
        );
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
        const asked = { ...stop, askedAt: deps.now() };
        // The state before is saved before the call.
        await save(asked, {});
        try {
          if (stop.kind === 'vm') {
            await clients.stopInstance(stop.resource, stop.requestId!);
          } else {
            await clients.patchScaling(
              service!,
              { scalingMode: 'MANUAL', manualInstanceCount: 0 },
              { ...service!.annotations, [CAP_ANNOTATION]: capId },
            );
          }
          await save(asked, { state: 'stopped' });
        } catch (e) {
          if (refused(e)) await save(asked, { state: 'refused' });
          errors.push(`${short(stop.resource)}: ${errorSummary(e)}`);
        }
      }

      // Accepted is not done: read back. A lost answer is settled here too.
      const stopped: string[] = [];
      /** Errors that are only a shutdown still going on. */
      let shuttingDown = 0;
      for (const row of await records.list(capId)) {
        if (row.state !== 'stopped' && row.state !== 'planned') continue;
        const name = short(row.resource);
        try {
          if (row.kind === 'vm') {
            const vm = await clients.getInstance(row.resource);
            if (vm.status === 'TERMINATED' || STOPPING.includes(vm.status)) {
              await save(row, { state: 'stopped' });
              // Kept now: Google may forget the operation within the hour.
              await prove({ ...row, state: 'stopped' });
              if (vm.status === 'TERMINATED') stopped.push(name);
              else {
                shuttingDown++;
                errors.push(`${name}: still shutting down`);
              }
            } else errors.push(`${name}: still running`);
          } else if (atZero((await clients.getService(row.resource)).scaling)) {
            await save(row, { state: 'stopped' });
            stopped.push(name);
          } else errors.push(`${name}: still running`);
        } catch (e) {
          if (!isMissing(e)) errors.push(`${name}: ${errorSummary(e)}`);
        }
      }
      const actions = [
        ...(stopped.length ? [`stopped: ${named(stopped)}`] : []),
        ...[...byReason(kept)].map(
          ([reason, names]) => `left running (${reason}): ${named(names)}`,
        ),
      ];
      const preState = { stopped: stopped.length, keptRunning: kept.length };
      const applied = (await records.list(capId)).some(
        r => r.state === 'stopped' || r.state === 'planned',
      );
      if (errors.length) {
        logger.warn(
          `${WORKLOAD_STOP_PROVIDER}: ${projectId}: ${errors.join('; ')}`,
        );
        return {
          status: 'failed',
          nothingApplied: !applied,
          actions,
          error: errors.join('; ').slice(0, 500),
          ...(shuttingDown === errors.length ? { pending: true } : {}),
          preState,
        };
      }
      // Proposed (`enforcement.workload-stop-nothing`): a cap that stopped nothing is not one.
      if (!applied) {
        return {
          ...nothing(
            kept.length
              ? `nothing could be stopped: ${[...byReason(kept)]
                  .map(([reason, names]) => `${names.length} ${reason}`)
                  .join(', ')}`
              : 'nothing is running that this provider stops',
          ),
          actions,
          preState,
        };
      }
      return { status: 'enforced', actions, preState };
    },

    async liftCap(projectId, _actor, { capId, signal, askedByPerson }) {
      // From now on no enforce of this cap stops anything.
      await records.askLift(capId, projectId, deps.now());
      const began = deps.now().getTime();
      const errors: string[] = [];
      /** Still under way at Google. */
      const waiting: string[] = [];
      const restored: string[] = [];
      /** Faults said before, gone at a good read, and back now. */
      const returned = new Set<string>();
      let nextStart: number | undefined;
      let remaining = 0;
      const leave = async (row: WorkloadStop, why: string) => {
        // The reason is kept: the resource is named at every end until it is read running.
        await save(row, {
          state: 'left',
          startError: null,
          restoreError: why,
        });
      };
      const back = async (row: WorkloadStop) => {
        await save(row, { state: 'restored', restoreError: null });
        restored.push(short(row.resource));
      };
      const notBefore = (at: Date) => {
        nextStart = Math.min(nextStart ?? at.getTime(), at.getTime());
      };
      /**
       * Capacity, quota or a refusal: asked again with a new request, later each time. A failure that comes while the
       * next automatic try is still ahead is of a try a person asked for: it counts for nothing and pushes nothing back.
       */
      const startFailed = async (row: WorkloadStop, why: string) => {
        const ahead =
          row.startAfter && row.startAfter.getTime() > deps.now().getTime();
        const failures = (row.startFailures ?? 0) + (ahead ? 0 : 1);
        const startAfter = ahead
          ? row.startAfter!
          : new Date(deps.now().getTime() + startWaitMs(failures));
        const next = {
          startRequestId: null,
          startFailures: failures,
          startAfter,
          startFailedSince: row.startFailedSince ?? deps.now(),
          startError: why,
        };
        await save(row, next);
        notBefore(startAfter);
        return { ...row, ...next };
      };

      const givenUp = (row: WorkloadStop) =>
        !!row.startFailedSince &&
        deps.now().getTime() - row.startFailedSince.getTime() >=
          START_GIVE_UP_MS;

      const liftVm = async (stored: WorkloadStop) => {
        const name = short(stored.resource);
        const before = stored.before as VmBefore;
        const row = await prove(stored);
        const vm = await clients.getInstance(row.resource);
        if (vm.id !== before.id) return leave(row, 'it was recreated');
        const sameStart =
          (vm.lastStartTimestamp ?? null) === before.lastStartTimestamp;
        if (!row.proven && !row.unprovable) {
          waiting.push(
            vm.status === 'RUNNING'
              ? `${name}: its stop may still be on its way`
              : `${name}: its stop is still under way`,
          );
          return undefined;
        }
        if (vm.status === 'RUNNING') return back(row);
        if (STARTING.includes(vm.status)) {
          waiting.push(`${name}: still starting`);
          return undefined;
        }
        if (STOPPING.includes(vm.status)) {
          waiting.push(`${name}: still shutting down`);
          return undefined;
        }
        // Somebody started it since: what it is now is theirs.
        if (!sameStart) {
          return leave(row, 'it was started and stopped again since');
        }
        if (!row.proven || vm.status !== 'TERMINATED') {
          await save(row, { startError: UNPROVEN, startFailedSince: null });
          return undefined;
        }
        const label = deps.config()?.excludeLabel;
        if (
          label &&
          Object.prototype.hasOwnProperty.call(vm.labels ?? {}, label)
        ) {
          return leave(row, 'it has the exclusion label since');
        }
        let current = row;
        if (current.startRequestId) {
          const start = await clients.findOperation(
            row.resource,
            before.id,
            current.startRequestId,
          );
          if (start && start.status !== 'DONE') {
            waiting.push(`${name}: its start is still under way`);
            return undefined;
          }
          const why = start && failedWith(start);
          if (why) {
            current = await startFailed(current, why);
            // A person who asks is not answered with the failure of an earlier try.
            if (!askedByPerson) return undefined;
          }
          // Long asked and nothing came of it, the operation forgotten: a new request.
          if (
            !start &&
            deps.now().getTime() - (current.startAskedAt?.getTime() ?? 0) >
              REQUEST_REUSE_MS
          ) {
            current = { ...current, startRequestId: null };
          }
        }
        // Seven days asked: not asked again, and the cap stays unsettled (`workload-start-limit`).
        if (givenUp(current) && !askedByPerson) {
          return save(current, { startRequestId: null });
        }
        if (
          !askedByPerson &&
          current.startAfter &&
          current.startAfter.getTime() > deps.now().getTime()
        ) {
          notBefore(current.startAfter);
          return undefined;
        }
        const asked = {
          ...current,
          startRequestId: current.startRequestId ?? randomUUID(),
          startAskedAt: current.startRequestId
            ? current.startAskedAt
            : deps.now(),
        };
        await save(asked, {});
        try {
          await clients.startInstance(row.resource, asked.startRequestId);
        } catch (e) {
          // A refusal of one VM spends no attempt of the lift: the others go on.
          if (!refused(e) || isMissing(e)) throw e;
          await startFailed(asked, errorSummary(e));
          return undefined;
        }
        const after = await clients.getInstance(row.resource);
        if (after.status === 'RUNNING') return back(asked);
        waiting.push(`${name}: its start is not visible yet`);
        return undefined;
      };

      const liftService = async (row: WorkloadStop) => {
        const name = short(row.resource);
        const before = row.before as RunBefore;
        const service = await clients.getService(row.resource);
        if (service.uid !== before.uid) return leave(row, 'it was recreated');
        const previous = before.scaling ?? {};
        const mode = previous.scalingMode ?? 'AUTOMATIC';
        const count = previous.manualInstanceCount;
        if (!atZero(service.scaling)) {
          const scaling = service.scaling ?? {};
          return (scaling.scalingMode ?? 'AUTOMATIC') === mode &&
            scaling.manualInstanceCount === count
            ? back(row)
            : leave(row, 'its scaling was changed since');
        }
        // Read back as ours when it was stopped; otherwise the mark says so.
        if (
          row.state === 'planned' &&
          service.annotations?.[CAP_ANNOTATION] !== capId
        ) {
          if (recent(row.askedAt)) {
            waiting.push(`${name}: its stop may still be on its way`);
            return undefined;
          }
          return leave(row, 'it is at zero and nothing proves this cap set it');
        }
        const { [CAP_ANNOTATION]: _mark, ...annotations } =
          service.annotations ?? {};
        await clients.patchScaling(
          service,
          {
            scalingMode: mode,
            ...(count === undefined ? {} : { manualInstanceCount: count }),
          },
          annotations,
        );
        const after = await clients.getService(row.resource);
        if (!atZero(after.scaling) || atZero(previous)) return back(row);
        waiting.push(`${name}: its scaling is not visible yet`);
        return undefined;
      };

      /** A resource left as it is stops being named only once a reading proves that it runs. */
      const lookAtLeft = async (row: WorkloadStop) => {
        try {
          if (row.kind === 'vm') {
            const vm = await clients.getInstance(row.resource);
            const before = row.before as VmBefore;
            if (vm.id === before.id && vm.status === 'RUNNING') await back(row);
          } else {
            const service = await clients.getService(row.resource);
            const before = row.before as RunBefore;
            if (service.uid === before.uid && !atZero(service.scaling)) {
              await back(row);
            }
          }
        } catch (e) {
          deps.logger.warn(
            `${short(row.resource)}: left as it is, not read: ${errorSummary(
              e,
            )}`,
          );
        }
      };

      for (const row of await records.list(capId)) {
        const name = short(row.resource);
        if (
          row.state === 'left' &&
          row.restoreError &&
          !row.startError &&
          row.before.v === 1 &&
          !signal.aborted &&
          deps.now().getTime() - began <= LIFT_BUDGET_MS
        ) {
          await lookAtLeft(row);
          continue;
        }
        // Given up by an earlier version: held like the others until somebody settles it.
        if (row.state === 'left' && row.startError) {
          row.state = 'stopped';
          await save(row, {});
        }
        if (row.state !== 'stopped' && row.state !== 'planned') continue;
        if (signal.aborted || deps.now().getTime() - began > LIFT_BUDGET_MS) {
          remaining++;
          continue;
        }
        if (row.before.v !== 1) {
          const why = 'saved by a newer version, restore it by hand';
          errors.push(`${name}: ${why}`);
          await save(row, { restoreError: why });
          continue;
        }
        try {
          if (row.kind === 'vm') await liftVm(row);
          else await liftService(row);
          // Read without a fault this time: what could not be read or restored before is no longer true.
          if (row.restoreError) {
            const now = (await records.list(capId)).find(
              r => r.resource === row.resource,
            );
            if (now && (now.state === 'stopped' || now.state === 'planned')) {
              // Kept, marked: a fault that returns is not mailed again.
              await save(now, { restoreError: passed(now.restoreError) });
            }
          }
        } catch (e) {
          if (isMissing(e)) await leave(row, 'it no longer exists');
          else {
            const why = errorSummary(e);
            errors.push(`${name}: ${why}`);
            // Read again: a start may have recorded something in this pass.
            const now = (await records.list(capId)).find(
              r => r.resource === row.resource,
            );
            if (hasPassed(row.restoreError)) returned.add(row.resource);
            await save(now ?? row, { restoreError: why });
          }
        }
      }
      if (remaining) {
        waiting.push(
          `${remaining} more resource(s) to restore at the next try`,
        );
      }
      // From what is recorded, so that the list is the same whatever this pass could read.
      const after = await records.list(capId);
      const off = after.filter(
        r => r.startError && (r.state === 'stopped' || r.state === 'planned'),
      );
      const left = leftAsItIs(after);
      const failing = off.filter(r => r.startFailedSince);
      const down = failing
        .filter(r => !givenUp(r))
        .map(
          r => `${short(r.resource)} could not be started (${r.startError}).`,
        );
      const abandoned = failing
        .filter(givenUp)
        .map(
          r =>
            `${short(
              r.resource,
            )} stays off, not started by the plugin anymore: it could not be started for 7 days (${
              r.startError
            }).`,
        );
      const unproven = off
        .filter(r => !r.startFailedSince)
        .map(r => `${short(r.resource)} stays off: ${UNPROVEN}.`);
      // Whatever the kind and the reason, a resource still stopped is named until it is restored or left.
      const cannot = (r: WorkloadStop) =>
        `${short(
          r.resource,
        )} stays off, the plugin cannot read or restore it (${
          r.restoreError
        }).`;
      const faulty = after.filter(
        r =>
          r.restoreError &&
          !hasPassed(r.restoreError) &&
          (r.state === 'stopped' || r.state === 'planned'),
      );
      const unrestored = faulty.map(cannot);
      /** Lines of the report that are no news, for the mail. */
      const saidBefore = [
        ...faulty.filter(r => returned.has(r.resource)).map(cannot),
        ...(returned.size ? [GIVE_BACK] : []),
      ];
      // What to do comes first: a long list is cut at its end.
      const needs = [
        ...(off.length
          ? [
              'Free capacity or quota, or grant the permission a start needs, then start them in Compute Engine if they should run, or have FinOps release the cap.',
            ]
          : []),
        ...(abandoned.length
          ? [
              'No new cap is applied to this project until they run again or FinOps releases the cap.',
            ]
          : []),
        ...(down.length
          ? [
              'The plugin asks again, at most every 6 hours, for 7 days after the first failure.',
            ]
          : []),
        ...(unrestored.length ? [GIVE_BACK] : []),
        ...unrestored,
        ...unproven,
        ...down,
        ...abandoned,
      ];
      if (needs.length) {
        needs.push(
          'The lift covers the cap as it was when a person last asked it: a higher one saved or merged since applies once every resource is settled, unless someone asks the lift again.',
        );
      }
      const actions = [
        ...(restored.length ? [`running again: ${named(restored)}`] : []),
        ...left,
        ...waiting,
        ...needs,
      ];
      if (!errors.length && !waiting.length && !off.length) {
        // From the records: an earlier try may have started a machine and never been recorded, and what was said
        // before ("could not be started") is replaced only by a report.
        const running = after
          .filter(r => r.state === 'restored')
          .map(r => short(r.resource));
        const report = [
          ...(running.length ? [`running again: ${named(running)}`] : []),
          ...left,
        ];
        return {
          status: 'lifted',
          actions,
          ...(report.length ? { report: report.join('\n') } : {}),
        };
      }
      const wait = () => {
        if (waiting.length) return 60;
        if (nextStart === undefined) return STAYS_OFF_RETRY_S;
        const toStart = Math.ceil((nextStart - deps.now().getTime()) / 1000);
        return Math.min(STAYS_OFF_RETRY_S, Math.max(60, toStart));
      };
      return {
        status: 'failed',
        actions,
        error: [...errors, ...needs, ...waiting].join('; ').slice(0, 500),
        // While something is under way, held or will be asked again, no attempt of the lift is spent.
        ...(errors.length && !waiting.length && !off.length
          ? {}
          : { retryAfterSeconds: wait() }),
        ...(needs.length ? { report: [...needs, ...left].join('\n') } : {}),
        saidBefore,
      };
    },

    /** What the records say was not restored, for a release: no call to Google, and no promise of one. */
    async stillOff(capId: string): Promise<string[]> {
      const rows = await records.list(capId);
      return [
        ...rows
          .filter(r => r.state === 'stopped')
          .map(r => {
            const why =
              r.startError ??
              (hasPassed(r.restoreError) ? null : r.restoreError);
            return `${short(r.resource)} stays off${why ? ` (${why})` : ''}.`;
          }),
        ...rows
          .filter(r => r.state === 'planned')
          .map(
            r =>
              `${short(
                r.resource,
              )} may still be off: nothing read it running since the cap.`,
          ),
        ...leftAsItIs(rows),
      ];
    },
  };
}
