/**
 * The one way a policy is saved, with the gate where a hard cap waits for the merge of its budget file (#96).
 */
import { capSettingOf, requestsAfterSave, sameCap } from './CapGateStore';
import type { ProjectPolicy } from './SpendStore';
import type { TransactionalWriteScope } from './transactionalWrites';

/** Saves the policy inside `tx`. True when its cap waits for a merge. */
export async function savePolicy(
  tx: TransactionalWriteScope,
  next: ProjectPolicy,
  options: { capAppliesOn?: 'save' | 'merge'; actor: string; now: Date },
): Promise<boolean> {
  const { projectId } = next;
  const { now } = options;
  let waits = false;
  if (options.capAppliesOn === 'merge') {
    await tx.capGate.lock(projectId);
    const row = await tx.capGate.get(projectId);
    const inForce =
      row?.inForce ?? capSettingOf(await tx.store.getPolicy(projectId));
    const saved = capSettingOf(next);
    waits = !sameCap(inForce, saved);
    await tx.capGate.put(
      projectId,
      {
        inForce: waits ? inForce : null,
        requests: requestsAfterSave(row?.requests ?? [], saved, inForce),
        problem: null,
      },
      now,
    );
  } else if (options.capAppliesOn === 'save') {
    // A cap held since the wait was turned off ends with this save.
    await tx.capGate.lock(projectId);
    const held = (await tx.capGate.get(projectId))?.inForce;
    if (held) {
      await tx.capGate.remove(projectId);
      await tx.audit.append({
        actor: options.actor,
        action: 'cap.change.applied',
        target: projectId,
        dryRun: false,
      });
    }
  }
  await tx.store.upsertPolicy(next);
  return waits;
}
