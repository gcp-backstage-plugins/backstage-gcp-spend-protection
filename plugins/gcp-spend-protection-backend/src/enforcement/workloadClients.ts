/**
 * The calls `reversible-workload-stop` makes, over gcp-core's authenticated HTTP client. Paths and fields from the
 * discovery documents, read 2026-12-25: Compute Engine v1 (revision 20261210: `instances.aggregatedList`,
 * `instances.get`, `instances.stop`, `instances.start`, `addresses.aggregatedList`) and Cloud Run Admin v2 (revision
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
}

/** The fields of a Cloud Run `Service` the provider reads. */
export interface RunService {
  name: string;
  uid: string;
  etag?: string;
  updateTime?: string;
  labels?: Record<string, string>;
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
    const answers = await pages<{
      items?: Record<string, Record<string, unknown>>;
      unreachables?: string[];
      nextPageToken?: string;
    }>(
      `${COMPUTE}/projects/${project}/aggregated/${resource}`,
      'compute',
      `${resource}.aggregatedList`,
      { maxResults: 500, returnPartialSuccess: true },
    );
    return {
      items: answers.flatMap(a =>
        Object.values(a.items ?? {}).flatMap(s => (s[resource] ?? []) as T[]),
      ),
      /** Scopes Google could not list: the answer is partial. */
      unreachable: answers.flatMap(a => a.unreachables ?? []),
    };
  };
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
    /** Accepted, not waited for: the status is read afterwards. */
    stopInstance: (name: string) =>
      http.request<unknown>({
        method: 'POST',
        url: `${COMPUTE}/${checked(VM, name)}/stop`,
        target: 'compute',
        operation: 'instances.stop',
        origin: 'JOB',
      }),
    startInstance: (name: string) =>
      http.request<unknown>({
        method: 'POST',
        url: `${COMPUTE}/${checked(VM, name)}/start`,
        target: 'compute',
        operation: 'instances.start',
        origin: 'JOB',
      }),
    async listServices(project: string, region: string) {
      const answers = await pages<{
        services?: RunService[];
        nextPageToken?: string;
      }>(
        `${RUN}/projects/${project}/locations/${region}/services`,
        'run',
        'services.list',
        { pageSize: 100 },
      );
      return answers.flatMap(a => a.services ?? []);
    },
    getService: (name: string) =>
      http.request<RunService>({
        method: 'GET',
        url: `${RUN}/${checked(SERVICE, name)}`,
        target: 'run',
        operation: 'services.get',
        origin: 'JOB',
      }),
    /** Only the fields of `updateMask`; the etag refuses a service changed in between. */
    patchScaling: (
      service: RunService,
      scaling: Record<string, unknown>,
      updateMask: string,
    ) =>
      http.request<unknown>({
        method: 'PATCH',
        url: `${RUN}/${checked(SERVICE, service.name)}`,
        query: { updateMask },
        body: { name: service.name, etag: service.etag, scaling },
        target: 'run',
        operation: 'services.patch',
        origin: 'JOB',
      }),
  };
}
