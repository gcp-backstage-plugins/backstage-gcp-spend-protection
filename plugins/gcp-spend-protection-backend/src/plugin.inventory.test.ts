/**
 * How often the started plugin reads gcp-core's inventory: every read copies the whole inventory, so one request or one
 * run of the job reads it once, whatever the number of projects.
 */
import {
  coreServices,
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
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const OWNER = 'owner@example.com';
const IDS = Array.from(
  { length: 40 },
  (_, i) => `demo-project-${String(i + 1).padStart(3, '0')}`,
);

describeWithPostgres('reads of the inventory', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let server: any;
  let reads = 0;
  const tasks = new Map<string, () => Promise<void>>();

  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const bigQuery = createSimulatedBigQueryReader([
      {
        match: /month_to_date_net_cost/,
        rows: () =>
          IDS.map(project_id => ({
            project_id,
            month_to_date_net_cost: 900,
            currency: 'EUR',
          })),
      },
      {
        match: /MAX\(export_time\)/,
        rows: () => [{ export_time: new Date().toISOString() }],
      },
    ]);
    ({ server } = await startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        createServiceFactory({
          service: gcpCoreServiceRef,
          deps: {
            config: coreServices.rootConfig,
            logger: coreServices.logger,
          },
          factory({ config, logger }) {
            const core = createGcpCoreService({ config, logger });
            return Object.create(core, {
              projects: {
                value: createSimulatedProjectAccessResolver({
                  everyoneReads: false,
                  projects: IDS.map(projectId => ({
                    projectId,
                    displayName: projectId,
                    environment: 'dev',
                    labels: {},
                    grants: [{ principal: OWNER, level: 'configure' as const }],
                  })),
                }),
              },
              inventory: {
                value: {
                  id: 'counting',
                  listProjects: async () => {
                    reads++;
                    return IDS.map(projectId => ({
                      projectId,
                      displayName: projectId,
                      environment: 'dev',
                      labels: {},
                    }));
                  },
                },
              },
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
                dev: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: 'soft_or_hard',
                },
              },
              enforcement: { defaultProvider: 'dry-run' },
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
            requests.map(() => ({ result: AuthorizeResult.ALLOW })),
        }).factory,
      ],
    }));
    await knex('spend_project_policies').insert(
      IDS.map(project_id => ({
        project_id,
        environment: 'dev',
        monthly_threshold: 500,
        currency: 'EUR',
        cap_mode: 'HARD',
        hard_cap_margin_pct: 20,
        updated_by: OWNER,
        updated_at: new Date(),
      })),
    );
  });
  afterAll(async () => drop?.());

  const counted = async (work: () => Promise<unknown>) => {
    reads = 0;
    await work();
    return reads;
  };

  it('reads it once to list many projects', async () => {
    let listed: any;
    expect(
      await counted(async () => {
        listed = await request(server).get(`${BASE}/projects`).set(AUTH);
      }),
    ).toBe(1);
    expect(listed.body.projects).toHaveLength(IDS.length);
    expect(listed.body.projects[0].hardCap).toEqual({
      enforced: false,
      reason: 'dry_run_provider',
    });
  });

  it('reads it once for one project', async () => {
    expect(
      await counted(async () => {
        await request(server).get(`${BASE}/projects/${IDS[0]}`).set(AUTH);
      }),
    ).toBe(1);
  });

  it('reads it once per run of the job, and again at the next run', async () => {
    expect(await counted(() => tasks.get('enforce-caps')!())).toBe(1);
    expect(await knex('spend_caps')).not.toHaveLength(0);
    await knex('spend_caps').del();
    expect(await counted(() => tasks.get('enforce-caps')!())).toBe(1);
  });
});
