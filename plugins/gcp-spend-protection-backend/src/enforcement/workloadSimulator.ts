/**
 * In-memory twin of the Compute Engine and Cloud Run calls of `reversible-workload-stop`, at the HTTP boundary. As
 * Google does: an instance stop or start is an operation that takes time (`slow`, then `finish()`), carries the
 * `requestId` of its call and ignores it asked again once done; answers get lost; lists can be partial.
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Instance, RunService, ZoneOperation } from './workloadClients';

export interface SimulatedFailure {
  /** The write is applied, its answer lost. */
  after?: boolean;
  /** The call is accepted and does nothing. */
  noEffect?: boolean;
  code?: 'FORBIDDEN' | 'CONFLICT' | 'UPSTREAM_UNAVAILABLE';
  /** Only for this resource (its short name). */
  resource?: string;
  /** How many calls fail; one by default. */
  times?: number;
}

/** What a list leaves out, in each documented form. */
export interface SimulatedPartial {
  /** `items[scope].warning.code` of the instance list. */
  vmScope?: boolean;
  /** `unreachables` of the instance list. */
  vmUnreachables?: boolean;
  /** `items[scope].warning.code` of the address list. */
  addresses?: boolean;
  /** `unreachable` of the Cloud Run list. */
  run?: boolean;
}

