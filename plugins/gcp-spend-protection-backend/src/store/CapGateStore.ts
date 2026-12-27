/**
 * The hard cap in force where it waits for a merge (`mutationMode: gitops` with `gitops.writeHardCap`, #96): the saved
 * policy stays what was saved, and `spend_cap_gate` holds what is in force while they differ.
 */
import { GcpGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import type { ProjectPolicy, SpendStore } from './SpendStore';

/** What decides a cap: the plugin saved every value of it. */
export type CapSetting = Pick<
  ProjectPolicy,
  | 'capMode'
  | 'monthlyThreshold'
  | 'hardCapMarginPct'
  | 'currency'
  | 'savedByAdmin'
  | 'environment'
>;

export interface CapProblem {
  kind: 'closed' | 'differs';
  url?: string;
  detail: string;
  /** The saved setting a closed request carried. */
  setting?: CapSetting;
  /** Said at a start with the wait off: not said again. */
  kept?: boolean;
}

export type ChangeRef = Parameters<
  GcpGitOpsProvider['getChangeRequestState']
>[0];

/** A change request that may still be merged. */
export interface CapRequest {
  setting: CapSetting;
  ref: ChangeRef;
  state: 'open' | 'closed';
  /** Its merge applies nothing: a later save turned the cap soft, or back to the one in force. */
  cancelled?: boolean;
  /** Its merge applies nothing, for good: something proposed after it was merged. */
  superseded?: boolean;
  /** Closed, and its setting saved again since: that save waits for a request of its own. */
  resaved?: boolean;
  /** When a closed, cancelled one was last read: once a day is enough. */
  readAt?: string;
}

export interface CapGateRow {
  projectId: string;
  inForce: CapSetting | null;
  requests: CapRequest[];
  merged: CapSetting | null;
  problem: CapProblem | null;
  checkedAt: Date | null;
}

export const capSettingOf = (p: ProjectPolicy | undefined): CapSetting =>
  p?.capMode === 'HARD'
    ? {
        capMode: 'HARD',
        monthlyThreshold: p.monthlyThreshold,
        hardCapMarginPct: p.hardCapMarginPct,
        currency: p.currency,
        savedByAdmin: p.savedByAdmin ?? false,
        environment: p.environment,
      }
    : {
        capMode: 'SOFT',
        monthlyThreshold: 0,
        hardCapMarginPct: null,
        currency: null,
        savedByAdmin: false,
        environment: null,
      };

/** Two soft settings are the same cap, none. */
export const sameCap = (a: CapSetting, b: CapSetting): boolean =>
  a.capMode === b.capMode &&
  (a.capMode === 'SOFT' ||
    (a.monthlyThreshold === b.monthlyThreshold &&
      a.hardCapMarginPct === b.hardCapMarginPct &&
      a.currency === b.currency &&
      a.savedByAdmin === b.savedByAdmin &&
      a.environment === b.environment));

/** The policy with the cap that is in force. */
export const capInForceOn = (
  policy: ProjectPolicy,
  inForce: CapSetting | null | undefined,
): ProjectPolicy => {
  if (!inForce) return policy;
  return inForce.capMode === 'HARD'
    ? { ...policy, ...inForce }
    : { ...policy, capMode: 'SOFT', hardCapMarginPct: null };
};

const TABLE = 'spend_cap_gate';
const json = <T>(v: string | null): T | null => (v ? JSON.parse(v) : null);

export function createCapGateStore(knex: Knex) {
  const toRow = (r: Record<string, any>): CapGateRow => ({
    projectId: r.project_id,
    inForce: json(r.in_force_json),
    requests: json<CapRequest[]>(r.requests_json) ?? [],
    merged: json(r.merged_json),
    problem: json(r.problem_json),
    checkedAt: r.checked_at ? new Date(r.checked_at) : null,
  });
  return {
    async list(projectIds?: readonly string[]): Promise<CapGateRow[]> {
      const q = knex(TABLE).orderBy('project_id');
      if (projectIds) q.whereIn('project_id', [...projectIds]);
      return (await q).map(toRow);
    },
    async get(projectId: string): Promise<CapGateRow | undefined> {
      const r = await knex(TABLE).where({ project_id: projectId }).first();
      return r && toRow(r);
    },
    /** Held to the end of the transaction: a save and a merge of one project never cross. */
    async lock(projectId: string): Promise<void> {
      await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
        `gcp-spend-protection:cap-gate:${projectId}`,
      ]);
    },
    async put(
      projectId: string,
      change: Partial<Omit<CapGateRow, 'projectId'>>,
      now: Date,
    ): Promise<void> {
      const text = (v: object | null | undefined) =>
        v === undefined ? undefined : v && JSON.stringify(v);
      const patch = Object.fromEntries(
        Object.entries({
          in_force_json: text(change.inForce),
          requests_json: text(change.requests),
          merged_json: text(change.merged),
          problem_json: text(change.problem),
          checked_at: change.checkedAt,
          updated_at: now,
        }).filter(([, v]) => v !== undefined),
      );
      await knex(TABLE)
        .insert({ project_id: projectId, ...patch })
        .onConflict('project_id')
        .merge(patch);
    },
    async remove(projectId?: string): Promise<void> {
      const q = knex(TABLE);
      if (projectId) q.where({ project_id: projectId });
      await q.del();
    },
  };
}

export type CapGateStore = ReturnType<typeof createCapGateStore>;

/** The store as whoever enforces reads it: each policy with the cap in force. */
export function withCapInForce(
  store: SpendStore,
  gate: CapGateStore,
): SpendStore {
  return {
    ...store,
    async getPolicy(projectId) {
      const policy = await store.getPolicy(projectId);
      return (
        policy && capInForceOn(policy, (await gate.get(projectId))?.inForce)
      );
    },
    async listPolicies(projectIds) {
      const policies = await store.listPolicies(projectIds);
      const rows = new Map(
        (await gate.list()).map(r => [r.projectId, r.inForce]),
      );
      return policies.map(p => capInForceOn(p, rows.get(p.projectId)));
    },
  };
}

/**
 * What a save makes of the requests still out: one that carries a hard cap or a removal is cancelled when the newer save
 * is soft, or is the cap in force (proposed, `budget-file.cap-merge-details`).
 */
export const requestsAfterSave = (
  requests: readonly CapRequest[],
  saved: CapSetting,
  inForce: CapSetting,
): CapRequest[] =>
  requests.map(r => {
    if (sameCap(r.setting, saved)) {
      return { ...r, cancelled: false, resaved: r.state === 'closed' };
    }
    return saved.capMode === 'SOFT' || sameCap(saved, inForce)
      ? { ...r, cancelled: true }
      : r;
  });

/** Whether the merge of a request applies nothing. */
export const appliesNothing = (r: CapRequest): boolean =>
  !!r.cancelled || !!r.superseded;

/** The closed request that carried the saved setting, when nothing open carries it any more: the save was refused. */
export const refusedRequest = (
  requests: readonly CapRequest[],
  saved: CapSetting,
): CapRequest | undefined => {
  const same = requests.filter(
    r => !appliesNothing(r) && !r.resaved && sameCap(r.setting, saved),
  );
  return same.some(r => r.state === 'open')
    ? undefined
    : same.filter(r => r.state === 'closed').pop();
};
