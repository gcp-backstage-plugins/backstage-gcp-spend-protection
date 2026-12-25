/**
 * Cloud Billing Budget API v1 client (mutationMode: api; in gitops only `list`, for the push endpoint's read-back,
 * #44), over gcp-core's authenticated HTTP client, and its simulated twin. Endpoints, from the REST reference
 * (https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets):
 * - create: `POST https://billingbudgets.googleapis.com/v1/{parent=billingAccounts/*}/budgets`
 *   (https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets/create);
 * - patch: `PATCH https://billingbudgets.googleapis.com/v1/{budget.name=billingAccounts/*\/budgets/*}` with an optional
 *   `updateMask` (https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets/patch);
 * - get: `GET https://billingbudgets.googleapis.com/v1/{name=billingAccounts/*\/budgets/*}`;
 * - list: `GET https://billingbudgets.googleapis.com/v1/{parent=billingAccounts/*}/budgets` with `scope`
 *   (only a project scope, `projects/<id or number>`, is supported), `pageSize` ("The
 *   default and maximum value are 100") and `pageToken`; the response holds `budgets[]` and `nextPageToken`
 *   (https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets/list; discovery
 *   document `https://billingbudgets.googleapis.com/$discovery/rest?version=v1`, revision 20261201, read 2026-12-06).
 * The budget's `etag` "validate[s] that the object is unchanged for a read-modify-write operation"; this client always
 * sends the etag it read. The HTTP status of an etag mismatch is not stated in the Budget reference: gcp-core maps 409 to
 * `CONFLICT`, which the budget-sync job retries once; any other error fails the project's sync and is retried later.
 * Billing accounts are never unlinked from projects: this client has no such call (ADR 0003).
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { CloudBillingBudget } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';

export type BudgetPatch = Partial<CloudBillingBudget> & { name: string };

export interface BudgetsClient {
  /** The budget, or undefined when it no longer exists (deleted outside the plugin). */
  get(name: string): Promise<CloudBillingBudget | undefined>;
  create(
    billingAccountId: string,
    budget: CloudBillingBudget,
  ): Promise<CloudBillingBudget>;
  /** Patches the fields of `updateMask` only; `budget.name` is required, `budget.etag` guards the write. */
  patch(
    budget: BudgetPatch,
    updateMask: readonly string[],
  ): Promise<CloudBillingBudget>;
  /** Every budget of the billing account that tracks `scope` (`projects/<id or number>`), in list order. */
  listForScope(
    billingAccountId: string,
    scope: string,
  ): Promise<CloudBillingBudget[]>;
  /**
   * Every budget of the billing account that tracks `scope` and carries `displayName`, in list order: the push
   * endpoint's gitops read-back must know whether a replacing budget is still there (#41).
   */
  listByDisplayName(
    billingAccountId: string,
    displayName: string,
    scope: string,
  ): Promise<CloudBillingBudget[]>;
  /**
   * Every budget of the billing account (`budgets.list` without `scope`): a notification channel one of them still
   * names is never deleted (#95).
   */
  listAll(billingAccountId: string): Promise<CloudBillingBudget[]>;
}

const BASE = 'https://billingbudgets.googleapis.com/v1';
/** The documented maximum page size of `budgets.list`. */
const LIST_PAGE_SIZE = 100;
/** Bounds a list walk (100 pages of 100 budgets); a billing account with more is refused rather than read forever. */
const LIST_MAX_PAGES = 100;
const BUDGET_NAME = /^billingAccounts\/[A-Za-z0-9-]+\/budgets\/[A-Za-z0-9_-]+$/;
const ACCOUNT_ID = /^[A-Za-z0-9-]+$/;
const checkAccount = (billingAccountId: string): string => {
  if (!ACCOUNT_ID.test(billingAccountId)) {
    throw new GcpCoreError('INVALID_REQUEST', 'not a billing account id');
  }
  return billingAccountId;
};

const checkName = (name: string | undefined): string => {
  if (!name || !BUDGET_NAME.test(name)) {
    throw new GcpCoreError(
      'INVALID_REQUEST',
      'not a budget resource name (billingAccounts/<id>/budgets/<id>)',
    );
  }
  return name;
};

