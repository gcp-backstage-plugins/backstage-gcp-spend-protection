/**
 * `POST /v1/pubsub/budget`: Cloud Billing budget notifications pushed by Pub/Sub (ADR 0002). Body format and the
 * acknowledging status codes (102, 200, 201, 202, 204) per https://docs.cloud.google.com/pubsub/docs/push; payload
 * per https://docs.cloud.google.com/billing/docs/how-to/budgets-programmatic-notifications (read 2026-12-06): the data
 * carries `budgetDisplayName`, the attributes `billingAccountId` and `budgetId`.
 *
 * A notification is tied to a project by its budget id. In `mutationMode: api` only the budget-sync job records a
 * budget id (the budget it created or found by its own scoped list); a notification never does. In `mutationMode:
 * gitops` the adopter's IaC applies the budget file, so a budget the plugin does not know by id is tied by its display
 * name, `gcp-spend-protection <project-id>`, on its first notification, and its id is recorded (issue #16), only when:
 * the notification names a billing account, that account is the project's (`gcpSpendProtection.billingAccountId`, or
 * gcp-core's project data; neither known: nothing is learned), the id is not one the project used before and replaced
 * (two budgets with one display name never flip the recorded id; the newest keeps it), and the recorded value is
 * still the one read (compare-and-set). A replaced id is tied back only when the Budgets API no longer lists the budget
 * that replaced it (issue #41); without the read-back, only an operator reset of the record does it.
 *
 * Trust boundary (issue #44, ADR 0002 amendment of 2026-12-07): the OIDC token authenticates the push subscription,
 * not who published the message, so whoever may publish on the budget topic can write any notification. In gitops
 * mode a budget id is therefore tied only once the Budgets API shows it (`budgets.list` of the notified account with
 * `scope` set to the project): one of the project's budgets with the plugin's display name has that id and tracks
 * exactly the project. `gcpSpendProtection.pubsub.verifyBudget: false` switches the read off (then every publisher is trusted);
 * that opt-out is explicit (`budgets: null`): a router built without a client reads nothing and ties nothing.
 *
 * Cost of the read-back (issue #47): any publisher can send notifications, so the router reads the Budgets API at most
 * once per (billing account, project) and `READ_BACK_WINDOW_MS`, whatever the budget ids: the listing (or the read
 * failure) answers every notification of the project in that window, and concurrent ones share the read in flight; the
 * gcp-core project lookup (billing account, project number) is windowed the same way, per project. The windows live in
 * the router's memory: each backend instance keeps its own. Only a notification whose display name names a configured
 * project reaches the lookup, and the read only past the billing-account check, so the windows held are bounded by the
 * configured projects. A budget created after the listing was read is tied on a
 * notification after the window (Cloud Billing sends a budget's notifications "multiple times per day",
 * https://docs.cloud.google.com/billing/docs/how-to/budgets-programmatic-notifications, read 2026-12-14).
 */
