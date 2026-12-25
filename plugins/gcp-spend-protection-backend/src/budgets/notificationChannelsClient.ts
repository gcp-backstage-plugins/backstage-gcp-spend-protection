/**
 * Cloud Monitoring notification channels (alert contacts, issue #95), over gcp-core's authenticated HTTP client, and
 * the simulated twin. Endpoints and fields: Cloud Monitoring API v3, `projects.notificationChannels`
 * (https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.notificationChannels; discovery document
 * `https://monitoring.googleapis.com/$discovery/rest?version=v3`, revision 20261210, read 2026-12-23):
 * - list: `GET v3/{name=projects/*}/notificationChannels` with `filter`, `pageSize`, `pageToken`; `type` is a
 *   filterable field (https://docs.cloud.google.com/monitoring/api/v3/sorting-and-filtering);
 * - create: `POST v3/{name=projects/*}/notificationChannels`; "Design your application to single-thread API calls that
 *   modify the state of notification channels in a single project" (here: one job, one instance at a time);
 * - delete: `DELETE v3/{name}`; without `force` it "will fail if the notification channel is referenced by existing
 *   alerting policies", and `force` is never sent.
 * An e-mail channel has `type` `email` and the label `email_address`
 * (https://docs.cloud.google.com/billing/docs/how-to/budgets-notification-recipients). The address is matched here,
 * never put in a request URL.
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';

export interface NotificationChannel {
  /** `projects/<project>/notificationChannels/<id>`, assigned by the server. */
  name?: string;
  type: string;
  displayName?: string;
  labels?: Record<string, string>;
  userLabels?: Record<string, string>;
  enabled?: boolean;
  /** "If the value is UNVERIFIED, then it indicates that the channel is non-functioning" (API reference). */
  verificationStatus?: string;
}

export interface NotificationChannelsClient {
  /** Every e-mail channel of the project. `origin` feeds the call telemetry: `JOB` when omitted. */
  listEmail(
    project: string,
    origin?: 'UX' | 'JOB',
  ): Promise<NotificationChannel[]>;
  create(
    project: string,
    channel: NotificationChannel,
  ): Promise<NotificationChannel>;
  /** A channel already gone is not an error. */
  delete(name: string): Promise<void>;
}

const BASE = 'https://monitoring.googleapis.com/v3';
const PAGE_SIZE = 500;
const MAX_PAGES = 100;
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const NAME = /^projects\/[a-z0-9-]+\/notificationChannels\/[A-Za-z0-9_-]+$/;

const parent = (project: string) => {
  if (!PROJECT.test(project)) {
    throw new GcpCoreError('INVALID_REQUEST', 'not a project id');
  }
  return `projects/${project}`;
};

const checkName = (name: string) => {
  if (!NAME.test(name)) {
    throw new GcpCoreError(
      'INVALID_REQUEST',
      'not a notification channel name',
    );
  }
  return name;
};

export function createGoogleNotificationChannelsClient(options: {
  http: GcpHttpClient;
}): NotificationChannelsClient {
  const { http } = options;
  return {
    async listEmail(project, origin = 'JOB') {
      const url = `${BASE}/${parent(project)}/notificationChannels`;
      const channels: NotificationChannel[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await http.request<{
          notificationChannels?: NotificationChannel[];
          nextPageToken?: string;
        }>({
          method: 'GET',
          url,
          query: { filter: 'type="email"', pageSize: PAGE_SIZE, pageToken },
          target: 'monitoring',
          operation: 'notificationChannels.list',
          origin,
        });
        channels.push(...(res?.notificationChannels ?? []));
        if (!res?.nextPageToken) return channels;
        pageToken = res.nextPageToken;
      }
      // A partial list would create a second channel for an address: refused instead.
      throw new GcpCoreError(
        'UPSTREAM_UNAVAILABLE',
        'too many notification channels in the channel project',
      );
    },
    async create(project, channel) {
      return http.request<NotificationChannel>({
        method: 'POST',
        url: `${BASE}/${parent(project)}/notificationChannels`,
        body: channel,
        target: 'monitoring',
        operation: 'notificationChannels.create',
        origin: 'JOB',
      });
    },
    async delete(name) {
      try {
        await http.request({
          method: 'DELETE',
          url: `${BASE}/${checkName(name)}`,
          target: 'monitoring',
          operation: 'notificationChannels.delete',
          origin: 'JOB',
        });
      } catch (e) {
        if (!(e instanceof GcpCoreError && e.code === 'NOT_FOUND')) throw e;
      }
    },
  };
}

/** In-memory twin. `calls` names operations and channels, never an address. */
export function createSimulatedNotificationChannelsClient(): NotificationChannelsClient & {
  channels: Map<string, NotificationChannel>;
  calls: string[];
} {
  const channels = new Map<string, NotificationChannel>();
  const calls: string[] = [];
  let seq = 0;
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
  return {
    channels,
    calls,
    async listEmail(project) {
      calls.push(`list ${project}`);
      return [...channels.values()]
        .filter(
          c => c.type === 'email' && c.name!.startsWith(`${parent(project)}/`),
        )
        .map(copy);
    },
    async create(project, channel) {
      const name = `${parent(project)}/notificationChannels/sim-${++seq}`;
      calls.push(`create ${name}`);
      channels.set(name, { ...copy(channel), name });
      return copy(channels.get(name)!);
    },
    async delete(name) {
      calls.push(`delete ${checkName(name)}`);
      channels.delete(name);
    },
  };
}
