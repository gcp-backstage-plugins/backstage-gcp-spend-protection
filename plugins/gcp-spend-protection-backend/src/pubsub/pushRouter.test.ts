import { mockServices } from '@backstage/backend-test-utils';
import express from 'express';
import request from 'supertest';
import type { CloudBillingBudget } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createSimulatedBudgetsClient } from '../budgets/budgetsClient';
import {
  createPushRouter,
  createWindowCache,
  PushDeps,
  READ_BACK_WINDOW_MS,
} from './pushRouter';
import { MAX_BUDGETS_PER_REFUSAL_KEY } from './refusalLimiter';

const now = new Date('2026-11-10T08:00:00Z');

const notification = {
  budgetDisplayName: 'spend-protection demo-project-001',
  costAmount: 910,
  costIntervalStart: '2026-11-01T00:00:00Z',
  budgetAmount: 1000,
  budgetAmountType: 'SPECIFIED_AMOUNT',
  alertThresholdExceeded: 0.9,
  currencyCode: 'EUR',
};
const push = (
  data: unknown,
  attributes: Record<string, string> = {
    budgetId: 'b-123',
    schemaVersion: '1.0',
  },
  messageId = 'm-1',
) => ({
  message: {
    data: Buffer.from(
      typeof data === 'string' ? data : JSON.stringify(data),
    ).toString('base64'),
    attributes,
    messageId,
    publishTime: '2026-11-10T07:59:00Z',
  },
  subscription:
    'projects/<gcp-project-id>/subscriptions/spend-protection-budget-push',
});

type Policy = { projectId: string; budgetResourceName: string | null };

/** The budget the adopter's IaC applied for demo-project-002, as the Budgets API returns it. */
const IAC_BUDGET: CloudBillingBudget = {
  name: 'billingAccounts/000000-000000-000000/budgets/tf-budget-9',
  displayName: 'gcp-spend-protection demo-project-002',
  budgetFilter: { projects: ['projects/demo-project-002'] },
  amount: { specifiedAmount: { currencyCode: 'EUR', units: '1000', nanos: 0 } },
  thresholdRules: [],
};

function setup(
  verifyOk = true,
  options: {
    mutationMode?: 'api' | 'gitops';
    billingAccountId?: string;
    policies?: Policy[];
    /** Billing account gcp-core reports for a project (undefined: unknown project). */
    projectAccounts?: Record<string, string>;
    /** Project number gcp-core reports for a project. */
    projectNumbers?: Record<string, string>;
    /** Budgets the Budgets API holds (default: the IaC budget); 'off': `pubsub.verifyBudget: false`. */
    budgets?: CloudBillingBudget[] | 'off';
  } = {},
) {
  const budgets = createSimulatedBudgetsClient();
  for (const b of options.budgets === 'off'
    ? []
    : options.budgets ?? [IAC_BUDGET]) {
    budgets.budgets.set(b.name!, JSON.parse(JSON.stringify(b)));
  }
  const policies = new Map<string, Policy>(
    (
      options.policies ?? [
        {
          projectId: 'demo-project-001',
          budgetResourceName:
            'billingAccounts/000000-000000-000000/budgets/b-123',
        },
      ]
    ).map(p => [p.projectId, { ...p }]),
  );
  const events = new Map<string, unknown>();
  /** Mirrors the store's `spend_budget_replaced`: `${projectId} ${budgetId}` of each replaced record. */
  const replaced = new Set<string>();
  const signals: unknown[] = [];
  let apply = async (_s: unknown): Promise<void> => {};
  let clock = now;
  const deps: PushDeps = {
    logger: mockServices.logger.mock(),
    now: () => clock,
    verify: jest.fn(async () =>
      verifyOk
        ? { ok: true as const }
        : { ok: false as const, reason: 'wrong_audience' as const },
    ),
    mutationMode: options.mutationMode ?? 'api',
    billingAccountId: options.billingAccountId,
    budgets: options.budgets === 'off' ? null : budgets,
    lookupProject: jest.fn(async (projectId: string) =>
      options.projectAccounts?.[projectId] === undefined &&
      options.projectNumbers?.[projectId] === undefined
        ? undefined
        : {
            billingAccountId: options.projectAccounts?.[projectId],
            projectNumber: options.projectNumbers?.[projectId],
          },
    ),
    store: {
      async findPolicyByBudgetId(id: string) {
        return [...policies.values()].find(
          p => p.budgetResourceName?.split('/').pop() === id,
        ) as any;
      },
      async getPolicy(projectId: string) {
        const p = policies.get(projectId);
        return (p ? { ...p } : undefined) as any;
      },
      async setBudgetResource(
        projectId: string,
        name: string,
        expected?: string | null,
      ) {
        const p = policies.get(projectId);
        if (!p) return false;
        if (expected !== undefined && p.budgetResourceName !== expected) {
          return false;
        }
        if (p.budgetResourceName && p.budgetResourceName !== name) {
          replaced.add(`${projectId} ${p.budgetResourceName.split('/').pop()}`);
        }
        p.budgetResourceName = name;
        return true;
      },
      async budgetWasTiedTo(projectId: string, budgetId: string) {
        return (
          replaced.has(`${projectId} ${budgetId}`) ||
          [...events.values()].some(
            (e: any) => e.projectId === projectId && e.budgetId === budgetId,
          )
        );
      },
      // Mirrors the store's transaction: duplicate → nothing; a failing signal → nothing stored.
      async recordBudgetNotification(e: any, raised: any[]) {
        if (events.has(e.messageId)) return 'duplicate' as const;
        const applied: unknown[] = [];
        for (const s of raised) {
          await apply(s);
          applied.push(s);
        }
        signals.push(...applied);
        events.set(e.messageId, e);
        return 'inserted' as const;
      },
    },
  };

  const app = express();
  app.use(createPushRouter(deps));
  const failSignals = () => {
    apply = async () => {
      throw new Error('database down');
    };
  };
  /** Moves the router's clock (the read-back window, #47). */
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  return {
    app,
    deps,
    events,
    signals,
    failSignals,
    policies,
    budgets,
    advance,
  };
}

