/**
 * In-memory twin of the Compute Engine and Cloud Run calls of `reversible-workload-stop`, at the HTTP boundary.
 * Failures can be injected.
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Instance, RunService } from './workloadClients';

export interface SimulatedFailure {
  /** The write is applied, its answer lost. */
  after?: boolean;
  /** The call is accepted and does nothing. */
  noEffect?: boolean;
  code?: 'FORBIDDEN' | 'UPSTREAM_UNAVAILABLE';
  /** Only for this resource (its short name). */
  resource?: string;
}

export function createSimulatedWorkloadApi(now: () => Date = () => new Date()) {
  const vms = new Map<string, Instance>();
  const services = new Map<string, RunService>();
  const addresses: Array<{ address: string; addressType: string }> = [];
  const calls: string[] = [];
  const failures = new Map<string, SimulatedFailure>();
  let seq = 0;
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  const request: GcpHttpClient['request'] = async (req: any) => {
    const operation = req.operation as string;
    const path = req.url.replace(/^https:\/\/[^/]+\/(compute\/)?v[12]\//, '');
    const resource = path.replace(/\/(stop|start)$/, '');
    const failure = failures.get(operation);
    const fails =
      failure &&
      (!failure.resource || resource.endsWith(`/${failure.resource}`));
    const fail = () => {
      failures.delete(operation);
      throw new GcpCoreError(
        failure!.code ?? 'UPSTREAM_UNAVAILABLE',
        `${operation} failed`,
      );
    };
    if (req.method !== 'GET') calls.push(`${operation} ${resource}`);
    if (fails && !failure.after && !failure.noEffect) fail();
    const project = path.split('/')[1];
    const found = <T>(map: Map<string, T>): T => {
      const item = map.get(resource);
      if (!item) throw new GcpCoreError('NOT_FOUND', 'not found');
      return item;
    };
    let answer: unknown = {};
    if (operation === 'instances.aggregatedList') {
      const list = [...vms]
        .filter(([name]) => name.split('/')[1] === project)
        .map(([, vm]) => copy(vm));
      answer = { items: { 'zones/any': { instances: list } } };
    } else if (operation === 'addresses.aggregatedList') {
      answer = { items: { 'regions/any': { addresses: copy(addresses) } } };
    } else if (operation === 'instances.get') {
      answer = copy(found(vms));
    } else if (operation === 'instances.stop') {
      const vm = found(vms);
      if (!fails || !failure.noEffect) {
        vm.status = 'TERMINATED';
        vm.lastStopTimestamp = now().toISOString();
      }
    } else if (operation === 'instances.start') {
      const vm = found(vms);
      if (!fails || !failure.noEffect) {
        vm.status = 'RUNNING';
        vm.lastStartTimestamp = now().toISOString();
      }
    } else if (operation === 'services.list') {
      answer = {
        services: [...services]
          .filter(([name]) => name.startsWith(`${path}/`.replace('//', '/')))
          .map(([, s]) => copy(s)),
      };
    } else if (operation === 'services.get') {
      answer = copy(found(services));
    } else if (operation === 'services.patch') {
      const service = found(services);
      if (req.body.etag !== service.etag) {
        throw new GcpCoreError('CONFLICT', 'the service changed (etag)');
      }
      if (!fails || !failure.noEffect) {
        service.scaling =
          req.query.updateMask === 'scaling'
            ? copy(req.body.scaling)
            : { ...service.scaling, ...req.body.scaling };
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
    /** Writes asked, in order. */
    calls,
    fail(operation: string, failure: SimulatedFailure = {}) {
      failures.set(operation, failure);
    },
    addVm(project: string, name: string, extra: Partial<Instance> = {}) {
      const full = `projects/${project}/zones/europe-west1-b/instances/${name}`;
      vms.set(full, {
        id: String(++seq),
        name,
        zone: `projects/${project}/zones/europe-west1-b`,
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
