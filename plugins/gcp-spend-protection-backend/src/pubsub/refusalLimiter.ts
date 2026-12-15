/**
 * Bounds what refused budget notifications cost on the push path (#78): a message that passes the OIDC check but is
 * not tied to a project is acknowledged and stored without an alert, and its refusal is logged. The topic's
 * publishers are not all trusted to send only what the plugin expects (the token authenticates the subscription, not
 * the publisher), so each refusal is recorded at most once per window and per key, and the repeats are counted.
 *
 * The key is (refusal reason, project, budget id), and its space is bounded whatever the messages say:
 * - the reason is one of a fixed set of codes of the router;
 * - the project is a project the plugin is configured for, or none (every other project name a message carries is
 *   one key);
 * - at most `MAX_BUDGETS_PER_REFUSAL_KEY` budget ids have a slot of their own per (reason, project); the others
 *   share one overflow slot. A budget id is never kept whole beyond `KEY_ID_LENGTH` characters.
 * The memory held is at most (reasons x (configured projects + 1) x (cap + 1)) small slots.
 *
 * The window is per backend instance, like the read-back windows of the router (READ_BACK_WINDOW_MS): N instances
 * record up to N rows per key and window. A count is carried to the next recording of its slot; a slot that is not
 * refused again keeps its count until then (or until it is evicted, when the count moves to the overflow slot: it is then reported on the row of whichever
 * budget id is recorded next through that slot, not on a row of the budget id that was counted).
 */

/** How long one recorded refusal answers its repeats. */
export const REFUSAL_WINDOW_MS = 5 * 60 * 1000;

/** Budget ids with a slot of their own, per (reason, project). */
export const MAX_BUDGETS_PER_REFUSAL_KEY = 20;

/** A budget id longer than this is cut when used as a key (the table column holds 128). */
const KEY_ID_LENGTH = 128;

interface Slot {
  /** Start of the window the slot's last recording opened; null: never recorded. */
  at: number | null;
  /** Refusals left out since that recording. */
  suppressed: number;
}

interface Group {
  slots: Map<string, Slot>;
  overflow: Slot;
}

export interface RefusalAdmission {
  /** False: a refusal of this key was recorded less than a window ago, count this one and do nothing else. */
  record: boolean;
  /** When `record`: the refusals of this key left out since its previous recording. */
  suppressed: number;
  /** Gives the window back when recording failed, so that the redelivery is recorded. A left-out refusal: no-op. */
  undo(): void;
}

export interface RefusalLimiter {
  /**
   * @param project a project the plugin is configured for, or null for any other (never a value read from a message)
   * @param reason one of the router's fixed refusal codes
   * @param budgetId the budget id of the message (bounded here)
   */
  admit(
    project: string | null,
    reason: string,
    budgetId: string,
  ): RefusalAdmission;
  /** Slots held (tests). */
  size(): number;
}

export function createRefusalLimiter(now: () => Date): RefusalLimiter {
  const groups = new Map<string, Group>();
  // A clock that went back is a miss, as in the router's window cache.
  const fresh = (t: number, at: number | null) =>
    at !== null && t >= at && t - at < REFUSAL_WINDOW_MS;

  function take(slot: Slot, t: number): RefusalAdmission {
    if (fresh(t, slot.at)) {
      slot.suppressed++;
      return { record: false, suppressed: 0, undo: () => {} };
    }
    const prior = { at: slot.at, suppressed: slot.suppressed };
    slot.at = t;
    slot.suppressed = 0;
    return {
      record: true,
      suppressed: prior.suppressed,
      undo: () => {
        // Only while this recording still stands. Merge, never overwrite: the repeats counted since are kept.
        if (slot.at !== t) return;
        slot.at = prior.at;
        slot.suppressed += prior.suppressed;
      },
    };
  }

  return {
    admit(project, reason, budgetId) {
      const t = now().getTime();
      const gk = JSON.stringify([project, reason]);
      let group = groups.get(gk);
      if (!group) {
        group = { slots: new Map(), overflow: { at: null, suppressed: 0 } };
        groups.set(gk, group);
      }
      const id = budgetId.slice(0, KEY_ID_LENGTH);
      let slot = group.slots.get(id);
      if (!slot) {
        if (group.slots.size >= MAX_BUDGETS_PER_REFUSAL_KEY) {
          // Full: an expired slot makes room (what it counted moves to the overflow slot, and is reported on the next
          // row recorded through it, of another budget id), else the id overflows.
          let expired: string | undefined;
          for (const [k, s] of group.slots) {
            if (!fresh(t, s.at)) {
              expired = k;
              break;
            }
          }
          if (expired === undefined) return take(group.overflow, t);
          group.overflow.suppressed += group.slots.get(expired)!.suppressed;
          group.slots.delete(expired);
        }
        slot = { at: null, suppressed: 0 };
        group.slots.set(id, slot);
      }
      return take(slot, t);
    },
    size() {
      let n = 0;
      for (const g of groups.values()) n += g.slots.size + 1;
      return n;
    },
  };
}