describe('POST /v1/pubsub/budget', () => {
  describe('a budget the plugin did not create (gitops: applied by the IaC pipeline) is matched by display name', () => {
    const tfNotification = {
      ...notification,
      budgetDisplayName: 'gcp-spend-protection demo-project-002',
    };
    const tfAttributes = {
      budgetId: 'tf-budget-9',
      billingAccountId: '000000-000000-000000',
      schemaVersion: '1.0',
    };
    const unlearned = [
      { projectId: 'demo-project-002', budgetResourceName: null },
    ];

    const ACCOUNT = '000000-000000-000000';
    const send = (
      app: express.Express,
      attrs: Record<string, string> = tfAttributes,
      messageId = 'm-1',
      data: unknown = tfNotification,
    ) =>
      request(app)
        .post('/v1/pubsub/budget')
        .set('authorization', 'Bearer t')
        .send(push(data, attrs, messageId));

    it.each([
      ['the configured billing account', { billingAccountId: ACCOUNT }],
      [
        "the project's billing account from gcp-core",
        { projectAccounts: { 'demo-project-002': ACCOUNT } },
      ],
    ])(
      'gitops: learns the budget id on the first notification, checked against %s, and raises the alert',
      async (_c, extra) => {
        const { app, signals, policies, events } = setup(true, {
          mutationMode: 'gitops',
          policies: unlearned,
          ...extra,
        });
        const res = await send(app);
        expect(res.status).toBe(204);
        expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
          'billingAccounts/000000-000000-000000/budgets/tf-budget-9',
        );
        expect(events.get('m-1')).toMatchObject({
          projectId: 'demo-project-002',
        });
        expect(signals).toEqual([
          expect.objectContaining({ projectId: 'demo-project-002' }),
        ]);
      },
    );

    it('gitops: a budget recreated by the pipeline (new id) replaces the stale one', async () => {
      const { app, signals, policies } = setup(true, {
        mutationMode: 'gitops',
        billingAccountId: ACCOUNT,
        policies: [
          {
            projectId: 'demo-project-002',
            budgetResourceName:
              'billingAccounts/000000-000000-000000/budgets/tf-old',
          },
        ],
      });
      await send(app);
      expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
        'billingAccounts/000000-000000-000000/budgets/tf-budget-9',
      );
      expect(signals).toHaveLength(1);
    });

    it('gitops, pubsub.verifyBudget false: two budgets with the same display name never flip the recorded id; the older one is named in a warning', async () => {
      const { app, signals, policies, deps } = setup(true, {
        mutationMode: 'gitops',
        billingAccountId: ACCOUNT,
        policies: unlearned,
        budgets: 'off',
      });
      const ids = ['aaa', 'bbb', 'aaa', 'bbb', 'aaa'];
      for (const [i, budgetId] of ids.entries()) {
        await send(app, { ...tfAttributes, budgetId }, `m-${i}`);
      }
      expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
        'billingAccounts/000000-000000-000000/budgets/bbb',
      );
      // aaa (first), bbb (replaces it), bbb again: aaa never raises an alert once replaced.
      expect(signals).toHaveLength(3);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('aaa'),
      );
    });

    it('api: never learns a budget from a notification; the budget-sync job records the budget it manages', async () => {
      for (const policies of [
        unlearned,
        [
          {
            projectId: 'demo-project-002',
            budgetResourceName:
              'billingAccounts/000000-000000-000000/budgets/mine',
          },
        ],
      ]) {
        const {
          app,
          signals,
          policies: after,
          deps,
        } = setup(true, {
          billingAccountId: ACCOUNT,
          projectAccounts: { 'demo-project-002': ACCOUNT },
          policies,
        });
        const res = await send(app);
        expect(res.status).toBe(204);
        expect(after.get('demo-project-002')?.budgetResourceName).toBe(
          policies[0].budgetResourceName,
        );
        expect(signals).toEqual([]);
        expect(deps.lookupProject).not.toHaveBeenCalled();
      }
    });

    it('gitops: a budget recorded meanwhile by another writer is kept (compare-and-set), the notification raises nothing', async () => {
      const { app, signals, policies, deps } = setup(true, {
        mutationMode: 'gitops',
        billingAccountId: ACCOUNT,
        policies: unlearned,
      });
      const getPolicy = deps.store.getPolicy;
      deps.store.getPolicy = async id => {
        const read = await getPolicy(id);
        policies.get(id)!.budgetResourceName =
          'billingAccounts/000000-000000-000000/budgets/other-writer';
        return read;
      };
      expect((await send(app)).status).toBe(204);
      expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
        'billingAccounts/000000-000000-000000/budgets/other-writer',
      );
      expect(signals).toEqual([]);
    });

    it.each([
      [
        'another billing account than the configured one',
        { billingAccountId: '111111-111111-111111' },
        tfAttributes,
        tfNotification,
      ],
      [
        "another billing account than the project's, from gcp-core",
        { projectAccounts: { 'demo-project-002': '111111-111111-111111' } },
        tfAttributes,
        tfNotification,
      ],
      [
        'no account to check against (none configured, gcp-core does not know the project)',
        {},
        tfAttributes,
        tfNotification,
      ],
      [
        'a notification without a billing account, even with one configured',
        { billingAccountId: ACCOUNT },
        { budgetId: 'tf-budget-9' },
        tfNotification,
      ],
      [
        'a billing account that is not an account id',
        { projectAccounts: { 'demo-project-002': 'x/../y' } },
        { ...tfAttributes, billingAccountId: 'x/../y' },
        tfNotification,
      ],
      [
        'a display name the plugin does not write',
        { billingAccountId: ACCOUNT },
        tfAttributes,
        { ...notification, budgetDisplayName: 'team budget demo-project-002' },
      ],
      [
        'a project without a policy',
        { billingAccountId: ACCOUNT },
        tfAttributes,
        {
          ...notification,
          budgetDisplayName: 'gcp-spend-protection demo-project-003',
        },
      ],
    ])(
      'gitops: stores without alert and learns nothing: %s',
      async (_c, extra, attrs, data) => {
        const { app, signals, policies, events } = setup(true, {
          mutationMode: 'gitops',
          policies: unlearned,
          ...extra,
        });
        const res = await send(
          app,
          attrs as Record<string, string>,
          'm-1',
          data,
        );
        expect(res.status).toBe(204);
        expect(events.size).toBe(1);
        expect(signals).toEqual([]);
        expect(policies.get('demo-project-002')?.budgetResourceName).toBeNull();
      },
    );

    it('a budget id that is not a resource id is a 400 and nothing is stored or learned', async () => {
      const { app, signals, policies, events } = setup(true, {
        mutationMode: 'gitops',
        policies: unlearned,
        billingAccountId: ACCOUNT,
      });
      const res = await send(
        app,
        { ...tfAttributes, budgetId: 'x/../y' } as Record<string, string>,
        'm-1',
        tfNotification,
      );
      expect(res.status).toBe(400);
      expect(events.size).toBe(0);
      expect(signals).toEqual([]);
      expect(policies.get('demo-project-002')?.budgetResourceName).toBeNull();
    });

    describe("gitops: a budget is tied only once the Budgets API shows it is the project's (security hardening, #44)", () => {
      const other = (
        patch: Partial<CloudBillingBudget>,
      ): CloudBillingBudget => ({
        ...IAC_BUDGET,
        ...patch,
      });

      it.each([
        [
          'the Budgets API holds no budget of that id',
          'not_listed',
          [] as CloudBillingBudget[],
        ],
        [
          "the project's budget of that display name has another id",
          'other_id',
          [
            other({
              name: 'billingAccounts/000000-000000-000000/budgets/real-1',
            }),
          ],
        ],
        [
          'the budget of that id tracks more than the project',
          'not_owned',
          [
            other({
              budgetFilter: {
                projects: [
                  'projects/demo-project-002',
                  'projects/demo-project-003',
                ],
              },
            }),
          ],
        ],
      ])(
        'stores without alert and ties nothing when %s (refused, reason %s)',
        async (_c, reason, onGoogle) => {
          const { app, signals, policies, events, deps } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: unlearned,
            budgets: onGoogle,
          });
          expect((await send(app)).status).toBe(204);
          expect(events.size).toBe(1);
          expect(signals).toEqual([]);
          expect(
            policies.get('demo-project-002')?.budgetResourceName,
          ).toBeNull();
          expect(deps.logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('tf-budget-9'),
            expect.objectContaining({ code: 'BUDGET_NOT_VERIFIED', reason }),
          );
          expect(deps.logger.warn).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ code: 'BUDGET_READ_FAILED' }),
          );
        },
      );

      it('a refused id does not block the real budget: its next notification is tied and alerts', async () => {
        const { app, signals, policies } = setup(true, {
          mutationMode: 'gitops',
          billingAccountId: ACCOUNT,
          policies: unlearned,
        });
        await send(app, { ...tfAttributes, budgetId: 'invented-1' }, 'm-1');
        expect(policies.get('demo-project-002')?.budgetResourceName).toBeNull();
        await send(app, tfAttributes, 'm-2');
        expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
          IAC_BUDGET.name,
        );
        expect(signals).toHaveLength(1);
      });

      it('reads the budgets of the notified account scoped to the project, and checks the scope against the project number gcp-core knows', async () => {
        const NUMBER = String(10 ** 11 + 7);
        const byNumber = other({
          budgetFilter: { projects: [`projects/${NUMBER}`] },
        });
        // No number known: the list scoped to the project vouches for a filter by number (budgets.list `scope`).
        for (const [number, tied] of [
          [NUMBER, true],
          [String(10 ** 11 + 9), false],
          [undefined, true],
        ] as const) {
          const { app, policies, budgets } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            projectNumbers: number ? { 'demo-project-002': number } : {},
            policies: [
              { projectId: 'demo-project-002', budgetResourceName: null },
            ],
            budgets: [],
          });
          const find = jest
            .spyOn(budgets, 'listByDisplayName')
            .mockResolvedValue([byNumber]);
          await send(app);
          expect(find).toHaveBeenCalledWith(
            ACCOUNT,
            'gcp-spend-protection demo-project-002',
            'projects/demo-project-002',
          );
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            tied ? IAC_BUDGET.name : null,
          );
        }
      });

      it('with a configured account, a gcp-core lookup failure only loses the project number: the scoped read still vouches', async () => {
        const { app, policies, deps } = setup(true, {
          mutationMode: 'gitops',
          billingAccountId: ACCOUNT,
          policies: unlearned,
        });
        (deps.lookupProject as jest.Mock).mockRejectedValue(new Error('down'));
        await send(app);
        expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
          IAC_BUDGET.name,
        );
      });

      it('a Budgets API failure ties nothing and still acknowledges', async () => {
        const { app, signals, policies, budgets } = setup(true, {
          mutationMode: 'gitops',
          billingAccountId: ACCOUNT,
          policies: unlearned,
        });
        jest
          .spyOn(budgets, 'listByDisplayName')
          .mockRejectedValue(new Error('PERMISSION_DENIED'));
        expect((await send(app)).status).toBe(204);
        expect(signals).toEqual([]);
        expect(policies.get('demo-project-002')?.budgetResourceName).toBeNull();
      });

      describe('a replaced budget id (#41)', () => {
        const ZNAME = 'billingAccounts/000000-000000-000000/budgets/tf-new';
        const Z = other({ name: ZNAME });
        const XNAME = 'billingAccounts/000000-000000-000000/budgets/api-x';
        const X = other({ name: XNAME });

        it('A: a budget replaced by a duplicate is tied again once the Budgets API no longer lists the duplicate', async () => {
          const { app, signals, policies, budgets, deps, advance } = setup(
            true,
            {
              mutationMode: 'gitops',
              billingAccountId: ACCOUNT,
              policies: unlearned,
              budgets: [IAC_BUDGET, Z],
            },
          );
          await send(app, tfAttributes, 'm-1'); // Y tied
          await send(app, { ...tfAttributes, budgetId: 'tf-new' }, 'm-2'); // Z: the newest replaces it
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            ZNAME,
          );
          await send(app, tfAttributes, 'm-3'); // Y: replaced while Z is listed
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            ZNAME,
          );
          expect(signals).toHaveLength(2);
          expect(deps.logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('tf-budget-9'),
          );
          budgets.remove(ZNAME); // the duplicate is deleted
          // Within the read-back window the listing read before the deletion still answers (#47).
          await send(app, tfAttributes, 'm-4');
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            ZNAME,
          );
          advance(READ_BACK_WINDOW_MS);
          await send(app, tfAttributes, 'm-4b');
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            IAC_BUDGET.name,
          );
          expect(signals).toHaveLength(3);
          // The deleted duplicate is not listed: a late notification of it ties nothing.
          await send(app, { ...tfAttributes, budgetId: 'tf-new' }, 'm-5');
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            IAC_BUDGET.name,
          );
          expect(signals).toHaveLength(3);
        });

        it('B: the newest id wins over a recorded budget that never notified, in both orders of the listing', async () => {
          for (const listing of [
            [X, IAC_BUDGET],
            [IAC_BUDGET, X],
          ]) {
            const { app, signals, policies } = setup(true, {
              mutationMode: 'gitops',
              billingAccountId: ACCOUNT,
              // The budget-sync job recorded X in mutationMode api; it never notified.
              policies: [
                { projectId: 'demo-project-002', budgetResourceName: XNAME },
              ],
              budgets: listing,
            });
            await send(app, tfAttributes, 'm-1'); // Y, the IaC budget, replaces X
            expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
              IAC_BUDGET.name,
            );
            await send(app, { ...tfAttributes, budgetId: 'api-x' }, 'm-2');
            expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
              IAC_BUDGET.name,
            );
            expect(signals).toHaveLength(1);
          }
        });

        it('B, pubsub.verifyBudget false: a recorded budget that never notified does not take the record back', async () => {
          const { app, signals, policies } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: [
              { projectId: 'demo-project-002', budgetResourceName: XNAME },
            ],
            budgets: 'off',
          });
          await send(app, tfAttributes, 'm-1');
          await send(app, { ...tfAttributes, budgetId: 'api-x' }, 'm-2');
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            IAC_BUDGET.name,
          );
          expect(signals).toHaveLength(1);
        });

        it('A, pubsub.verifyBudget false: no automatic recovery; the operator reset (record cleared) ties the next notification', async () => {
          const { app, signals, policies } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: unlearned,
            budgets: 'off',
          });
          await send(app, tfAttributes, 'm-1');
          await send(app, { ...tfAttributes, budgetId: 'tf-new' }, 'm-2');
          await send(app, tfAttributes, 'm-3');
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            ZNAME,
          );
          policies.get('demo-project-002')!.budgetResourceName = null; // operator reset
          await send(app, tfAttributes, 'm-4');
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            IAC_BUDGET.name,
          );
          expect(signals).toHaveLength(3);
        });

        it('a Budgets API failure never ties a replaced id back, and is logged as a read failure', async () => {
          const { app, policies, budgets, deps, advance } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: unlearned,
            budgets: [IAC_BUDGET, Z],
          });
          await send(app, tfAttributes, 'm-1');
          await send(app, { ...tfAttributes, budgetId: 'tf-new' }, 'm-2');
          budgets.remove(ZNAME);
          jest
            .spyOn(budgets, 'listByDisplayName')
            .mockRejectedValue(new Error('down'));
          advance(READ_BACK_WINDOW_MS); // the next read happens (#47)
          await send(app, tfAttributes, 'm-3');
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            ZNAME,
          );
          // A tie-back attempt that cannot read is a read failure (#46), not a refusal nor a replaced-id warning.
          expect(deps.logger.warn).toHaveBeenLastCalledWith(
            expect.stringContaining('tf-budget-9'),
            {
              code: 'BUDGET_READ_FAILED',
              budgetId: 'tf-budget-9',
              projectId: 'demo-project-002',
              errorClass: 'INTERNAL',
            },
          );
          expect(deps.logger.warn).not.toHaveBeenCalledWith(
            expect.stringContaining('was replaced by'),
          );
          expect(deps.logger.warn).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ code: 'BUDGET_NOT_VERIFIED' }),
          );
        });
      });

      it.each([
        [
          'a refused permission',
          new GcpCoreError('FORBIDDEN', 'denied'),
          'FORBIDDEN',
        ],
        [
          'an unavailable API',
          new GcpCoreError('UPSTREAM_UNAVAILABLE', 'down'),
          'UPSTREAM_UNAVAILABLE',
        ],
        ['an unknown error', new Error('boom'), 'INTERNAL'],
      ])(
        'a read failure (%s) is logged as BUDGET_READ_FAILED with its error class, never as a refusal, and logs no token or payload',
        async (_c, error, errorClass) => {
          const { app, budgets, deps } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: unlearned,
          });
          const secret = ['ya29', 'secret-token-value'].join('.'); // made up
          (error as Error).message = `${(error as Error).message} ${secret}`;
          jest.spyOn(budgets, 'listByDisplayName').mockRejectedValue(error);
          expect((await send(app)).status).toBe(204);
          expect(deps.logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('tf-budget-9'),
            {
              code: 'BUDGET_READ_FAILED',
              budgetId: 'tf-budget-9',
              projectId: 'demo-project-002',
              errorClass,
            },
          );
          expect(deps.logger.warn).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ code: 'BUDGET_NOT_VERIFIED' }),
          );
          const logged = JSON.stringify([
            (deps.logger.warn as jest.Mock).mock.calls,
            (deps.logger.info as jest.Mock).mock.calls,
            (deps.logger.error as jest.Mock).mock.calls,
          ]);
          expect(logged).not.toContain(secret);
          expect(logged).not.toContain('boom');
          expect(logged).not.toContain('Bearer');
          expect(logged).not.toContain('costAmount');
        },
      );

      it('a router built without a Budgets client fails closed: nothing is tied unless the read-back is switched off explicitly', async () => {
        const { deps, policies, signals } = setup(true, {
          mutationMode: 'gitops',
          billingAccountId: ACCOUNT,
          policies: unlearned,
        });
        // A caller that leaves the client out (plain JavaScript, a cast) gets no trust from the omission.
        const omitted = { ...deps } as Partial<PushDeps>;
        delete omitted.budgets;
        const app = express();
        app.use(createPushRouter(omitted as PushDeps));
        expect((await send(app)).status).toBe(204);
        expect(policies.get('demo-project-002')?.budgetResourceName).toBeNull();
        expect(signals).toEqual([]);
        expect(deps.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('tf-budget-9'),
          expect.objectContaining({ code: 'BUDGET_READ_FAILED' }),
        );
      });

      describe('the read-back costs at most one Budgets API read per project and window (#47)', () => {
        const invented = (i: number) => ({
          ...tfAttributes,
          budgetId: `invented-${i}`,
        });

        it('notifications with many budget ids for one project share one read within the window', async () => {
          const { app, budgets, policies, signals, advance } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: unlearned,
          });
          const list = jest.spyOn(budgets, 'listByDisplayName');
          for (let i = 0; i < 20; i++) {
            expect((await send(app, invented(i), `m-${i}`)).status).toBe(204);
          }
          expect(list).toHaveBeenCalledTimes(1);
          expect(
            policies.get('demo-project-002')?.budgetResourceName,
          ).toBeNull();
          // The real budget is answered from the same listing: tied, alert raised, still no new read.
          await send(app, tfAttributes, 'm-real');
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            IAC_BUDGET.name,
          );
          expect(signals).toHaveLength(1);
          expect(list).toHaveBeenCalledTimes(1);
          advance(READ_BACK_WINDOW_MS - 1);
          await send(app, invented(99), 'm-99');
          expect(list).toHaveBeenCalledTimes(1);
          advance(1);
          await send(app, invented(100), 'm-100');
          expect(list).toHaveBeenCalledTimes(2);
        });

        it('concurrent notifications share the read in flight', async () => {
          const { app, budgets } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: unlearned,
          });
          const list = jest.spyOn(budgets, 'listByDisplayName');
          const answers = await Promise.all(
            [0, 1, 2, 3, 4].map(i => send(app, invented(i), `m-${i}`)),
          );
          expect(answers.map(a => a.status)).toEqual([204, 204, 204, 204, 204]);
          expect(list).toHaveBeenCalledTimes(1);
        });

        it('a failed read counts too: no new read before the window ends, and every id in it is a read failure', async () => {
          const { app, budgets, deps, advance, policies } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: unlearned,
          });
          const list = jest
            .spyOn(budgets, 'listByDisplayName')
            .mockRejectedValueOnce(new GcpCoreError('FORBIDDEN', 'denied'));
          for (let i = 0; i < 5; i++) await send(app, invented(i), `m-${i}`);
          await send(app, tfAttributes, 'm-real');
          expect(list).toHaveBeenCalledTimes(1);
          expect(deps.logger.warn).toHaveBeenLastCalledWith(
            expect.stringContaining('tf-budget-9'),
            expect.objectContaining({
              code: 'BUDGET_READ_FAILED',
              errorClass: 'FORBIDDEN',
            }),
          );
          expect(
            policies.get('demo-project-002')?.budgetResourceName,
          ).toBeNull();
          advance(READ_BACK_WINDOW_MS);
          await send(app, tfAttributes, 'm-real-2');
          expect(list).toHaveBeenCalledTimes(2);
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            IAC_BUDGET.name,
          );
        });

        it('without a configured billing account, the gcp-core project lookup is windowed per project too, whatever the account a message names', async () => {
          const { app, budgets, deps, advance } = setup(true, {
            mutationMode: 'gitops',
            projectAccounts: { 'demo-project-002': ACCOUNT },
            policies: unlearned,
          });
          const list = jest.spyOn(budgets, 'listByDisplayName');
          for (let i = 0; i < 20; i++) {
            await send(app, invented(i), `m-r${i}`);
            await send(
              app,
              { ...invented(i), billingAccountId: '111111-111111-111111' },
              `m-w${i}`,
            );
          }
          expect(deps.lookupProject).toHaveBeenCalledTimes(1);
          expect(list).toHaveBeenCalledTimes(1);
          advance(READ_BACK_WINDOW_MS);
          await send(app, invented(99), 'm-99');
          expect(deps.lookupProject).toHaveBeenCalledTimes(2);
          expect(list).toHaveBeenCalledTimes(2);
        });

        it('a failed gcp-core lookup is kept for the window as well: nothing tied, no new lookup', async () => {
          const { app, deps, policies, advance } = setup(true, {
            mutationMode: 'gitops',
            projectAccounts: { 'demo-project-002': ACCOUNT },
            policies: unlearned,
          });
          (deps.lookupProject as jest.Mock).mockRejectedValueOnce(
            new Error('down'),
          );
          for (let i = 0; i < 10; i++) await send(app, invented(i), `m-${i}`);
          await send(app, tfAttributes, 'm-real');
          expect(deps.lookupProject).toHaveBeenCalledTimes(1);
          expect(
            policies.get('demo-project-002')?.budgetResourceName,
          ).toBeNull();
          advance(READ_BACK_WINDOW_MS);
          await send(app, tfAttributes, 'm-real-2');
          expect(deps.lookupProject).toHaveBeenCalledTimes(2);
          expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
            IAC_BUDGET.name,
          );
        });

        it('a clock that went back is a miss: the project is read again', async () => {
          const { app, budgets, advance } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: unlearned,
          });
          const list = jest.spyOn(budgets, 'listByDisplayName');
          await send(app, invented(1), 'm-1');
          advance(-1000);
          await send(app, invented(2), 'm-2');
          expect(list).toHaveBeenCalledTimes(2);
        });

        it('each project has its own window, and a message refused before the read causes none', async () => {
          const { app, budgets } = setup(true, {
            mutationMode: 'gitops',
            billingAccountId: ACCOUNT,
            policies: [
              { projectId: 'demo-project-002', budgetResourceName: null },
              { projectId: 'demo-project-003', budgetResourceName: null },
            ],
          });
          const list = jest.spyOn(budgets, 'listByDisplayName');
          const for3 = {
            ...tfNotification,
            budgetDisplayName: 'gcp-spend-protection demo-project-003',
          };
          await send(app, invented(1), 'm-1');
          await send(app, invented(2), 'm-2', for3);
          await send(app, invented(3), 'm-3', for3);
          expect(list).toHaveBeenCalledTimes(2);
          // Unconfigured project, another billing account: refused before any read.
          await send(app, invented(4), 'm-4', {
            ...tfNotification,
            budgetDisplayName: 'gcp-spend-protection not-configured',
          });
          await send(
            app,
            { ...invented(5), billingAccountId: '111111-111111-111111' },
            'm-5',
          );
          expect(list).toHaveBeenCalledTimes(2);
        });
      });

      it('pubsub.verifyBudget false: ties by display name and account alone, as before', async () => {
        const { app, policies } = setup(true, {
          mutationMode: 'gitops',
          billingAccountId: ACCOUNT,
          policies: unlearned,
          budgets: 'off',
        });
        await send(app, { ...tfAttributes, budgetId: 'invented-1' });
        expect(policies.get('demo-project-002')?.budgetResourceName).toBe(
          'billingAccounts/000000-000000-000000/budgets/invented-1',
        );
      });
    });

    it('gitops: a gcp-core lookup failure learns nothing and still acknowledges', async () => {
      const { app, signals, policies, deps } = setup(true, {
        mutationMode: 'gitops',
        policies: unlearned,
      });
      (deps.lookupProject as jest.Mock).mockRejectedValue(new Error('down'));
      expect((await send(app)).status).toBe(204);
      expect(signals).toEqual([]);
      expect(policies.get('demo-project-002')?.budgetResourceName).toBeNull();
    });
  });

  it('stores a verified notification once and raises a BUDGET signal (204 = ack)', async () => {
    const { app, events, signals } = setup();
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push(notification));
    expect(res.status).toBe(204);
    expect(events.get('m-1')).toMatchObject({
      projectId: 'demo-project-001',
      budgetId: 'b-123',
      thresholdPct: 90,
      kind: 'ACTUAL',
    });
    expect(signals).toEqual([
      expect.objectContaining({
        signalType: 'BUDGET',
        thresholdPct: 90,
        severity: 'WARNING',
        projectId: 'demo-project-001',
      }),
    ]);
  });

  it('acknowledges a redelivered message without a second signal', async () => {
    const { app, signals } = setup();
    await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push(notification));
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push(notification));
    expect(res.status).toBe(204);
    expect(signals).toHaveLength(1);
  });

  it('answers 401 and stores nothing when the token is refused', async () => {
    const { app, events, deps } = setup(false);
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push(notification));
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'invalid push token' },
    });
    expect(events.size).toBe(0);
    expect(deps.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('wrong_audience'),
    );
  });

  it('acknowledges an unknown budget (no retry storm), logs it, raises nothing', async () => {
    const { app, signals, deps } = setup();
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push(notification, { budgetId: 'b-unknown' }));
    expect(res.status).toBe(204);
    expect(signals).toHaveLength(0);
    expect(deps.logger.info).toHaveBeenCalledWith(
      expect.stringContaining('b-unknown'),
    );
  });

  it('answers 500 and stores no event when raising the signal fails, so Pub/Sub redelivers', async () => {
    const { app, events, failSignals } = setup();
    failSignals();
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push(notification));
    expect(res.status).toBe(500);
    expect(events.size).toBe(0);
  });

  it('stores a forecast-only notification as FORECAST with its threshold', async () => {
    const { app, events, signals } = setup();
    const { alertThresholdExceeded: _a, ...rest } = notification;
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push({ ...rest, forecastThresholdExceeded: 1.0 }));
    expect(res.status).toBe(204);
    expect(events.get('m-1')).toMatchObject({
      kind: 'FORECAST',
      thresholdPct: 100,
    });
    expect(signals).toEqual([expect.objectContaining({ basis: 'FORECAST' })]);
  });

  it('acknowledges a notification without a crossed threshold without a signal', async () => {
    const { app, signals, events } = setup();
    const { alertThresholdExceeded: _a, ...quiet } = notification;
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push(quiet));
    expect(res.status).toBe(204);
    expect(events.size).toBe(1);
    expect(events.get('m-1')).toMatchObject({
      kind: 'STATUS',
      thresholdPct: null,
    });
    expect(signals).toHaveLength(0);
  });

  it.each([
    ['no message', {}],
    ['data that is not base64 JSON', push('not json')],
    [
      'a payload without costAmount',
      push({ ...notification, costAmount: undefined }),
    ],
    [
      'no messageId',
      {
        message: {
          data: push(notification).message.data,
          attributes: { budgetId: 'b-123' },
        },
      },
    ],
  ])('answers 400 on %s', async (_name, body) => {
    const { app, signals } = setup();
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
    expect(signals).toHaveLength(0);
  });

  it('accepts the snake_case message_id form', async () => {
    const { app, events } = setup();
    const body = push(notification);
    const { messageId, ...rest } = body.message;
    const res = await request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send({ ...body, message: { ...rest, message_id: messageId } });
    expect(res.status).toBe(204);
    expect(events.has('m-1')).toBe(true);
  });
});

