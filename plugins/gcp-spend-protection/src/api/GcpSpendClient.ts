import { createApiRef } from '@backstage/frontend-plugin-api';
import { GCP_SPEND_PROTECTION_PLUGIN_ID } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type {
  MyRequest,
  PolicyChange,
  PolicyChangeResult,
  ProjectSpend,
  SpendSettings,
  CapPreview,
  ExceptionApproval,
  ExceptionRequest,
} from './types';

/** @public */
export interface GcpSpendApi {
  listProjects(): Promise<{ periodKey: string; projects: ProjectSpend[] }>;
  getSettings(): Promise<SpendSettings>;
  listMyRequests(): Promise<MyRequest[]>;
  updatePolicy(
    projectId: string,
    change: PolicyChange,
  ): Promise<PolicyChangeResult>;
  /** Writes the saved amount over the one Google's budget holds, at the next budget sync. */
  restoreBudgetAmount(projectId: string): Promise<void>;
  /** Writes the plugin's amounts over Google spend caps changed by hand. */
  restoreCapAmount(projectId: string): Promise<unknown>;
  /** Lifts the hard cap; `release` records it as restored by hand (FinOps). */
  liftCap(
    projectId: string,
    body: { reason: string; release?: boolean },
  ): Promise<{ cap?: { status: 'lifted' | 'lift_unconfirmed' } }>;
  /** What a workload stop would do to the project now; null when nothing would be stopped. */
  capPreview(projectId: string): Promise<{ preview: CapPreview | null }>;
  /** The exception requests that wait for FinOps (`gcp.spend.admin.manage`). */
  listExceptions(): Promise<ExceptionRequest[]>;
  approveException(
    id: number,
    approval: ExceptionApproval,
  ): Promise<{ waitsForMerge: boolean }>;
  rejectException(
    id: number,
    rejection: { version: string; reason: string },
  ): Promise<unknown>;
  /**
   * Closes a request FinOps had already settled. `given`: whether the policy was read as giving what was asked;
   * otherwise `reason` is needed, sent to the requester.
   */
  settleException(
    id: number,
    closing: { version: string; given: boolean; reason?: string },
  ): Promise<unknown>;
}

/** @public */
export const gcpSpendApiRef = createApiRef<GcpSpendApi>({
  id: 'plugin.gcp-spend-protection.api',
});

/** An answer of the backend outside 2xx, with the suite error envelope when there is one. @public */
export class GcpSpendApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'GcpSpendApiError';
  }
}

const post = (body: object): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** @public */
export class GcpSpendClient implements GcpSpendApi {
  constructor(
    private readonly deps: {
      discoveryApi: { getBaseUrl(pluginId: string): Promise<string> };
      fetchApi: { fetch: typeof fetch };
    },
  ) {}

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const base = await this.deps.discoveryApi.getBaseUrl(
      GCP_SPEND_PROTECTION_PLUGIN_ID,
    );
    // Every body sent is JSON, and says so here: a browser would otherwise call it text, and the backend read none.
    const res = await this.deps.fetchApi.fetch(
      `${base}/v1${path}`,
      init?.body
        ? {
            ...init,
            headers: { ...init.headers, 'content-type': 'application/json' },
          }
        : init,
    );
    if (!res.ok) {
      let envelope:
        | { error?: { code?: string; message?: string; details?: any } }
        | undefined;
      try {
        envelope = await res.json();
      } catch {
        envelope = undefined;
      }
      throw new GcpSpendApiError(
        res.status,
        envelope?.error?.code ?? `HTTP_${res.status}`,
        envelope?.error?.message ?? `request failed (${res.status})`,
        envelope?.error?.details,
      );
    }
    return (await res.json()) as T;
  }

  listProjects() {
    return this.call<{ periodKey: string; projects: ProjectSpend[] }>(
      '/projects',
    );
  }

  getSettings() {
    return this.call<SpendSettings>('/settings');
  }

  async listMyRequests() {
    return (await this.call<{ requests: MyRequest[] }>('/requests')).requests;
  }

  async restoreBudgetAmount(projectId: string) {
    await this.call<unknown>(
      `/projects/${encodeURIComponent(projectId)}/budget/restore-amount`,
      { method: 'POST' },
    );
  }

  liftCap(projectId: string, body: { reason: string; release?: boolean }) {
    return this.call<{ cap?: { status: 'lifted' | 'lift_unconfirmed' } }>(
      `/projects/${encodeURIComponent(projectId)}/lift-cap`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  restoreCapAmount(projectId: string) {
    return this.call<unknown>(
      `/projects/${encodeURIComponent(projectId)}/restore-cap-amount`,
      { method: 'POST' },
    );
  }

  capPreview(projectId: string) {
    return this.call<{ preview: CapPreview | null }>(
      `/projects/${encodeURIComponent(projectId)}/cap-preview`,
    );
  }

  async listExceptions() {
    return (
      await this.call<{ requests: ExceptionRequest[] }>('/admin/exceptions')
    ).requests;
  }

  approveException(id: number, approval: ExceptionApproval) {
    return this.call<{ waitsForMerge: boolean }>(
      `/admin/exceptions/${id}/approve`,
      post(approval),
    );
  }

  rejectException(id: number, rejection: { version: string; reason: string }) {
    return this.call<unknown>(
      `/admin/exceptions/${id}/reject`,
      post(rejection),
    );
  }

  settleException(
    id: number,
    closing: { version: string; given: boolean; reason?: string },
  ) {
    return this.call<unknown>(`/admin/exceptions/${id}/settle`, post(closing));
  }

  updatePolicy(projectId: string, change: PolicyChange) {
    return this.call<PolicyChangeResult>(
      `/projects/${encodeURIComponent(projectId)}/policy`,
      {
        method: 'PUT',
        body: JSON.stringify(change),
      },
    );
  }
}
