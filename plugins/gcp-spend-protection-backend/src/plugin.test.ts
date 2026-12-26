import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createSpendStore } from './store/SpendStore';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

// The real verifier checks a Google-signed token; this test token stands for one so the wiring can be exercised.
const VALID_PUSH = 'Bearer test-valid-push-token';
jest.mock('./pubsub/oidcVerifier', () => {
  const actual = jest.requireActual('./pubsub/oidcVerifier');
  return {
    ...actual,
    createOidcVerifier: (options: unknown) => {
      const real = actual.createOidcVerifier(options);
      return async (header?: string) =>
        header === VALID_PUSH ? { ok: true } : real(header);
    },
  };
});

const user = (email?: string) => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'User',
  metadata: { name: 'mock', namespace: 'default' },
  spec: { profile: email ? { email } : {}, memberOf: [] },
});

describeWithPostgres('gcpSpendProtectionPlugin on PostgreSQL 16', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());

  const start = (
    opts: {
      email?: string;
      config?: object;
      logger?: ReturnType<typeof mockServices.logger.mock>;
    } = {},
  ) =>
    startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        ...(opts.logger ? [opts.logger.factory] : []),
        mockServices.database.factory({ knex }),
        mockServices.rootConfig.factory({ data: opts.config ?? {} }),
        catalogServiceMock.factory({ entities: [user(opts.email)] }),
      ],
    });

  it('answers GET /v1/health without credentials and runs its migrations', async () => {
    const { server } = await start();
    const res = await request(server).get(
      '/api/gcp-spend-protection/v1/health',
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(await knex.schema.hasTable('spend_alerts')).toBe(true);
  });

  it('lists the projects the simulated gcp-core resolver grants to the signed-in user', async () => {
    const { server } = await start({ email: 'dev@example.com' });
    const res = await request(server)
      .get('/api/gcp-spend-protection/v1/projects')
      .set('authorization', 'Bearer mock-user-token');
    expect(res.status).toBe(200);
    expect(res.body.projects.length).toBeGreaterThan(0);
  });

  it('refuses an anonymous caller and a user without a catalog e-mail with 401', async () => {
    const { server } = await start();
    expect(
      (await request(server).get('/api/gcp-spend-protection/v1/projects'))
        .status,
    ).toBe(401);
    const res = await request(server)
      .get('/api/gcp-spend-protection/v1/projects')
      .set('authorization', 'Bearer mock-user-token');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('refuses a catalog e-mail outside the suite format and logs the address once, from the identity resolver', async () => {
    const logger = mockServices.logger.mock();
    const { server } = await start({ email: 'x-@example.com', logger });
    for (let i = 0; i < 2; i++) {
      const res = await request(server)
        .get('/api/gcp-spend-protection/v1/projects')
        .set('authorization', 'Bearer mock-user-token');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
    const refused = logger.warn.mock.calls.filter(([message]) =>
      String(message).includes(
        "an e-mail outside the suite's e-mail format was ignored",
      ),
    );
    expect(refused).toHaveLength(1);
    expect(refused[0][1]).toMatchObject({ source: 'identity' });
  });

  it('does not expose the Pub/Sub endpoint unless it is enabled', async () => {
    const { server } = await start();
    const res = await request(server)
      .post('/api/gcp-spend-protection/v1/pubsub/budget')
      .send({});
    expect(res.status).toBe(404);
  });

  it('opens the Pub/Sub endpoint when enabled, and refuses a request without a Google OIDC token', async () => {
    const { server } = await start({
      config: {
        gcpSpendProtection: {
          pubsub: {
            enabled: true,
            expectedAudience:
              'https://backstage.example.com/api/gcp-spend-protection/v1/pubsub/budget',
            expectedServiceAccount: 'push-sa@example.com',
          },
        },
      },
    });
    const res = await request(server)
      .post('/api/gcp-spend-protection/v1/pubsub/budget')
      .send({});
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  describe('budget push wiring: mutation mode and account check from the configuration and gcp-core', () => {
    // demo-search-dev is a project of gcp-core's simulated inventory, on its simulated billing account.
    const PROJECT = 'demo-search-dev';
    const SIM_ACCOUNT = '000000-000000-000000';
    const pubsub = {
      enabled: true,
      expectedAudience:
        'https://backstage.example.com/api/gcp-spend-protection/v1/pubsub/budget',
      expectedServiceAccount: 'push-sa@example.com',
    };
    const notify = (server: any, account: string, messageId: string) =>
      request(server)
        .post('/api/gcp-spend-protection/v1/pubsub/budget')
        .set('authorization', VALID_PUSH)
        .send({
          message: {
            data: Buffer.from(
              JSON.stringify({
                budgetDisplayName: `gcp-spend-protection ${PROJECT}`,
                costAmount: 910,
                costIntervalStart: '2026-11-01T00:00:00Z',
                budgetAmount: 1000,
                budgetAmountType: 'SPECIFIED_AMOUNT',
                alertThresholdExceeded: 0.9,
                currencyCode: 'EUR',
              }),
            ).toString('base64'),
            attributes: {
              budgetId: 'iac-budget-1',
              billingAccountId: account,
              schemaVersion: '1.0',
            },
            messageId,
          },
        });
    const recorded = async () =>
      (await createSpendStore(knex).getPolicy(PROJECT))?.budgetResourceName;

    beforeEach(async () => {
      await knex('spend_project_policies').where({ project_id: PROJECT }).del();
      await createSpendStore(knex).upsertPolicy({
        projectId: PROJECT,
        environment: 'dev',
        monthlyThreshold: 1000,
        currency: 'EUR',
        capMode: 'SOFT',
        hardCapMarginPct: null,
        enforcementProvider: null,
        pacingEnabled: true,
        pacingConfig: null,
        budgetResourceName: null,
        updatedBy: 'owner@example.com',
        updatedAt: new Date('2026-11-01T00:00:00Z'),
      });
    });

    afterAll(async () => {
      await knex('spend_project_policies').where({ project_id: PROJECT }).del();
    });

    it('gitops (the default pubsub.verifyBudget): reads the budget back first, so a budget the Budgets API does not hold is never tied', async () => {
      // gcp-core's simulated clients: the plugin's simulated Budgets API holds no budget of the adopter's IaC.
      const { server } = await start({
        config: {
          gcpSpendProtection: { mutationMode: 'gitops', pubsub },
        },
      });
      expect((await notify(server, SIM_ACCOUNT, 'wire-0')).status).toBe(204);
      expect(await recorded()).toBeNull();
    });

    it('gitops, pubsub.verifyBudget false: ties the budget, checked against the billing account gcp-core reports for the project', async () => {
      const { server } = await start({
        config: {
          gcpSpendProtection: {
            mutationMode: 'gitops',
            pubsub: { ...pubsub, verifyBudget: false },
          },
        },
      });
      expect(
        (await notify(server, '999999-999999-999999', 'wire-1')).status,
      ).toBe(204);
      expect(await recorded()).toBeNull();
      expect((await notify(server, SIM_ACCOUNT, 'wire-2')).status).toBe(204);
      expect(await recorded()).toBe(
        `billingAccounts/${SIM_ACCOUNT}/budgets/iac-budget-1`,
      );
    });

    it('gitops, pubsub.verifyBudget false: the configured billing account wins over gcp-core', async () => {
      const { server } = await start({
        config: {
          gcpSpendProtection: {
            mutationMode: 'gitops',
            billingAccountId: '111111-111111-111111',
            pubsub: { ...pubsub, verifyBudget: false },
          },
        },
      });
      await notify(server, SIM_ACCOUNT, 'wire-3');
      expect(await recorded()).toBeNull();
      await notify(server, '111111-111111-111111', 'wire-4');
      expect(await recorded()).toBe(
        'billingAccounts/111111-111111-111111/budgets/iac-budget-1',
      );
    });

    it('api (the default): a notification never ties a budget', async () => {
      const { server } = await start({
        config: { gcpSpendProtection: { pubsub } },
      });
      expect((await notify(server, SIM_ACCOUNT, 'wire-5')).status).toBe(204);
      expect(await recorded()).toBeNull();
    });
  });

  it('mounts PUT /v1/projects/:projectId/policy, which refuses any change while no environment is configured', async () => {
    const { server } = await start({ email: 'dev@example.com' });
    const list = await request(server)
      .get('/api/gcp-spend-protection/v1/projects')
      .set('authorization', 'Bearer mock-user-token');
    const readOnly = list.body.projects.find(
      (p: { accessLevel: string }) => p.accessLevel === 'read',
    );
    const res = await request(server)
      .put(`/api/gcp-spend-protection/v1/projects/${readOnly.projectId}/policy`)
      .set('authorization', 'Bearer mock-user-token')
      .send({ monthlyThreshold: 800, capMode: 'SOFT' });
    // The mock permission policy allows everything (admin); the guardrails still refuse an unknown environment.
    expect(res.status).toBe(422);
    expect(res.body.error.details.reason).toBe('unknown_environment');
    expect(await knex('spend_project_policies').count('* as n')).toEqual([
      { n: '0' },
    ]);
  });

  const startObserved = (config: object) => {
    const logger = mockServices.logger.mock();
    const rootLogger = mockServices.rootLogger.mock({
      child: jest.fn(() => logger) as any,
    });
    const scheduler = mockServices.scheduler.mock();
    return startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        mockServices.database.factory({ knex }),
        mockServices.rootConfig.factory({ data: config }),
        catalogServiceMock.factory({ entities: [user()] }),
        rootLogger.factory,
        scheduler.factory,
      ],
    }).then(backend => ({ backend, logger, scheduler }));
  };

  it('starts with an out-of-range key, logs it by path without its value and keeps the default', async () => {
    const { logger, backend } = await startObserved({
      gcpSpendProtection: { pacing: { multiplier: '-12345' } },
    });
    await backend.stop();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('gcpSpendProtection.pacing.multiplier'),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('-12345');
  });

  it('refuses to start when a switch is malformed (a typo never falls back to a default)', async () => {
    await expect(
      startObserved({ gcpSpendProtection: { pubsub: { enabled: 'yes' } } }),
    ).rejects.toThrow(
      'gcpSpendProtection.pubsub.enabled must be true or false',
    );
  });

  it('schedules alert resolution without the billing export, and the scan only with it', async () => {
    const ids = (s: { scheduleTask: jest.Mock }) =>
      s.scheduleTask.mock.calls.map(([task]) => task.id).sort();
    const off = await startObserved({ gcpSpendProtection: {} });
    await off.backend.stop();
    expect(ids(off.scheduler as any)).toEqual([
      'alert-resolve',
      'budget-sync',
      'enforce-caps',
      'follow-lifts',
      'spend-notify',
    ]);
    const on = await startObserved({
      gcpSpendProtection: {
        billingExport: {
          enabled: true,
          bigqueryTable: 'billing-project.billing_ds.export_v1',
        },
      },
    });
    await on.backend.stop();
    expect(ids(on.scheduler as any)).toEqual([
      'alert-resolve',
      'budget-sync',
      'enforce-caps',
      'follow-lifts',
      'spend-notify',
      'spend-scan',
    ]);
  });

  it.each([
    ['api', { clients: { mode: 'simulated' } }, 'gcpCore.clients.mode'],
    [
      'gitops',
      { gitops: { provider: 'simulated' } },
      'gcpCore.gitops.provider',
    ],
  ])(
    'refuses to start writing budgets (%s mode, no shadow) to a simulated provider',
    async (mutationMode, core, key) => {
      await expect(
        startObserved({
          gcpCore: { shadowMode: false, ...core },
          gcpSpendProtection: {
            mode: 'active',
            mutationMode,
            gitops: { repository: 'platform/budgets' },
          },
        }),
      ).rejects.toThrow(key);
    },
  );

  it('starts in shadow mode on simulated providers (the default demo set-up)', async () => {
    const { backend } = await startObserved({
      gcpSpendProtection: { mode: 'shadow' },
    });
    await backend.stop();
  });
});