describe('createWindowCache (#47)', () => {
  it('drops expired entries, and entries from a clock that went back, when it loads', async () => {
    let t = now.getTime();
    const cache = createWindowCache<number>(() => new Date(t));
    await cache.get('a', async () => 1);
    await cache.get('b', async () => 2);
    expect(cache.size()).toBe(2);
    t += READ_BACK_WINDOW_MS;
    await cache.get('c', async () => 3);
    expect(cache.size()).toBe(1); // a and b expired
    t -= 2 * READ_BACK_WINDOW_MS; // the clock went back: c is now in the future
    await cache.get('d', async () => 4);
    expect(cache.size()).toBe(1);
    expect(await cache.get('d', async () => 5)).toBe(4);
  });
});

describe('refused notifications cost a bounded number of rows and log lines (#78)', () => {
  const ACCOUNT = '000000-000000-000000';
  const MAX = MAX_BUDGETS_PER_REFUSAL_KEY + 1;
  const attrs = (budgetId: string) => ({
    budgetId,
    billingAccountId: ACCOUNT,
    schemaVersion: '1.0',
  });
  const iac = {
    ...notification,
    budgetDisplayName: 'gcp-spend-protection demo-project-002',
  };
  const send = (
    app: express.Express,
    budgetId: string,
    messageId: string,
    data: unknown = iac,
  ) =>
    request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(push(data, attrs(budgetId), messageId));
  const unlearned = [
    { projectId: 'demo-project-002', budgetResourceName: null },
  ];
  const lines = (fn: unknown, text: string) =>
    (fn as jest.Mock).mock.calls.filter(c => String(c[0]).includes(text))
      .length;

  it('api mode: many forged messages for unmanaged budgets store a bounded number of rows and log lines', async () => {
    const { app, events, deps, signals } = setup();
    for (let i = 0; i < 300; i++) {
      expect((await send(app, `forged-${i}`, `m-${i}`)).status).toBe(204);
    }
    expect(events.size).toBe(MAX);
    expect(lines(deps.logger.info, 'unknown budget')).toBe(MAX);
    expect(signals).toHaveLength(0);
  });

  it('the same budget id sent again and again is stored and logged once per window', async () => {
    const { app, events, deps } = setup();
    for (let i = 0; i < 100; i++) await send(app, 'b-unknown', `m-${i}`);
    expect(events.size).toBe(1);
    expect(lines(deps.logger.info, 'b-unknown')).toBe(1);
  });

  it('a new window records again, and the row and the log line carry the number of refusals left out', async () => {
    const { app, events, deps, advance } = setup();
    for (let i = 0; i < 10; i++) await send(app, 'b-unknown', `m-${i}`);
    expect(events.size).toBe(1);
    expect(events.get('m-0')).toMatchObject({ suppressedBefore: 0 });
    advance(READ_BACK_WINDOW_MS - 1);
    await send(app, 'b-unknown', 'm-edge');
    expect(events.size).toBe(1);
    advance(1);
    await send(app, 'b-unknown', 'm-next');
    expect(events.size).toBe(2);
    expect(events.get('m-next')).toMatchObject({ suppressedBefore: 10 });
    expect(deps.logger.info).toHaveBeenLastCalledWith(
      expect.stringContaining('10 similar'),
    );
    // and the next window starts counting again
    advance(READ_BACK_WINDOW_MS);
    await send(app, 'b-unknown', 'm-third');
    expect(events.get('m-third')).toMatchObject({ suppressedBefore: 0 });
  });

  it('gitops: forged messages naming projects nobody configured collapse into one key', async () => {
    const { app, events, deps } = setup(true, { mutationMode: 'gitops' });
    for (let i = 0; i < 200; i++) {
      await send(app, 'forged-same', `m-${i}`, {
        ...notification,
        budgetDisplayName: `gcp-spend-protection nobody-${i}`,
      });
    }
    expect(events.size).toBe(1);
    expect(lines(deps.logger.info, 'unknown budget')).toBe(1);
  });

  it('gitops: refusals of a configured project (read-back says no) are bounded in rows and warnings', async () => {
    const { app, events, deps } = setup(true, {
      mutationMode: 'gitops',
      billingAccountId: ACCOUNT,
      policies: unlearned,
    });
    for (let i = 0; i < 300; i++) await send(app, `invented-${i}`, `m-${i}`);
    expect(events.size).toBe(MAX);
    expect(lines(deps.logger.warn, 'not tied to demo-project-002')).toBe(MAX);
    expect(lines(deps.logger.info, 'unknown budget')).toBe(MAX);
  });

  it('gitops: a failing read-back is bounded the same way', async () => {
    const { app, events, deps, budgets } = setup(true, {
      mutationMode: 'gitops',
      billingAccountId: ACCOUNT,
      policies: unlearned,
    });
    jest
      .spyOn(budgets, 'listByDisplayName')
      .mockRejectedValue(new GcpCoreError('FORBIDDEN', 'denied'));
    for (let i = 0; i < 100; i++) await send(app, `invented-${i}`, `m-${i}`);
    expect(events.size).toBe(MAX);
    expect(lines(deps.logger.warn, 'could not be read')).toBe(MAX);
  });

  it('gitops: another billing account is a refusal of its own, apart from the read-back ones', async () => {
    const { app, events, deps } = setup(true, {
      mutationMode: 'gitops',
      billingAccountId: ACCOUNT,
      policies: unlearned,
    });
    const wrong = {
      ...attrs('b-x'),
      billingAccountId: '111111-111111-111111',
    };
    const post = (a: Record<string, string>, id: string) =>
      request(app)
        .post('/v1/pubsub/budget')
        .set('authorization', 'Bearer t')
        .send(push(iac, a, id));
    for (let i = 0; i < 50; i++) await post(wrong, `w-${i}`);
    await post(attrs('b-x'), 'right-account');
    expect(events.size).toBe(2); // one per reason, not one for the budget id
    expect(lines(deps.logger.info, 'another billing account')).toBe(1);
  });

  it('a notification of a managed budget is never left out', async () => {
    const { app, events, signals } = setup();
    for (let i = 0; i < 30; i++) {
      await send(app, 'b-123', `m-${i}`, notification);
    }
    expect(events.size).toBe(30);
    expect(signals).toHaveLength(30);
  });

  it('a row that failed to store does not use up the window: the redelivery is recorded', async () => {
    const { app, events, deps } = setup();
    const record = deps.store.recordBudgetNotification;
    deps.store.recordBudgetNotification = jest
      .fn()
      .mockRejectedValueOnce(new Error('database down'))
      .mockImplementation(record);
    expect((await send(app, 'b-unknown', 'm-1')).status).toBe(500);
    expect((await send(app, 'b-unknown', 'm-1')).status).toBe(204);
    expect(events.size).toBe(1);
  });

  it('a store that always fails logs no refusal line, whatever the deliveries: lines follow stored rows only', async () => {
    const { app, deps } = setup();
    deps.store.recordBudgetNotification = jest
      .fn()
      .mockRejectedValue(new Error('database down'));
    for (let i = 0; i < 50; i++) {
      expect((await send(app, 'b-unknown', `m-${i}`)).status).toBe(500);
    }
    expect(lines(deps.logger.info, 'unknown budget')).toBe(0);
    // once the store is back, the next delivery is recorded and logged once
  });

  it('gitops: a store that always fails logs no refusal warning either', async () => {
    const { app, deps } = setup(true, {
      mutationMode: 'gitops',
      billingAccountId: ACCOUNT,
      policies: unlearned,
    });
    deps.store.recordBudgetNotification = jest
      .fn()
      .mockRejectedValue(new Error('database down'));
    for (let i = 0; i < 50; i++) await send(app, `invented-${i % 3}`, `m-${i}`);
    expect(lines(deps.logger.warn, 'not tied to demo-project-002')).toBe(0);
  });

  it('fields that become columns are bounded at parse time: a value the column would refuse is a 400, never a failing store', async () => {
    const { app, events, deps } = setup();
    const store = jest.spyOn(deps.store, 'recordBudgetNotification');
    const tooLong = 'x'.repeat(129);
    const cases: Array<[string, unknown, Record<string, string>, string]> = [
      ['budget id', notification, attrs(tooLong), 'm-1'],
      ['message id', notification, attrs('b-1'), 'm'.repeat(257)],
      [
        'cost amount',
        { ...notification, costAmount: 1e20 },
        attrs('b-1'),
        'm-3',
      ],
      [
        'budget amount',
        { ...notification, budgetAmount: -1e20 },
        attrs('b-1'),
        'm-4',
      ],
      [
        'threshold',
        { ...notification, alertThresholdExceeded: 1e12 },
        attrs('b-1'),
        'm-5',
      ],
      [
        'forecast threshold',
        { ...notification, forecastThresholdExceeded: -1e12 },
        attrs('b-1'),
        'm-6',
      ],
    ];
    for (const [, data, a, id] of cases) {
      const res = await request(app)
        .post('/v1/pubsub/budget')
        .set('authorization', 'Bearer t')
        .send(push(data, a, id));
      expect(res.status).toBe(400);
    }
    expect(store).not.toHaveBeenCalled();
    expect(events.size).toBe(0);
  });

  it('a redelivery of a stored message gives the window back: the count it carried is reported by the next row', async () => {
    const { app, events, advance } = setup();
    for (let i = 1; i <= 3; i++) await send(app, 'b-unknown', `m-${i}`);
    expect(events.size).toBe(1);
    advance(READ_BACK_WINDOW_MS);
    // m-1 is delivered again: the store says duplicate, nothing new is stored
    expect((await send(app, 'b-unknown', 'm-1')).status).toBe(204);
    expect(events.size).toBe(1);
    await send(app, 'b-unknown', 'm-4');
    expect(events.get('m-4')).toMatchObject({ suppressedBefore: 2 });
  });
});