import { LoggerService } from '@backstage/backend-plugin-api';
import {
  billingAccountIdOf,
  budgetDisplayName,
  CloudBillingBudget,
  budgetIsOwnedBy,
  BudgetNotification,
  budgetNotificationToSignals,
  isStorableString,
  parseBudgetNotification,
  projectIdFromBudgetDisplayName,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { safeErrorSummary } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import express from 'express';
import Router from 'express-promise-router';
import { z } from 'zod';
import type { BudgetsClient } from '../budgets/budgetsClient';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import type { PushVerifier } from './oidcVerifier';
import { createRefusalLimiter } from './refusalLimiter';

export interface PushDeps {
  logger: LoggerService;
  verify: PushVerifier;
  store: Pick<
    SpendStore,
    | 'findPolicyByBudgetId'
    | 'getPolicy'
    | 'setBudgetResource'
    | 'budgetWasTiedTo'
    | 'recordBudgetNotification'
  >;
  /** `gcpSpendProtection.mutationMode`: only gitops ties a budget to its project from a notification. */
  mutationMode: 'api' | 'gitops';
  /** `gcpSpendProtection.billingAccountId`: the account a learned budget must belong to. */
  billingAccountId?: string;
  /**
   * gitops: reads a budget back before it is tied to a project. `null` only with
   * `gcpSpendProtection.pubsub.verifyBudget: false` (every publisher trusted). Required, so that leaving it out is not an
   * opt-out: a router built without it (a plain JavaScript caller) reads nothing and ties nothing.
   */
  budgets: Pick<BudgetsClient, 'listByDisplayName'> | null;
  /** The project's billing account and number from gcp-core (the account is used when `billingAccountId` is not set). */
  lookupProject(
    projectId: string,
  ): Promise<{ billingAccountId?: string; projectNumber?: string } | undefined>;
  now: () => Date;
}

const RESOURCE_ID = /^[A-Za-z0-9_-]+$/;

/** How long one Budgets API listing of a project answers its notifications (#47). */
export const READ_BACK_WINDOW_MS = 5 * 60 * 1000;

/** One read-back of a project: its budgets of the plugin's display name and its number, or the read failure. */
type Listing =
  | { ok: true; listed: CloudBillingBudget[]; projectNumber?: string }
  | { ok: false; errorClass: string };

/**
 * Answers a key from the value loaded less than `READ_BACK_WINDOW_MS` ago (or in flight), else loads it; a clock that
 * went back is a miss. `load` must not reject: a failure is a value too, kept for the window. Expired entries are
 * dropped on each load, so the entries held are the keys loaded in the last window.
 */
export interface WindowCache<T> {
  get(key: string, load: () => Promise<T>): Promise<T>;
  /** Entries held (tests). */
  size(): number;
}

/** @internal exported for tests */
export function createWindowCache<T>(now: () => Date): WindowCache<T> {
  const entries = new Map<string, { at: number; value: Promise<T> }>();
  const fresh = (t: number, at: number) =>
    t >= at && t - at < READ_BACK_WINDOW_MS;
  return {
    get(key, load) {
      const t = now().getTime();
      const hit = entries.get(key);
      if (hit && fresh(t, hit.at)) return hit.value;
      for (const [k, e] of entries) {
        if (!fresh(t, e.at)) entries.delete(k);
      }
      const value = load();
      entries.set(key, { at: t, value });
      return value;
    },
    size: () => entries.size,
  };
}

/** The project as gcp-core reports it; `null` when the lookup failed. */
type ProjectLookup =
  | { billingAccountId?: string; projectNumber?: string }
  | undefined
  | null;

/** Per-router windows (#47): every call a publisher can cause is made at most once per project and window. */
interface ReadBackCaches {
  listings: WindowCache<Listing>;
  projects: WindowCache<ProjectLookup>;
}

/** gcp-core's view of a configured project, looked up at most once per window. */
function lookupOnce(
  deps: PushDeps,
  caches: ReadBackCaches,
  projectId: string,
): Promise<ProjectLookup> {
  return caches.projects.get(projectId, async () => {
    try {
      return await deps.lookupProject(projectId);
    } catch {
      return null;
    }
  });
}

/** The billing account a budget of the project must belong to, or undefined when it cannot be checked. */
async function expectedAccount(
  deps: PushDeps,
  caches: ReadBackCaches,
  projectId: string,
): Promise<string | undefined> {
  if (deps.billingAccountId) return billingAccountIdOf(deps.billingAccountId);
  return billingAccountIdOf(
    (await lookupOnce(deps, caches, projectId))?.billingAccountId,
  );
}

/**
 * Why a budget read back is not tied: `not_listed` (the account holds no budget of the project with the plugin's
 * display name), `other_id` (none of them has that id), `not_owned` (the one with that id does not track exactly the
 * project).
 */
type BudgetRefusal = 'not_listed' | 'other_id' | 'not_owned';

/**
 * The Budgets API's view of the project's budgets (gitops read-back): every budget of the account scoped to the
 * project with the plugin's display name. `name` is vouched for when one of them has that very name and tracks exactly
 * the project; `recorded` (the id the project holds now) is `recordedListed` when it is still one of them. A failed
 * read is told apart from a refusal (#46): only its suite error code is kept (`safeErrorSummary`), never its message,
 * and nothing is vouched for (so a replaced id is never tied back on a failed read, #41).
 */
async function readOnGoogle(
  deps: PushDeps,
  caches: ReadBackCaches,
  projectId: string,
  account: string,
  name: string,
  recorded: string | null,
): Promise<
  | { ok: true; recordedListed: boolean }
  | { ok: false; refused: BudgetRefusal }
  | { ok: false; errorClass: string }
> {
  const budgets = deps.budgets;
  if (budgets === null) return { ok: true, recordedListed: true };
  if (!budgets) return { ok: false, errorClass: 'NOT_CONFIGURED' };
  const listing = await caches.listings.get(
    `${account} ${projectId}`,
    async () => {
      const projectNumber = (await lookupOnce(deps, caches, projectId))
        ?.projectNumber;
      try {
        const listed = await budgets.listByDisplayName(
          account,
          budgetDisplayName(projectId),
          `projects/${projectId}`,
        );
        return { ok: true, listed, projectNumber };
      } catch (e) {
        return { ok: false, errorClass: safeErrorSummary(e).code };
      }
    },
  );
  if (!listing.ok) return listing;
  const { listed, projectNumber } = listing;
  if (listed.length === 0) return { ok: false, refused: 'not_listed' };
  const same = listed.filter(b => b.name === name);
  if (same.length === 0) return { ok: false, refused: 'other_id' };
  if (
    !same.some(b =>
      budgetIsOwnedBy(
        b,
        { billingAccountId: account, projectId, projectNumber },
        { scopeListed: true },
      ),
    )
  ) {
    return { ok: false, refused: 'not_owned' };
  }
  return {
    ok: true,
    recordedListed: recorded !== null && listed.some(b => b.name === recorded),
  };
}

/**
 * Why a notification is not tied to a project (#78): a fixed set of codes, so that the refusals the router bounds are
 * keyed by (reason, configured project, budget id) and never by a free-form message field. `log` writes the backend
 * line of the refusal; the router calls it only for a refusal it records.
 */
interface Refusal {
  reason: string;
  /** A project the plugin is configured for, or null: never a project name read from the message. */
  projectId: string | null;
  log?: () => void;
}

const refuse = (
  reason: string,
  projectId: string | null,
  log?: () => void,
): { refusal: Refusal } => ({ refusal: { reason, projectId, log } });

/** gitops only: ties a budget the plugin does not know by id to its project through its display name. */
async function learnBudget(
  deps: PushDeps,
  caches: ReadBackCaches,
  n: BudgetNotification,
): Promise<{ policy: ProjectPolicy } | { refusal: Refusal }> {
  if (deps.mutationMode !== 'gitops') return refuse('not_managed', null);
  const projectId = projectIdFromBudgetDisplayName(n.budgetDisplayName);
  const account = billingAccountIdOf(n.billingAccountId);
  if (!projectId || !account || !RESOURCE_ID.test(n.budgetId)) {
    return refuse('not_a_project_budget', null);
  }
  const policy = await deps.store.getPolicy(projectId);
  if (!policy) return refuse('unknown_project', null);
  const expected = await expectedAccount(deps, caches, projectId);
  if (account !== expected) {
    return refuse('account', projectId, () =>
      deps.logger.info(
        `Budget ${n.budgetId} not tied to ${projectId}: ${
          expected ? 'another billing account' : 'no billing account to check'
        }`,
      ),
    );
  }
  const recorded = policy.budgetResourceName ?? null;
  // An id the project used before (tied, or recorded and replaced) is never tied back while the budget that replaced
  // it stands (#41): two budgets with one display name never flip the record, and the newest id keeps it.
  const replaced =
    recorded !== null &&
    (await deps.store.budgetWasTiedTo(projectId, n.budgetId));
  const replacedWarning = () =>
    deps.logger.warn(
      `Budget ${n.budgetId} carries the display name of ${projectId} but was replaced by ${recorded}: two budgets share the name, delete or import the older one`,
    );
  if (replaced && deps.budgets === null) {
    return refuse('replaced', projectId, replacedWarning);
  }
  const name = `billingAccounts/${account}/budgets/${n.budgetId}`;
  const google = await readOnGoogle(
    deps,
    caches,
    projectId,
    account,
    name,
    recorded,
  );
  if (!google.ok) {
    // Two codes (#46): a read failure (often a missing billing.budgets.list) is not a refused notification; a replaced
    // id whose read-back fails is a read failure too, and is not tied back (#41).
    if ('errorClass' in google) {
      return refuse('read_failed', projectId, () =>
        deps.logger.warn(
          `Budget ${n.budgetId} not tied to ${projectId}: the Budgets API could not be read (${google.errorClass}); check billing.budgets.list on the billing account`,
          {
            code: 'BUDGET_READ_FAILED',
            budgetId: n.budgetId,
            projectId,
            errorClass: google.errorClass,
          },
        ),
      );
    }
    return refuse(google.refused, projectId, () =>
      deps.logger.warn(
        `Budget ${n.budgetId} not tied to ${projectId}: the Budgets API does not show it as the project's budget (${google.refused})`,
        {
          code: 'BUDGET_NOT_VERIFIED',
          budgetId: n.budgetId,
          projectId,
          reason: google.refused,
        },
      ),
    );
  }
  if (replaced && google.recordedListed) {
    return refuse('replaced', projectId, replacedWarning);
  }
  const set = await deps.store.setBudgetResource(projectId, name, recorded);
  // Recorded meanwhile by another writer: theirs stands.
  if (!set) return refuse('recorded_meanwhile', projectId);
  deps.logger.info(
    replaced
      ? `Budget ${n.budgetId} tied back to ${projectId}: the Budgets API no longer lists ${recorded}, which had replaced it`
      : `Budget ${n.budgetId} tied to ${projectId} by its display name`,
  );
  return { policy: { ...policy, budgetResourceName: name } };
}

// Every string of the envelope is checked, stored or not: PostgreSQL refuses some characters in varchar and jsonb
// (isStorableString), which would be a failing store (a 500 and a redelivery) at each delivery.
const storable = (s: string) => isStorableString(s);
const pushBodySchema = z.object({
  message: z
    .object({
      data: z.string().min(1),
      attributes: z
        .record(z.string().refine(storable), z.string().refine(storable))
        .optional(),
      // spend_budget_events.message_id is varchar(256): longer is a 400, never a failing store (#78)
      messageId: z.string().min(1).max(256).refine(storable).optional(),
      message_id: z.string().min(1).max(256).refine(storable).optional(),
    })
    .refine(m => m.messageId || m.message_id, {
      message: 'messageId is required',
    }),
  subscription: z.string().refine(storable).optional(),
});

const badRequest = (res: express.Response, message: string) =>
  res.status(400).json({ error: { code: 'INVALID_REQUEST', message } });

export function createPushRouter(deps: PushDeps): express.Router {
  const router = Router();
  const caches: ReadBackCaches = {
    listings: createWindowCache(deps.now),
    projects: createWindowCache(deps.now),
  };
  const refusals = createRefusalLimiter(deps.now);
  router.use(express.json({ limit: '64kb' }));

  router.post('/v1/pubsub/budget', async (req, res) => {
    const verdict = await deps.verify(req.header('authorization'));
    if (!verdict.ok) {
      deps.logger.warn(`Refused a budget push request: ${verdict.reason}`);
      res.status(401).json({
        error: { code: 'UNAUTHENTICATED', message: 'invalid push token' },
      });
      return;
    }
    const body = pushBodySchema.safeParse(req.body);
    if (!body.success) {
      badRequest(res, 'not a Pub/Sub push message');
      return;
    }
    const message = body.data.message;
    const messageId = (message.messageId ?? message.message_id)!;
    let data: unknown;
    try {
      data = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8'));
    } catch {
      badRequest(res, 'message data is not base64-encoded JSON');
      return;
    }
    const parsed = parseBudgetNotification(data, message.attributes ?? {});
    if (!parsed.ok) {
      badRequest(res, 'not a budget notification');
      return;
    }
    const n = parsed.value;
    let policy = await deps.store.findPolicyByBudgetId(n.budgetId);
    let refusal: Refusal | undefined;
    if (!policy) {
      const learned = await learnBudget(deps, caches, n);
      if ('policy' in learned) policy = learned.policy;
      else refusal = learned.refusal;
    }
    const now = deps.now();
    // A notification that ties to no project is acknowledged (it must not be redelivered forever) and stored without an
    // alert, but a publisher can send any number of them: one row and one log line per (reason, project, budget id) and
    // window, the repeats counted on the next row (#78).
    let suppressedBefore = 0;
    let undoAdmission = () => {};
    if (refusal) {
      const admission = refusals.admit(
        refusal.projectId,
        refusal.reason,
        n.budgetId,
      );
      if (!admission.record) {
        res.status(204).end();
        return;
      }
      suppressedBefore = admission.suppressed;
      undoAdmission = admission.undo;
    }
    // The notification carries an actual threshold, a forecast one, both, or none (a status update).
    let kind = 'STATUS';
    if (n.alertThresholdExceeded !== undefined) kind = 'ACTUAL';
    else if (n.forecastThresholdExceeded !== undefined) kind = 'FORECAST';
    const fraction = n.alertThresholdExceeded ?? n.forecastThresholdExceeded;
    // One transaction (store): a redelivery, even concurrent, is a duplicate and raises nothing; a failing signal
    // rolls the event back and answers 500, so Pub/Sub redelivers.
    let stored: 'inserted' | 'duplicate';
    try {
      stored = await deps.store.recordBudgetNotification(
        {
          messageId,
          projectId: policy?.projectId ?? null,
          budgetId: n.budgetId,
          costAmount: n.costAmount,
          budgetAmount: n.budgetAmount,
          thresholdPct:
            fraction === undefined ? null : Math.round(fraction * 100),
          kind,
          receivedAt: now,
          suppressedBefore,
        },
        policy ? budgetNotificationToSignals(n, policy.projectId, now) : [],
      );
    } catch (e) {
      // Not stored: Pub/Sub redelivers, and the redelivery must be recorded, not counted as a repeat.
      undoAdmission();
      throw e;
    }
    if (refusal) {
      if (stored === 'duplicate') {
        // A redelivery of a stored refusal: the window and the count it carried are given back.
        undoAdmission();
      } else {
        // Logged only once the row is stored, so a refusal that cannot be stored (a store in an outage) is never logged
        // again at each redelivery; the count of the repeats left out rides on this line and on the row.
        refusal.log?.();
        deps.logger.info(
          `Budget notification for an unknown budget ${
            n.budgetId
          }: stored, no alert${
            suppressedBefore > 0
              ? ` (${suppressedBefore} similar refused notifications left out since the last one stored)`
              : ''
          }`,
        );
      }
    }
    res.status(204).end();
  });
  return router;
}
