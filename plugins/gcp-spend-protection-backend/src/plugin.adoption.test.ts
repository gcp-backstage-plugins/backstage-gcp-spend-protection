/** Existing budgets through the really started plugin (issue #117): the listing of shadow mode, then the live write. */
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';
import type { createSimulatedBudgetsClient } from './budgets/budgetsClient';

/** The budgets the plugin's simulated Billing holds, across restarts of the backend. */
const mockBudgets: {
  client?: ReturnType<typeof createSimulatedBudgetsClient>;
} = {};
jest.mock('./budgets/budgetsClient', () => {
  const actual = jest.requireActual('./budgets/budgetsClient');
  return {
    ...actual,
    createSimulatedBudgetsClient: () =>
      (mockBudgets.client ??= actual.createSimulatedBudgetsClient()),
  };
});

// The live write goes to the simulated Billing: the guard that forbids that in production is stood down here.
jest.mock('./budgets/writerGuard', () => ({
  assertBudgetWritersAreReal: () => {},
}));

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = ['authorization', 'Bearer mock-user-token'] as const;
const ACCOUNT = '000000-000000-000000';

describeWithPostgres('existing budgets of the plugin on PostgreSQL 16', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());

  async function start(config: Record<string, unknown>) {
    const scheduler = mockServices.scheduler.mock();
    const backend = await startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        mockServices.database.factory({ knex }),
        scheduler.factory,
        mockServices.rootConfig.factory({
          data: {
            gcpCore: { shadowMode: false },
            gcpSpendProtection: {
              currency: 'EUR',
              billingAccountId: ACCOUNT,
              environments: Object.fromEntries(
                ['dev', 'staging', 'prod', 'sandbox'].map(name => [
                  name,
                  { maxSelfServiceThreshold: 500 },
                ]),
              ),
              ...config,
            },
          },
        }),
        catalogServiceMock.factory({
          entities: [
            {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'mock', namespace: 'default' },
              spec: { profile: { email: 'dev@example.com' }, memberOf: [] },
            },
          ],
        }),
        mockServices.permissions.mock({
          authorize: async requests =>
            requests.map(() => ({ result: AuthorizeResult.ALLOW })),
        }).factory,
      ],
    });
    const tasks = scheduler.scheduleTask.mock.calls.map(c => c[0]);
    const sync = tasks.find(t => t.id === 'budget-sync')!;
    return {
      server: backend.server,
      stop: () => backend.stop(),
      sync: () => (sync.fn as () => Promise<void>)(),
    };
  }

  const projects = async (server: any) =>
    (
      await request(server)
        .get(`${BASE}/projects`)
        .set(...AUTH)
    ).body.projects;

  it('lists in shadow mode what would change on a configured budget, then writes only that', async () => {
    const first = await start({ mode: 'shadow' });
    const projectId = (await projects(first.server))[0].projectId;
    await first.stop();

    const name = `billingAccounts/${ACCOUNT}/budgets/hand`;
    const config = { budgets: { adopt: [{ projectId, budget: name }] } };
    const shadow = await start({ mode: 'shadow', ...config });
    mockBudgets.client!.budgets.set(name, {
      name,
      etag: 'e',
      displayName: 'Team budget',
      budgetFilter: { projects: [`projects/${projectId}`] },
      amount: {
        specifiedAmount: { currencyCode: 'EUR', units: '42', nanos: 0 },
      },
      thresholdRules: [],
    });
    await request(shadow.server)
      .put(`${BASE}/projects/${projectId}/policy`)
      .set(...AUTH)
      .send({ monthlyThreshold: 100, capMode: 'SOFT' })
      .expect(200);
    await shadow.sync();
    const listed = (await projects(shadow.server)).find(
      (p: any) => p.projectId === projectId,
    ).budgetSync;
    expect(listed.status).toBe('SHADOW');
    expect(listed.lastError).toContain('42 EUR → 100 EUR');
    expect(mockBudgets.client!.budgets.get(name)!.etag).toBe('e');
    await shadow.stop();

    const live = await start({ mode: 'active', ...config });
    await live.sync();
    expect(mockBudgets.client!.budgets.size).toBe(1);
    expect(mockBudgets.client!.budgets.get(name)).toMatchObject({
      displayName: 'Team budget',
      amount: { specifiedAmount: { units: '100' } },
      thresholdRules: [],
    });
    await live.stop();
  });

  it('a mistyped budgets key: the backend starts, writes no budget, and says so in health, settings and the status', async () => {
    mockBudgets.client?.budgets.clear();
    const backend = await start({ mode: 'active', budgets: { adpot: [] } });
    const projectId = (await projects(backend.server))[0].projectId;
    await request(backend.server)
      .put(`${BASE}/projects/${projectId}/policy`)
      .set(...AUTH)
      .send({ monthlyThreshold: 120, capMode: 'SOFT' })
      .expect(200);
    await backend.sync();
    expect(mockBudgets.client!.budgets.size).toBe(0);
    const health = await request(backend.server).get(`${BASE}/health`);
    expect(health.body).toMatchObject({
      status: 'degraded',
      errors: [expect.stringContaining('adpot')],
    });
    const settings = await request(backend.server)
      .get(`${BASE}/settings`)
      .set(...AUTH);
    expect(settings.body.budgetProblems[0]).toContain('adpot');
    const summary = (await projects(backend.server)).find(
      (p: any) => p.projectId === projectId,
    ).budgetSync;
    expect(summary.lastError).toContain('CONFIG_INVALID');
    await backend.stop();

    // Corrected: the failed sync runs at the next job, not after its back-off.
    const fixed = await start({ mode: 'active' });
    await fixed.sync();
    expect(mockBudgets.client!.budgets.size).toBe(1);
    await fixed.stop();
  });

  it('tells FinOps of an entry that matches nothing, and applies a new one at the next run', async () => {
    const budget = `billingAccounts/${ACCOUNT}/budgets/late`;
    const before = await start({ mode: 'active' });
    const projectId = (await projects(before.server))[1].projectId;
    mockBudgets.client!.budgets.clear();
    await request(before.server)
      .put(`${BASE}/projects/${projectId}/policy`)
      .set(...AUTH)
      .send({ monthlyThreshold: 100, capMode: 'SOFT' })
      .expect(200);
    await before.sync();
    const [own] = [...mockBudgets.client!.budgets.keys()];
    mockBudgets.client!.budgets.delete(own);
    mockBudgets.client!.budgets.set(budget, {
      name: budget,
      etag: 'e',
      displayName: 'Team budget',
      budgetFilter: { projects: [`projects/${projectId}`] },
      amount: {
        specifiedAmount: { currencyCode: 'EUR', units: '42', nanos: 0 },
      },
      thresholdRules: [],
    });
    await before.stop();

    // The project is SYNCED: the entry added now is applied by the next run all the same.
    const after = await start({
      mode: 'active',
      budgets: {
        adopt: [
          { projectId, budget },
          { projectId: 'demo-project-404', budget: `${budget}2` },
        ],
      },
    });
    const settings = await request(after.server)
      .get(`${BASE}/settings`)
      .set(...AUTH);
    expect(settings.body.budgetUnmatched).toEqual(['demo-project-404']);
    await after.sync();
    expect(mockBudgets.client!.budgets.get(budget)!.amount).toMatchObject({
      specifiedAmount: { units: '100' },
    });
    await after.stop();
  });

  it('lists for FinOps the recorded budgets that need an adopt entry, with the lines to paste', async () => {
    mockBudgets.client!.budgets.clear();
    await knex('spend_budget_creations').del();
    const first = await start({ mode: 'shadow' });
    const all = await projects(first.server);
    const [ok, cap] = [all[0].projectId, all[1].projectId];
    for (const [id, over] of [
      [ok, {}],
      [cap, { spendCap: {} }],
    ] as const) {
      await request(first.server)
        .put(`${BASE}/projects/${id}/policy`)
        .set(...AUTH)
        .send({ monthlyThreshold: 100, capMode: 'SOFT' })
        .expect(200);
      const name = `billingAccounts/${ACCOUNT}/budgets/old-${id}`;
      mockBudgets.client!.budgets.set(name, {
        name,
        displayName: 'Old',
        budgetFilter: { projects: [`projects/${id}`] },
        amount: {
          specifiedAmount: { currencyCode: 'EUR', units: '1', nanos: 0 },
        },
        thresholdRules: [],
        ...over,
      });
      await knex('spend_project_policies')
        .where({ project_id: id })
        .update({ budget_resource_name: name, budget_id: `old-${id}` });
    }
    await first.stop();

    const after = await start({ mode: 'active' });
    const settings = await request(after.server)
      .get(`${BASE}/settings`)
      .set(...AUTH);
    expect(settings.body.budgetsToAdopt).toEqual([
      {
        projectId: ok,
        budget: `billingAccounts/${ACCOUNT}/budgets/old-${ok}`,
      },
    ]);
    await after.stop();
  });

  it('in gitops mode a leftover adopt entry does not propose a closed change request again', async () => {
    const first = await start({ mode: 'shadow' });
    const projectId = (await projects(first.server))[0].projectId;
    await request(first.server)
      .put(`${BASE}/projects/${projectId}/policy`)
      .set(...AUTH)
      .send({ monthlyThreshold: 130, capMode: 'SOFT' })
      .expect(200);
    await first.stop();
    await knex('spend_budget_sync')
      .where({ project_id: projectId })
      .update({ status: 'REFUSED' });
    const after = await start({
      mode: 'shadow',
      mutationMode: 'gitops',
      gitops: { repository: 'platform/budgets' },
      budgets: {
        adopt: [{ projectId, budget: `billingAccounts/${ACCOUNT}/budgets/x` }],
      },
    });
    expect(
      (await knex('spend_budget_sync').where({ project_id: projectId }))[0]
        .status,
    ).toBe('REFUSED');
    await after.stop();
  });
});
