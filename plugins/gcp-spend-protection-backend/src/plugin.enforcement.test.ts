/**
 * Hard caps through the started backend: a module adds a provider at the extension point, the scheduled job caps on
 * the spend it reads, the API says so, and `lift-cap` gives the provider its state back.
 */
import {
  coreServices,
  createBackendModule,
  createServiceFactory,
} from '@backstage/backend-plugin-api';
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import {
  createGcpCoreService,
  createSimulatedBigQueryReader,
  createSimulatedProjectAccessResolver,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { gcpSpendEnforcementExtensionPoint } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const OWNER = 'owner@example.com';
const PROJECT = 'demo-project-001';

describeWithPostgres('hard caps of the started plugin', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());

  async function start(
    opts: { provider?: string; permissions?: string[] } = {},
  ) {
    const tasks = new Map<string, () => Promise<void>>();
    const lifted: unknown[] = [];
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const bigQuery = createSimulatedBigQueryReader([
      {
        match: /month_to_date_net_cost/,
        rows: () => [
          {
            project_id: PROJECT,
            month_to_date_net_cost: 900,
            currency: 'EUR',
          },
        ],
      },
      {
        match: /MAX\(export_time\)/,
        rows: () => [{ export_time: new Date().toISOString() }],
      },
    ]);
    const module = createBackendModule({
      pluginId: 'gcp-spend-protection',
      moduleId: 'test-provider',
      register(env) {
        env.registerInit({
          deps: { enforcement: gcpSpendEnforcementExtensionPoint },
          async init({ enforcement }) {
            enforcement.addProvider({
              id: 'custom-test',
              reversible: true,
              enforceCap: async () => ({
                status: 'enforced',
                actions: [],
                preState: ['vm-1'],
              }),
              liftCap: async (_projectId, actor, context) => {
                lifted.push({ actor, preState: context.preState });
                return { status: 'lifted', actions: [] };
              },
            });
          },
        });
      },
    });
    const { server } = await startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        module,
        // gcp-core's own service, with a billing export that holds spend and clients declared real.
        createServiceFactory({
          service: gcpCoreServiceRef,
          deps: {
            config: coreServices.rootConfig,
            logger: coreServices.logger,
          },
          factory({ config, logger }) {
            const core = createGcpCoreService({ config, logger });
            const projects = createSimulatedProjectAccessResolver({
              everyoneReads: false,
              projects: [
                {
                  projectId: PROJECT,
                  displayName: 'Project',
                  environment: 'dev',
                  labels: {},
                  grants: [{ principal: OWNER, level: 'configure' as const }],
                },
              ],
            });
            return Object.create(core, {
              projects: { value: projects },
              clients: { value: { ...core.clients, bigQuery } },
              settings: {
                value: {
                  ...core.settings,
                  clientsMode: 'google',
                  shadowMode: false,
                  gitopsProvider: 'gitlab',
                },
              },
            });
          },
        }),
        scheduler.factory,
        mockServices.database.factory({ knex }),
        mockServices.rootConfig.factory({
          data: {
            gcpSpendProtection: {
              mode: 'active',
              mutationMode: 'gitops',
              currency: 'EUR',
              billingExport: {
                enabled: true,
                bigqueryTable: 'demo-billing-project.billing.export_v1',
              },
              environments: {
                prod: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: 'soft_or_hard',
                },
                dev: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: 'soft_or_hard',
                },
                staging: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: 'soft_or_hard',
                },
              },
              enforcement: {
                defaultProvider: opts.provider ?? 'custom-test',
              },
            },
          },
        }),
        catalogServiceMock.factory({
          entities: [
            {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'mock', namespace: 'default' },
              spec: { profile: { email: OWNER }, memberOf: [] },
            },
          ],
        }),
        mockServices.permissions.mock({
          authorize: async requests =>
            requests.map(r => ({
              result: (
                opts.permissions ?? [
                  'gcp.spend.project.read',
                  'gcp.spend.project.configure',
                ]
              ).includes(r.permission.name)
                ? AuthorizeResult.ALLOW
                : AuthorizeResult.DENY,
            })),
        }).factory,
      ],
    });
    return { server, tasks, lifted };
  }

  it('caps, says so, and lifts with the state the provider returned', async () => {
    const { server, tasks, lifted } = await start();
    const saved = await request(server)
      .put(`${BASE}/projects/${PROJECT}/policy`)
      .set(AUTH)
      .send({
        monthlyThreshold: 500,
        capMode: 'HARD',
        hardCapMarginPct: 20,
        hardCapConfirmed: true,
      });
    expect(saved.status).toBe(200);

    const view = async () =>
      (await request(server).get(`${BASE}/projects/${PROJECT}`).set(AUTH)).body
        .project;
    // Nothing read the export yet: not said to be enforced.
    expect(await view()).toMatchObject({
      hardCap: { enforced: false, reason: 'not_checked' },
      cap: null,
    });
    await tasks.get('enforce-caps')!();
    expect(await view()).toMatchObject({
      hardCap: { enforced: true },
      policy: { isCapped: true },
      cap: { status: 'enforced', capAmount: 600 },
    });
    expect(
      (await request(server).get(`${BASE}/settings`).set(AUTH)).body
        .hardCapEnforcement,
    ).toEqual({ enforced: true });

    const lift = () =>
      request(server).post(`${BASE}/projects/${PROJECT}/lift-cap`).set(AUTH);
    expect((await lift().send({ release: true })).status).toBe(403);
    const done = await lift().send({});
    expect([done.status, done.body]).toEqual([
      200,
      { projectId: PROJECT, cap: { status: 'lifted' } },
    ]);
    expect(lifted).toEqual([{ actor: OWNER, preState: ['vm-1'] }]);
    expect((await lift().send({})).body.error.code).toBe('NOT_CAPPED');
    expect(await view()).toMatchObject({
      hardCap: { enforced: false, reason: 'lifted' },
      policy: { isCapped: false },
    });
    const audit = await knex('spend_audit_log').where(
      'action',
      'like',
      'cap.%',
    );
    expect(audit.map(r => r.action).sort()).toEqual([
      'cap.enforce',
      'cap.lift',
    ]);
  });

  it('refuses a lift without the configure permission', async () => {
    const { server } = await start({
      permissions: ['gcp.spend.project.read'],
    });
    const res = await request(server)
      .post(`${BASE}/projects/${PROJECT}/lift-cap`)
      .set(AUTH)
      .send({});
    expect(res.status).toBe(403);
  });

  it('says a hard cap is not enforced when its provider is not built yet', async () => {
    const { server } = await start({ provider: 'gcp-native-spend-cap' });
    expect(
      (await request(server).get(`${BASE}/settings`).set(AUTH)).body
        .hardCapEnforcement,
    ).toEqual({ enforced: false, reason: 'provider_unavailable' });
  });

  it('does not start on a custom provider no module adds', async () => {
    await expect(start({ provider: 'custom-tset' })).rejects.toThrow(
      /which no module adds/,
    );
  });
});