export function createGoogleBudgetsClient(options: {
  http: GcpHttpClient;
}): BudgetsClient {
  const { http } = options;
  /** `budgets.list` of the scope, page by page. */
  const walk = async (
    billingAccountId: string,
    displayName: string | undefined,
    scope: string | undefined,
  ): Promise<CloudBillingBudget[]> => {
    const url = `${BASE}/billingAccounts/${checkAccount(
      billingAccountId,
    )}/budgets`;
    const matches: CloudBillingBudget[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < LIST_MAX_PAGES; page++) {
      const res = await http.request<{
        budgets?: CloudBillingBudget[];
        nextPageToken?: string;
      }>({
        method: 'GET',
        url,
        query: { scope, pageSize: LIST_PAGE_SIZE, pageToken },
        target: 'billingbudgets',
        operation: 'budgets.list',
        origin: 'JOB',
      });
      for (const b of res?.budgets ?? []) {
        if (displayName !== undefined && b.displayName !== displayName) {
          continue;
        }
        matches.push(b);
      }
      if (!res?.nextPageToken) return matches;
      pageToken = res.nextPageToken;
    }
    throw new GcpCoreError(
      'UPSTREAM_UNAVAILABLE',
      `more than ${LIST_MAX_PAGES * LIST_PAGE_SIZE} budgets to list${
        scope ? ` for ${scope}` : ''
      }`,
    );
  };
  return {
    async get(name) {
      try {
        return await http.request<CloudBillingBudget>({
          method: 'GET',
          url: `${BASE}/${checkName(name)}`,
          target: 'billingbudgets',
          operation: 'budgets.get',
          origin: 'JOB',
        });
      } catch (e) {
        if (e instanceof GcpCoreError && e.code === 'NOT_FOUND') {
          return undefined;
        }
        throw e;
      }
    },
    async create(billingAccountId, budget) {
      return http.request<CloudBillingBudget>({
        method: 'POST',
        url: `${BASE}/billingAccounts/${checkAccount(
          billingAccountId,
        )}/budgets`,
        body: budget,
        target: 'billingbudgets',
        operation: 'budgets.create',
        origin: 'JOB',
      });
    },
    async patch(budget, updateMask) {
      // Without a mask the API updates every field with a non-default value: never sent.
      if (!updateMask.length) {
        throw new GcpCoreError('INVALID_REQUEST', 'no field to update');
      }
      return http.request<CloudBillingBudget>({
        method: 'PATCH',
        url: `${BASE}/${checkName(budget.name)}`,
        query: { updateMask: updateMask.join(',') },
        body: budget,
        target: 'billingbudgets',
        operation: 'budgets.patch',
        origin: 'JOB',
      });
    },
    async listForScope(billingAccountId, scope) {
      return walk(billingAccountId, undefined, scope);
    },
    async listByDisplayName(billingAccountId, displayName, scope) {
      return walk(billingAccountId, displayName, scope);
    },
    async listAll(billingAccountId) {
      return walk(billingAccountId, undefined, undefined);
    },
  };
}

/** In-memory twin: etags change on every write; `touch` simulates an edit by someone else, `remove` a deletion. */
export function createSimulatedBudgetsClient(): BudgetsClient & {
  budgets: Map<string, CloudBillingBudget>;
  touch(name: string): void;
  remove(name: string): void;
  calls: string[];
  /** Project id → number: as the API, a `scope` of the id also lists the budgets that filter on the number. */
  projectNumbers: Map<string, string>;
  /** The update mask of each patch, in order. */
  masks: string[][];
} {
  const budgets = new Map<string, CloudBillingBudget>();
  const calls: string[] = [];
  const masks: string[][] = [];
  const projectNumbers = new Map<string, string>();
  const tracks = (b: CloudBillingBudget, scope: string) => {
    const number = projectNumbers.get(scope.slice('projects/'.length));
    return b.budgetFilter.projects.some(
      p => p === scope || p === `projects/${number}`,
    );
  };
  let seq = 0;
  let etags = 0;
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
  return {
    budgets,
    calls,
    masks,
    projectNumbers,
    touch(name) {
      const b = budgets.get(name);
      if (b) b.etag = `sim-etag-${++etags}`;
    },
    remove(name) {
      budgets.delete(name);
    },
    async get(name) {
      calls.push(`get ${name}`);
      const b = budgets.get(checkName(name));
      return b ? copy(b) : undefined;
    },
    async create(billingAccountId, budget) {
      calls.push(`create ${billingAccountId}`);
      const name = `billingAccounts/${billingAccountId}/budgets/sim-${++seq}`;
      const stored = { ...copy(budget), name, etag: `sim-etag-${++etags}` };
      budgets.set(name, stored);
      return copy(stored);
    },
    async listForScope(billingAccountId, scope) {
      calls.push(`list ${billingAccountId}`);
      const prefix = `billingAccounts/${checkAccount(billingAccountId)}/`;
      return [...budgets.values()]
        .filter(b => b.name!.startsWith(prefix) && tracks(b, scope))
        .map(copy);
    },
    async listByDisplayName(billingAccountId, displayName, scope) {
      calls.push(`list ${billingAccountId}`);
      const prefix = `billingAccounts/${checkAccount(billingAccountId)}/`;
      return [...budgets.values()]
        .filter(
          b =>
            b.name!.startsWith(prefix) &&
            b.displayName === displayName &&
            tracks(b, scope),
        )
        .map(copy);
    },
    async listAll(billingAccountId) {
      calls.push(`listAll ${billingAccountId}`);
      const prefix = `billingAccounts/${checkAccount(billingAccountId)}/`;
      return [...budgets.values()]
        .filter(b => b.name!.startsWith(prefix))
        .map(copy);
    },
    async patch(budget, updateMask) {
      const name = checkName(budget.name);
      calls.push(`patch ${name}`);
      const current = budgets.get(name);
      if (!current) throw new GcpCoreError('NOT_FOUND', 'budget not found');
      if (budget.etag && budget.etag !== current.etag) {
        throw new GcpCoreError('CONFLICT', 'the budget changed (etag)');
      }
      masks.push([...updateMask]);
      // As the API: only the fields of the mask change.
      const masked = Object.fromEntries(
        updateMask.map(k => [k, copy(budget)[k as keyof BudgetPatch]]),
      );
      const stored = { ...current, ...masked, etag: `sim-etag-${++etags}` };
      budgets.set(name, stored);
      return copy(stored);
    },
  };
}