export function createSimulatedWorkloadApi(now: () => Date = () => new Date()) {
  const vms = new Map<string, Instance>();
  const services = new Map<string, RunService>();
  const addresses: Array<{ address: string; addressType: string }> = [];
  const calls: string[] = [];
  const failures = new Map<string, SimulatedFailure>();
  const partial: SimulatedPartial = {};
  const operations: Array<
    ZoneOperation & { resource: string; done: () => void }
  > = [];
  /** Every `requestId` seen: Google may ignore one again, its operation forgotten or not. */
  const seen = new Set<string>();
  /** Instance operations stay pending until `finish()`; `fail`: how they end. */
  const slow = { stop: false, start: false, startError: '', stopError: '' };
  let seq = 0;
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  const operate = (
    resource: string,
    type: 'stop' | 'start',
    requestId: string | undefined,
    effect: boolean,
  ): ZoneOperation => {
    const vm = vms.get(resource)!;
    const again = operations.find(
      o => requestId && o.clientOperationId === requestId,
    );
    if (again) return copy({ ...again, done: undefined }) as ZoneOperation;
    if (requestId && seen.has(requestId)) {
      return { name: 'ignored', status: 'DONE' };
    }
    if (requestId && effect) seen.add(requestId);
    const op = {
      name: `operation-${++seq}`,
      status: 'RUNNING',
      operationType: type,
      targetId: vm.id,
      clientOperationId: requestId,
      resource,
      done: () => {
        if (op.status === 'DONE') return;
        op.status = 'DONE';
        const error = type === 'start' ? slow.startError : slow.stopError;
        if (error) {
          (op as ZoneOperation).error = { errors: [{ code: error }] };
          if (type === 'stop') vm.status = 'RUNNING';
          return;
        }
        if (type === 'stop') {
          vm.status = 'TERMINATED';
          vm.lastStopTimestamp = now().toISOString();
        } else {
          vm.status = 'RUNNING';
          vm.lastStartTimestamp = now().toISOString();
        }
      },
    };
    if (effect) {
      operations.push(op);
      if (type === 'stop') vm.status = 'STOPPING';
      if (!slow[type]) op.done();
    }
    return copy({ ...op, done: undefined, resource: undefined });
  };

  const request: GcpHttpClient['request'] = async (req: any) => {
    const operation = req.operation as string;
    const path = req.url.replace(/^https:\/\/[^/]+\/(compute\/)?v[12]\//, '');
    const resource = path.replace(/\/(stop|start)$/, '');
    const failure = failures.get(operation);
    const fails =
      !!failure &&
      (!failure.resource || resource.endsWith(`/${failure.resource}`));
    const fail = () => {
      failure!.times = (failure!.times ?? 1) - 1;
      if (failure!.times <= 0) failures.delete(operation);
      throw new GcpCoreError(
        failure!.code ?? 'UPSTREAM_UNAVAILABLE',
        `${operation} failed`,
      );
    };
    if (req.method !== 'GET') calls.push(`${operation} ${resource}`);
    if (fails && !failure.after && !failure.noEffect) fail();
    const effect = !(fails && failure.noEffect);
    const project = path.split('/')[1];
    const found = <T>(map: Map<string, T>): T => {
      const item = map.get(resource);
      if (!item) throw new GcpCoreError('NOT_FOUND', 'not found');
      return item;
    };
    const unreachable = { warning: { code: 'UNREACHABLE' } };
    let answer: unknown = {};
    if (operation === 'instances.aggregatedList') {
      const list = [...vms]
        .filter(([name]) => name.split('/')[1] === project)
        .map(([, vm]) => copy(vm));
      answer = {
        items: {
          'zones/any': { instances: list },
          'zones/empty': { warning: { code: 'NO_RESULTS_ON_PAGE' } },
          ...(partial.vmScope ? { 'zones/lost': unreachable } : {}),
        },
        ...(partial.vmUnreachables ? { unreachables: ['zones/lost'] } : {}),
      };
    } else if (operation === 'addresses.aggregatedList') {
      answer = {
        items: {
          'regions/any': { addresses: copy(addresses) },
          ...(partial.addresses ? { 'regions/lost': unreachable } : {}),
        },
      };
    } else if (operation === 'instances.get') {
      answer = copy(found(vms));
    } else if (operation === 'zoneOperations.list') {
      const target = String(req.query.filter).split('= ')[1];
      answer = {
        items: operations
          .filter(
            o =>
              o.targetId === target &&
              o.resource.startsWith(`${path.replace(/operations$/, '')}`),
          )
          .map(o => copy({ ...o, done: undefined, resource: undefined })),
      };
    } else if (
      operation === 'instances.stop' ||
      operation === 'instances.start'
    ) {
      found(vms);
      answer = operate(
        resource,
        operation === 'instances.stop' ? 'stop' : 'start',
        req.query?.requestId,
        effect,
      );
    } else if (operation === 'services.list') {
      answer = {
        services: [...services]
          .filter(([name]) => name.startsWith(`${path}/`.replace('//', '/')))
          .map(([, s]) => copy(s)),
        ...(partial.run ? { unreachable: ['europe-west1'] } : {}),
      };
    } else if (operation === 'services.get') {
      answer = copy(found(services));
    } else if (operation === 'services.patch') {
      const service = found(services);
      if (req.body.etag !== service.etag) {
        throw new GcpCoreError('CONFLICT', 'the service changed (etag)');
      }
      if (effect) {
        const mask = String(req.query.updateMask).split(',');
        const scaling: Record<string, unknown> = { ...service.scaling };
        for (const field of ['scalingMode', 'manualInstanceCount']) {
          if (!mask.includes(`scaling.${field}`)) continue;
          if (req.body.scaling[field] === undefined) delete scaling[field];
          else scaling[field] = req.body.scaling[field];
        }
        service.scaling = scaling;
        if (mask.includes('annotations')) {
          service.annotations = copy(req.body.annotations);
        }
        service.etag = `e${++seq}`;
        service.updateTime = now().toISOString();
      }
    }
    if (fails) {
      if (failure.after) fail();
      failures.delete(operation);
    }
    return answer as never;
  };

  return {
    http: { request } as GcpHttpClient,
    vms,
    services,
    addresses,
    operations,
    slow,
    partial,
    /** Writes asked, in order. */
    calls,
    fail(operation: string, failure: SimulatedFailure = {}) {
      failures.set(operation, { ...failure });
    },
    /**
     * Forgets every completed operation, as Compute Engine may an hour after its end.
     */
    forget() {
      for (let i = operations.length - 1; i >= 0; i--) {
        if (operations[i].status === 'DONE') operations.splice(i, 1);
      }
    },
    /** Ends the pending operations. */
    finish() {
      for (const op of operations) op.done();
    },
    addVm(project: string, name: string, extra: Partial<Instance> = {}) {
      const full = `projects/${project}/zones/europe-west1-b/instances/${name}`;
      vms.set(full, {
        id: String(1000 + ++seq),
        name,
        zone: `projects/${project}/zones/europe-west1-b`,
        machineType: `projects/${project}/zones/europe-west1-b/machineTypes/e2-medium`,
        status: 'RUNNING',
        lastStartTimestamp: '2026-01-01T00:00:00.000Z',
        disks: [{ type: 'PERSISTENT' }],
        scheduling: { provisioningModel: 'STANDARD' },
        ...extra,
      });
      return full;
    },
    addService(
      project: string,
      name: string,
      extra: Partial<RunService> = {},
      region = 'europe-west1',
    ) {
      const full = `projects/${project}/locations/${region}/services/${name}`;
      services.set(full, {
        name: full,
        uid: `uid-${++seq}`,
        etag: `e${++seq}`,
        updateTime: '2026-01-01T00:00:00.000Z',
        ...extra,
      });
      return full;
    },
  };
}
