/**
 * The calls `reversible-workload-stop` makes, over gcp-core's authenticated HTTP client. Paths and fields from the
 * discovery documents, read 2026-12-25: Compute Engine v1 (revision 20261210: `instances.aggregatedList`,
 * `instances.get`, `instances.stop` and `instances.start` with `requestId`, `zoneOperations.get` and `list` (an
 * operation carries the `requestId` of its call as `clientOperationId`), `addresses.aggregatedList`, their `warning`
 * and `unreachables`) and Cloud Run Admin v2 (revision
 * 20261211: `projects.locations.services.list`, `get`, `patch` with `updateMask`; "Manual scaling",
 * https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling). Nothing here deletes anything.
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';

/** The fields of a Compute Engine `Instance` the provider reads. */
export interface Instance {
  id: string;
  name: string;
  zone: string;
  status: string;
  labels?: Record<string, string>;
  metadata?: { items?: Array<{ key: string; value?: string }> };
  disks?: Array<{
    type?: string;
    diskEncryptionKey?: { kmsKeyName?: string; sha256?: string };
  }>;
  scheduling?: {
    preemptible?: boolean;
    provisioningModel?: string;
    terminationTime?: string;
    maxRunDuration?: unknown;
    instanceTerminationAction?: string;
  };
  networkInterfaces?: Array<{
    accessConfigs?: Array<{ natIP?: string }>;
    ipv6AccessConfigs?: unknown[];
  }>;
  lastStartTimestamp?: string;
  lastStopTimestamp?: string;
  /** URL of the machine type. */
  machineType?: string;
  /** Resource policies, instance schedules among them. */
  resourcePolicies?: string[];
}

/** The fields of a zonal `Operation` the provider reads. */
export interface ZoneOperation {
  name: string;
  status: string;
  operationType?: string;
  targetId?: string;
  clientOperationId?: string;
  error?: { errors?: Array<{ code?: string; message?: string }> };
}

/** The fields of a Cloud Run `Service` the provider reads. */
export interface RunService {
  name: string;
  uid: string;
  etag?: string;
  updateTime?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  scaling?: Record<string, unknown>;
}

const COMPUTE = 'https://compute.googleapis.com/compute/v1';
const RUN = 'https://run.googleapis.com/v2';
const MAX_PAGES = 20;
const SEGMENT = '[a-z0-9]([-a-z0-9]*[a-z0-9])?';
const VM = new RegExp(
  `^projects/${SEGMENT}/zones/${SEGMENT}/instances/${SEGMENT}$`,
);
const SERVICE = new RegExp(
  `^projects/${SEGMENT}/locations/${SEGMENT}/services/${SEGMENT}$`,
);
const checked = (pattern: RegExp, name: string) => {
  if (!pattern.test(name)) {
    throw new GcpCoreError('INVALID_REQUEST', 'not a resource name');
  }
  return name;
};

