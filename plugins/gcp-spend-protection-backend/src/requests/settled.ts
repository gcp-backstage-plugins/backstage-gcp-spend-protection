/** Whether the policy in force already gives what a pending request asks (#160). */
import {
  CapRecord,
  capInForce,
  CapValues,
  EnvironmentPolicy,
  stopsAt,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { Decision } from '../store/RequestDecisions';
import type { ProjectPolicy, ThresholdRequest } from '../store/SpendStore';
import { inForce } from './exceptions';

/** A cap that stops the project now, or may: what a saved policy does not undo. */
export type StoppedBy = 'stopping' | 'stopped' | 'unknown' | 'lift_unconfirmed';

export function stoppedBy(
  records: ReadonlyArray<
    CapRecord & { shadow?: boolean; liftRequestedAt?: Date | null }
  >,
): StoppedBy | null {
  const cap = capInForce(records.filter(r => !r.shadow));
  if (!cap) return null;
  if (cap.liftRequestedAt) return 'lift_unconfirmed';
  if (cap.status === 'applying') return 'stopping';
  return cap.status === 'enforced' ? 'stopped' : 'unknown';
}

export function givenByPolicy(args: {
  request: ThresholdRequest;
  current: ProjectPolicy | undefined;
  /** The dated approvals of the project that are not ended. */
  active: Decision[];
  /** The cap still in force where the saved one waits for its merge. */
  held: CapValues | null | undefined;
  environments: Readonly<Record<string, EnvironmentPolicy>>;
  stopped: StoppedBy | null;
}): boolean {
  const { request, current, active, held, environments, stopped } = args;
  // Whatever is saved, a project a cap still stops does not have it.
  if (stopped) return false;
  // What an exception gives ends on its day: the request asked for no end.
  if (!current || inForce(active, current).running.length) return false;
  const asked: CapValues = {
    monthlyThreshold: request.requestedThreshold,
    capMode: request.requestedCapMode,
    hardCapMarginPct:
      request.requestedMarginPct ??
      environments[current.environment ?? '']?.defaultHardCapMarginPct ??
      null,
  };
  const gives = (v: CapValues) =>
    v.capMode === asked.capMode &&
    v.monthlyThreshold >= asked.monthlyThreshold &&
    (stopsAt(v) ?? 0) >= (stopsAt(asked) ?? 0);
  return gives(current) && (!held || gives(held));
}
