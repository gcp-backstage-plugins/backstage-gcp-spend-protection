/** Whether the policy in force already gives what a pending request asks (#160). */
import {
  CapValues,
  EnvironmentPolicy,
  stopsAt,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { Decision } from '../store/RequestDecisions';
import type { ProjectPolicy, ThresholdRequest } from '../store/SpendStore';
import { inForce } from './exceptions';

export function givenByPolicy(args: {
  request: ThresholdRequest;
  current: ProjectPolicy | undefined;
  /** The dated approvals of the project that are not ended. */
  active: Decision[];
  /** The cap still in force where the saved one waits for its merge. */
  held: CapValues | null | undefined;
  environments: Readonly<Record<string, EnvironmentPolicy>>;
}): boolean {
  const { request, current, active, held, environments } = args;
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
