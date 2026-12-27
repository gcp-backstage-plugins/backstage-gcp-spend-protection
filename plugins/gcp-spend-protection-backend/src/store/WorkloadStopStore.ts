/** `spend_workload_caps` and `spend_workload_stops` (issue #24). */
import { Knex } from 'knex';

export type StopKind = 'vm' | 'run';

/**
 * `planned`: saved, the call may or may not have been made. `stopped`: accepted, or read back as stopped. `refused`:
 * Google refused the call, nothing changed. `restored`: running again. `left`: left as it is, and said why.
 */
export type StopState = 'planned' | 'stopped' | 'refused' | 'restored' | 'left';

export interface VmBefore {
  v: 1;
  id: string;
  lastStartTimestamp: string | null;
}

export interface RunBefore {
  v: 1;
  uid: string;
  /** The `scaling` block as read; null when the service had none. */
  scaling: Record<string, unknown> | null;
}

export interface WorkloadStop {
  capId: string;
  resource: string;
  projectId: string;
  kind: StopKind;
  state: StopState;
  before: VmBefore | RunBefore;
  /** `requestId` of the stop call: the mark that proves whose operation it is. */
  requestId?: string | null;
  /** The stop operation is read as done and successful. */
  proven?: boolean;
  /** `requestId` of the start call. */
  startRequestId?: string | null;
  startAskedAt?: Date | null;
  startFailures?: number;
  startAfter?: Date | null;
  startFailedSince?: Date | null;
  /** Why it is not running again: a start that failed, or a start the plugin will not ask. */
  startError?: string | null;
  /** Why a lift could not restore or read it; kept until it is restored or left. */
  restoreError?: string | null;
  /** No operation will ever prove this stop. */
  unprovable?: boolean;
  /** When the last stop was asked. */
  askedAt: Date | null;
  updatedAt: Date;
}

export interface WorkloadStopStore {
  /** Records the cap; true when its lift was already asked. */
  open(capId: string, projectId: string): Promise<boolean>;
  liftAsked(capId: string): Promise<boolean>;
  askLift(capId: string, projectId: string, at: Date): Promise<void>;
  list(capId: string): Promise<WorkloadStop[]>;
  /** Inserts or updates. The state before is changed only by a caller that knows nothing of ours was applied. */
  save(stop: WorkloadStop): Promise<void>;
}

export function createWorkloadStopStore(knex: Knex): WorkloadStopStore {
  const liftAsked = async (capId: string) =>
    !!(await knex('spend_workload_caps').where({ cap_id: capId }).first())
      ?.lift_requested_at;
  return {
    async open(capId, projectId) {
      await knex('spend_workload_caps')
        .insert({ cap_id: capId, project_id: projectId })
        .onConflict('cap_id')
        .ignore();
      return liftAsked(capId);
    },
    liftAsked,
    async askLift(capId, projectId, at) {
      await knex('spend_workload_caps')
        .insert({
          cap_id: capId,
          project_id: projectId,
          lift_requested_at: at,
        })
        .onConflict('cap_id')
        .merge(['lift_requested_at']);
    },
    async list(capId) {
      const rows = await knex('spend_workload_stops')
        .where({ cap_id: capId })
        .orderBy('resource');
      return rows.map(r => ({
        capId: r.cap_id,
        resource: r.resource,
        projectId: r.project_id,
        kind: r.kind,
        state: r.state,
        before: JSON.parse(r.before_json),
        requestId: r.request_id,
        proven: r.proven,
        startRequestId: r.start_request_id,
        startAskedAt: r.start_asked_at ? new Date(r.start_asked_at) : null,
        startFailures: r.start_failures,
        startAfter: r.start_after ? new Date(r.start_after) : null,
        startFailedSince: r.start_failed_since
          ? new Date(r.start_failed_since)
          : null,
        startError: r.start_error,
        restoreError: r.restore_error,
        unprovable: r.unprovable,
        askedAt: r.asked_at ? new Date(r.asked_at) : null,
        updatedAt: new Date(r.updated_at),
      }));
    },
    async save(stop) {
      await knex('spend_workload_stops')
        .insert({
          cap_id: stop.capId,
          resource: stop.resource,
          project_id: stop.projectId,
          kind: stop.kind,
          state: stop.state,
          before_json: JSON.stringify(stop.before),
          request_id: stop.requestId ?? null,
          proven: stop.proven ?? false,
          start_request_id: stop.startRequestId ?? null,
          start_asked_at: stop.startAskedAt ?? null,
          start_failures: stop.startFailures ?? 0,
          start_after: stop.startAfter ?? null,
          start_failed_since: stop.startFailedSince ?? null,
          start_error: stop.startError ?? null,
          restore_error: stop.restoreError ?? null,
          unprovable: stop.unprovable ?? false,
          asked_at: stop.askedAt,
          updated_at: stop.updatedAt,
        })
        .onConflict(['cap_id', 'resource'])
        .merge();
    },
  };
}
