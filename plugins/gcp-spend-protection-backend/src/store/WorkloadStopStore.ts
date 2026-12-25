/** `spend_workload_caps` and `spend_workload_stops` (issue #24). */
import { Knex } from 'knex';

export type StopKind = 'vm' | 'run';

/**
 * `planned`: saved, the call may or may not have been made. `stopped`: the stop was accepted. `refused`: Google refused
 * the call, nothing changed. `restored`: put back. `left`: somebody changed it since, left as it is.
 */
export type StopState =
  | 'planned'
  | 'stopped'
  | 'refused'
  | 'restored'
  | 'left';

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
  /** Inserts, or updates the state and the time asked; the state before is never overwritten. */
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
          asked_at: stop.askedAt,
          updated_at: stop.updatedAt,
        })
        .onConflict(['cap_id', 'resource'])
        .merge(['state', 'asked_at', 'updated_at']);
    },
  };
}
