/**
 * In-memory twin of the Cloud Billing Budgets API for spend cap budgets, at the HTTP boundary, so that the real client
 * runs against it. It reproduces what the documentation states (budget-api-spend-cap, discovery document revision
 * 20261214): the restrictions of a create, `ENFORCED` when the gross cost of the service reaches the amount, no edit
 * but `spend_cap.input_state` while enforced (`FAILED_PRECONDITION`), the lift, the re-arm, the conversion to an
 * alerts-only budget, projects answered by number. Failures can be injected.
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { CloudBillingBudget } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';

export interface SimulatedSpendCapCall {
  operation: string;
  name?: string;
  updateMask?: string;
}

export function createSimulatedSpendCapApi() {
  const budgets = new Map<string, CloudBillingBudget>();
  const calls: SimulatedSpendCapCall[] = [];
  const numbers = new Map<string, string>();
  /** Gross cost of the month by `<project>/<service id>`. */
  const spend = new Map<string, number>();
  /** Fails the next calls of an operation; `after`: the write is applied, its answer lost. */
  const failures = new Map<string, { after?: boolean; times: number }>();
  let seq = 0;
  /** Budgets that exist and are not listed yet (a creation that shows up late). */
  const unlisted = new Set<string>();
  /** Creations of these projects are refused. */
  const refused = new Set<string>();
  /** Creations of these service ids are refused. */
  const broken = new Set<string>();
  const brokenAs = { code: 'FORBIDDEN' as 'FORBIDDEN' | 'INVALID_REQUEST' };
  /** A lift accepted and not yet applied (`reconciling`). */
  const slow = { lifts: false };
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
  const projectOf = (ref: string) => {
    const value = ref.slice('projects/'.length);
    return (
      [...numbers].find(([, number]) => number === value)?.[0] ?? value
    );
  };
  const money = (b: CloudBillingBudget) =>
    Number(b.amount.specifiedAmount?.units ?? 0) +
    (b.amount.specifiedAmount?.nanos ?? 0) / 1e9;
  const capOf = (b: CloudBillingBudget) =>
    b.spendCap as { outputState?: string; inputState?: string } | undefined;
  const enforce = () => {
    for (const b of budgets.values()) {
      const cap = capOf(b);
      if (cap?.outputState !== 'CONFIGURED') continue;
      const key = `${projectOf(b.budgetFilter.projects[0])}/${String(
        (b.budgetFilter.services as string[])[0],
      ).slice('services/'.length)}`;
      if ((spend.get(key) ?? 0) >= money(b)) cap.outputState = 'ENFORCED';
    }
  };
  const invalid = (message: string) =>
    new GcpCoreError('INVALID_REQUEST', message);

  /** Holds the next call of an operation until released. */
  const gates = new Map<string, { reached: () => void; open: Promise<void> }>();

  const request: GcpHttpClient['request'] = async (req: any) => {
    const operation = req.operation as string;
    const gate = gates.get(operation);
    if (gate) {
      gates.delete(operation);
      gate.reached();
      await gate.open;
    }
    const path = req.url.split('/v1/')[1] as string;
    calls.push({
      operation,
      name: path,
      ...(req.query?.updateMask ? { updateMask: req.query.updateMask } : {}),
    });
    const failure = failures.get(operation);
    const fail = () => {
      failure!.times--;
      if (failure!.times <= 0) failures.delete(operation);
      throw new GcpCoreError('UPSTREAM_UNAVAILABLE', `${operation} failed`);
    };
    if (failure && !failure.after) fail();
    enforce();
    let answer: unknown;
    if (operation === 'budgets.list') {
      const scope = req.query?.scope as string | undefined;
      answer = {
        budgets: [...budgets.values()]
          .filter(
            b =>
              !unlisted.has(b.name!) &&
              b.name!.startsWith(`${path.replace(/\/budgets$/, '')}/`) &&
              (!scope ||
                b.budgetFilter.projects.some(
                  p => projectOf(p) === projectOf(scope),
                )),
          )
          .map(copy),
      };
    } else if (operation === 'budgets.create') {
      const body = copy(req.body) as CloudBillingBudget;
      const filter = body.budgetFilter;
      if (refused.has(projectOf(filter.projects[0]))) {
        throw new GcpCoreError('FORBIDDEN', 'permission denied');
      }
      const [service] = (filter.services ?? []) as string[];
      if (broken.has(String(service).slice('services/'.length))) {
        throw new GcpCoreError(brokenAs.code, 'refused');
      }
      if (body.spendCap) {
        if (
          filter.projects.length !== 1 ||
          (filter.services as string[] | undefined)?.length !== 1 ||
          filter.creditTypesTreatment !== 'EXCLUDE_ALL_CREDITS' ||
          body.thresholdRules.length !== 3 ||
          body.notificationsRule?.pubsubTopic ||
          capOf(body)!.inputState !== 'CONFIGURED'
        ) {
          throw invalid('not a valid spend cap budget');
        }
        body.spendCap = { outputState: 'CONFIGURED' };
        const id = projectOf(filter.projects[0]);
        filter.projects = [`projects/${numbers.get(id) ?? id}`];
      }
      const name = `${path}/sim-cap-${++seq}`;
      budgets.set(name, { ...body, name, etag: `e${++seq}` });
      enforce();
      answer = copy(budgets.get(name));
    } else {
      const current = budgets.get(path);
      if (!current) throw new GcpCoreError('NOT_FOUND', 'budget not found');
      if (operation === 'budgets.patch') {
        const body = req.body as CloudBillingBudget;
        const mask = String(req.query?.updateMask ?? '').split(',');
        if (body.etag && body.etag !== current.etag) {
          throw new GcpCoreError('CONFLICT', 'the budget changed (etag)');
        }
        const cap = capOf(current);
        if (
          cap &&
          !mask.includes('spendCap') &&
          !mask.includes('spendCap.inputState')
        ) {
          throw invalid('spend_cap must be in the update mask');
        }
        if (
          cap?.outputState === 'ENFORCED' &&
          mask.some(m => m !== 'spendCap.inputState')
        ) {
          throw new GcpCoreError('CONFLICT', 'FAILED_PRECONDITION');
        }
        if (mask.includes('amount.specifiedAmount')) {
          current.amount = copy(body.amount);
        }
        if (mask.includes('spendCap') && !body.spendCap) {
          delete current.spendCap;
        } else if (mask.includes('spendCap.inputState')) {
          const input = capOf(body)?.inputState;
          if (input === 'AWAITING_NEXT_PERIOD') {
            if (cap!.outputState !== 'ENFORCED') {
              throw invalid('only an enforced cap can be lifted');
            }
            if (!slow.lifts) cap!.outputState = 'AWAITING_NEXT_PERIOD';
          } else if (input === 'CONFIGURED') {
            cap!.outputState = 'CONFIGURED';
          } else throw invalid('input_state');
        }
        current.etag = `e${++seq}`;
        enforce();
      }
      answer = copy(current);
    }
    if (failure?.after) fail();
    return answer as never;
  };

  return {
    http: { request } as GcpHttpClient,
    budgets,
    calls,
    numbers,
    slow,
    unlisted,
    refused,
    broken,
    brokenAs,
    hold(operation: string) {
      let reached!: () => void;
      let release!: () => void;
      const atGate = new Promise<void>(r => (reached = r));
      const open = new Promise<void>(r => (release = r));
      gates.set(operation, { reached, open });
      return { reached: atGate, release };
    },
    /** The month's gross cost of a service: Google enforces on its own. */
    spend(projectId: string, serviceId: string, amount: number) {
      spend.set(`${projectId}/${serviceId}`, amount);
      enforce();
    },
    /** A new month: spend back to zero and every spend cap configured again. */
    nextMonth() {
      spend.clear();
      for (const b of budgets.values()) {
        if (capOf(b)) capOf(b)!.outputState = 'CONFIGURED';
      }
    },
    fail(operation: string, options: { after?: boolean; times?: number } = {}) {
      failures.set(operation, { times: 1, ...options });
    },
  };
}