export function createWorkloadClients(http: GcpHttpClient) {
  const pages = async <T extends { nextPageToken?: string }>(
    url: string,
    target: string,
    operation: string,
    query: Record<string, string | number | boolean>,
  ): Promise<T[]> => {
    const all: T[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await http.request<T>({
        method: 'GET',
        url,
        query: { ...query, pageToken },
        target,
        operation,
        origin: 'JOB',
      });
      all.push(res);
      if (!res.nextPageToken) return all;
      pageToken = res.nextPageToken;
    }
    throw new GcpCoreError('UPSTREAM_UNAVAILABLE', `${operation}: too long`);
  };
  const aggregated = async <T>(
    project: string,
    resource: 'instances' | 'addresses',
  ) => {
    type Warning = { code?: string };
    const answers = await pages<{
      items?: Record<string, Record<string, unknown>>;
      unreachables?: string[];
      warning?: Warning;
      nextPageToken?: string;
    }>(
      `${COMPUTE}/projects/${project}/aggregated/${resource}`,
      'compute',
      `${resource}.aggregatedList`,
      { maxResults: 500, returnPartialSuccess: true },
    );
    /** A warning other than an empty scope says that something is missing. */
    const missing = (warning: unknown) => {
      const code = (warning as Warning | undefined)?.code;
      return code && code !== 'NO_RESULTS_ON_PAGE' ? code : undefined;
    };
    const items: T[] = [];
    /** What Google could not list: the answer is partial. */
    const unreachable: string[] = [];
    for (const answer of answers) {
      unreachable.push(...(answer.unreachables ?? []));
      const top = missing(answer.warning);
      if (top) unreachable.push(top);
      for (const [scope, value] of Object.entries(answer.items ?? {})) {
        const code = missing(value.warning);
        if (code) unreachable.push(`${scope}: ${code}`);
        items.push(...((value[resource] ?? []) as T[]));
      }
    }
    return { items, unreachable };
  };
  /** `projects/<p>/zones/<z>` of an instance name. */
  const zoneOf = (name: string) =>
    checked(VM, name).split('/').slice(0, 4).join('/');
  return {
    listInstances: (project: string) =>
      aggregated<Instance>(project, 'instances'),
    listAddresses: (project: string) =>
      aggregated<{ address?: string; addressType?: string }>(
        project,
        'addresses',
      ),
    getInstance: (name: string) =>
      http.request<Instance>({
        method: 'GET',
        url: `${COMPUTE}/${checked(VM, name)}`,
        target: 'compute',
        operation: 'instances.get',
        origin: 'JOB',
      }),
    /** Accepted, not waited for. `requestId` marks the operation as this call's. */
    stopInstance: (name: string, requestId: string) =>
      http.request<ZoneOperation>({
        method: 'POST',
        url: `${COMPUTE}/${checked(VM, name)}/stop`,
        query: { requestId },
        target: 'compute',
        operation: 'instances.stop',
        origin: 'JOB',
      }),
    startInstance: (name: string, requestId: string) =>
      http.request<ZoneOperation>({
        method: 'POST',
        url: `${COMPUTE}/${checked(VM, name)}/start`,
        query: { requestId },
        target: 'compute',
        operation: 'instances.start',
        origin: 'JOB',
      }),
    /** The operation of the call marked `requestId`; undefined when Google holds none. */
    async findOperation(name: string, targetId: string, requestId: string) {
      const answers = await pages<{
        items?: ZoneOperation[];
        nextPageToken?: string;
      }>(
        `${COMPUTE}/${zoneOf(name)}/operations`,
        'compute',
        'zoneOperations.list',
        { maxResults: 500, filter: `targetId = ${targetId}` },
      );
      return answers
        .flatMap(a => a.items ?? [])
        .find(o => o.clientOperationId === requestId);
    },
    async listServices(project: string, region: string) {
      const answers = await pages<{
        services?: RunService[];
        unreachable?: string[];
        nextPageToken?: string;
      }>(
        `${RUN}/projects/${project}/locations/${region}/services`,
        'run',
        'services.list',
        { pageSize: 100 },
      );
      return {
        items: answers.flatMap(a => a.services ?? []),
        unreachable: answers.flatMap(a => a.unreachable ?? []),
      };
    },
    getService: (name: string) =>
      http.request<RunService>({
        method: 'GET',
        url: `${RUN}/${checked(SERVICE, name)}`,
        target: 'run',
        operation: 'services.get',
        origin: 'JOB',
      }),
    /**
     * The scaling mode and the instance count only (never the minimum or maximum somebody may have changed), with the
     * annotations that carry the mark. The etag refuses a service changed in between.
     */
    patchScaling: (
      service: RunService,
      scaling: { scalingMode: unknown; manualInstanceCount?: unknown },
      annotations: Record<string, string>,
    ) =>
      http.request<unknown>({
        method: 'PATCH',
        url: `${RUN}/${checked(SERVICE, service.name)}`,
        query: {
          updateMask:
            'scaling.scalingMode,scaling.manualInstanceCount,annotations',
        },
        body: {
          name: service.name,
          etag: service.etag,
          scaling,
          annotations,
        },
        target: 'run',
        operation: 'services.patch',
        origin: 'JOB',
      }),
  };
}
