/**
 * `reversible-workload-stop` through the started backend (#24), against simulated Compute Engine and Cloud Run calls at
 * the HTTP boundary: a crossing stops what can be put back, and the lift puts back exactly that.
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
import { createSimulatedWorkloadApi } from './enforcement/workloadSimulator';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const OWNER = 'owner@example.com';
const PROJECT = 'demo-project-001';

describeWithPostgres('reversible workload stop of the started plugin', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    for (const table of [
      'spend_workload_stops',
      'spend_workload_caps',
      'spend_caps',
      'spend_project_policies',
      'spend_plugin_state',
    ]) {
      if (await knex.schema.hasTable(table)) await knex(table).del();
    }
  });

  interface Options {
    mode?: string;
    section?: object | null;
    environment?: string;
    labels?: Record<string, string>;
  }

  async function start(
    google = createSimulatedWorkloadApi(),
    options: Options = {},
  ) {
    const tasks = new Map<string, () => Promise<void>>();
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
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
    const { server } = await startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        logger.factory,
        createServiceFactory({
          service: gcpCoreServiceRef,
          deps: {
            config: coreServices.rootConfig,
            logger: coreServices.logger,
          },
          factory({ config, logger: coreLogger }) {
            const core = createGcpCoreService({ config, logger: coreLogger });
            const projects = createSimulatedProjectAccessResolver({
              everyoneReads: false,
              projects: [
                {
                  projectId: PROJECT,
                  displayName: 'Project',
                  environment: 'dev',
                  labels: {},
                  grants: [{ principal: OWNER, level: 'configure' }],
                },
              ],
            });
            return Object.create(core, {
              projects: { value: projects },
              inventory: {
                value: {
                  id: 'test',
                  listProjects: async () => [
                    {
                      projectId: PROJECT,
                      displayName: 'Project',
                      environment: options.environment ?? 'dev',
                      labels: options.labels ?? {},
                    },
                  ],
                },
              },
              clients: { value: { ...core.clients, bigQuery } },
              http: { value: google.http },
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
              mode: options.mode ?? 'active',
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
              enforcement: {
                defaultProvider: 'reversible-workload-stop',
                ...(options.section === null
                  ? {}
                  : {
                      reversibleWorkloadStop: options.section ?? {
                        environments: ['dev'],
                        computeEngine: true,
                        cloudRunRegions: ['europe-west1'],
                      },
                    }),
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
              result: [
                'gcp.spend.project.read',
                'gcp.spend.project.configure',
              ].includes(r.permission.name)
                ? AuthorizeResult.ALLOW
                : AuthorizeResult.DENY,
            })),
        }).factory,
      ],
    });
    const run = () => tasks.get('enforce-caps')!();
    /** The next run, past the retry delays. */
    const runAgain = async () => {
      await knex('spend_caps').update({ next_attempt_at: null });
      await run();
    };
    const save = async (capMode = 'HARD') => {
      const res = await request(server)
        .put(`${BASE}/projects/${PROJECT}/policy`)
        .set(AUTH)
        .send({
          monthlyThreshold: 500,
          capMode,
          ...(capMode === 'HARD'
            ? { hardCapMarginPct: 20, hardCapConfirmed: true }
            : {}),
        });
      expect(res.status).toBe(200);
    };
    const view = async () =>
      (await request(server).get(`${BASE}/projects/${PROJECT}`).set(AUTH)).body
        .project;
    const lift = () =>
      request(server)
        .post(`${BASE}/projects/${PROJECT}/lift-cap`)
        .set(AUTH)
        .send({});
    return { run, runAgain, save, view, lift, google };
  }

  const vmStates = (google: ReturnType<typeof createSimulatedWorkloadApi>) =>
    Object.fromEntries([...google.vms.values()].map(v => [v.name, v.status]));
  const scalings = (google: ReturnType<typeof createSimulatedWorkloadApi>) =>
    Object.fromEntries(
      [...google.services.values()].map(s => [
        s.name.split('/').pop(),
        s.scaling,
      ]),
    );
  const ZERO = { scalingMode: 'MANUAL', manualInstanceCount: 0 };

  function workloads() {
    const google = createSimulatedWorkloadApi();
    google.addVm(PROJECT, 'web');
    google.addVm(PROJECT, 'batch');
    google.addVm(PROJECT, 'off', { status: 'TERMINATED' });
    google.addService(PROJECT, 'api', {
      scaling: { minInstanceCount: 2, maxInstanceCount: 9 },
    });
    google.addService(PROJECT, 'site');
    google.addService(PROJECT, 'idle', { scaling: { ...ZERO } });
    return google;
  }

  it('stops what runs, says capped, and restores exactly that', async () => {
    const { run, save, view, lift, google } = await start(workloads());
    await save();
    await run();
    expect(vmStates(google)).toEqual({
      web: 'TERMINATED',
      batch: 'TERMINATED',
      off: 'TERMINATED',
    });
    expect(scalings(google)).toEqual({
      api: { minInstanceCount: 2, maxInstanceCount: 9, ...ZERO },
      site: ZERO,
      idle: ZERO,
    });
    expect(await view()).toMatchObject({
      hardCap: { enforced: true },
      cap: { status: 'enforced' },
    });
    expect((await lift()).status).toBe(200);
    // The VM and the service already stopped before the cap stay stopped.
    expect(vmStates(google)).toEqual({
      web: 'RUNNING',
      batch: 'RUNNING',
      off: 'TERMINATED',
    });
    expect(scalings(google)).toEqual({
      api: { minInstanceCount: 2, maxInstanceCount: 9 },
      site: { scalingMode: 'AUTOMATIC' },
      idle: ZERO,
    });
    const writes = google.calls.length;
    expect((await lift()).status).toBe(200);
    expect(google.calls).toHaveLength(writes);
  });

  it.each([
    [
      'a managed instance group',
      {
        metadata: {
          items: [
            {
              key: 'created-by',
              value: 'projects/p/zones/z/instanceGroupManagers/pool',
            },
          ],
        },
      },
    ],
    ['Local SSD', { disks: [{ type: 'SCRATCH' }] }],
    [
      'a customer-supplied key',
      { disks: [{ type: 'PERSISTENT', diskEncryptionKey: { sha256: 'x' } }] },
    ],
    ['Spot', { scheduling: { provisioningModel: 'SPOT' } }],
    ['preemptible', { scheduling: { preemptible: true } }],
    ['a run limit', { scheduling: { terminationTime: '2027-01-01T00:00:00Z' } }],
    [
      'an ephemeral address',
      {
        networkInterfaces: [{ accessConfigs: [{ natIP: '192.0.2.7' }] }],
      },
    ],
    ['external IPv6', { networkInterfaces: [{ ipv6AccessConfigs: [{}] }] }],
    ['the exclusion label', { labels: { 'spend-cap-exempt': 'yes' } }],
  ])('never touches a VM with %s', async (_n, extra) => {
    const google = createSimulatedWorkloadApi();
    google.addVm(PROJECT, 'keep', extra);
    const { run, save, view, lift } = await start(google);
    await save();
    await run();
    expect(google.calls).toEqual([]);
    // Nothing was stopped: never said enforced or capped.
    expect(await view()).toMatchObject({
      hardCap: { enforced: false, reason: 'cap_failed' },
      policy: { isCapped: false },
    });
    await lift();
    expect(google.calls).toEqual([]);
  });

  it('stops a VM with a reserved address, and says what it left running', async () => {
    const google = createSimulatedWorkloadApi();
    google.addresses.push({ address: '192.0.2.7', addressType: 'EXTERNAL' });
    google.addVm(PROJECT, 'web', {
      networkInterfaces: [{ accessConfigs: [{ natIP: '192.0.2.7' }] }],
    });
    google.addVm(PROJECT, 'pool', { disks: [{ type: 'SCRATCH' }] });
    google.addService(PROJECT, 'exempt', {
      labels: { 'spend-cap-exempt': '' },
    });
    const { run, save, view } = await start(google);
    await save();
    await run();
    expect(vmStates(google)).toEqual({ web: 'TERMINATED', pool: 'RUNNING' });
    expect(scalings(google).exempt).toBeUndefined();
    expect((await view()).cap).toMatchObject({
      status: 'enforced',
      keptRunning: 2,
    });
  });

  it.each([
    ['shadow mode', { mode: 'shadow' }, 'shadow'],
    ['no section', { section: null }, 'provider_unavailable'],
    [
      'no allow-list',
      { section: { computeEngine: true } },
      'provider_unavailable',
    ],
    [
      'a project not listed',
      { section: { environments: ['other'], computeEngine: true } },
      'not_allowed',
    ],
    [
      'a project excluded by label',
      { labels: { 'spend-cap-exempt': '' } },
      'excluded',
    ],
  ])('stops nothing with %s', async (_n, options, reason) => {
    const { run, save, view, google } = await start(workloads(), options);
    await save();
    await run();
    expect(google.calls).toEqual([]);
    expect((await view()).hardCap).toEqual({ enforced: false, reason });
  });

  it('leaves what somebody changed since the cap', async () => {
    const google = workloads();
    const { run, save, lift } = await start(google);
    google.addVm(PROJECT, 'remade');
    await save();
    await run();
    const named = (name: string) =>
      [...google.vms.values()].find(v => v.name === name)!;
    // Started and stopped again by hand, recreated, and a service scaled by hand.
    named('web').lastStartTimestamp = new Date().toISOString();
    named('remade').id = '999';
    const api = [...google.services.values()].find(s => s.name.endsWith('api'))!;
    api.scaling = { scalingMode: 'MANUAL', manualInstanceCount: 3 };
    google.calls.length = 0;
    expect((await lift()).status).toBe(200);
    expect(google.calls.sort()).toEqual([
      expect.stringMatching(/^instances\.start .*\/batch$/),
      expect.stringMatching(/^services\.patch .*\/site$/),
    ]);
    expect(named('web').status).toBe('TERMINATED');
    expect(api.scaling).toEqual({
      scalingMode: 'MANUAL',
      manualInstanceCount: 3,
    });
  });

  it('a partial stop is not said enforced, is retried, and can be lifted', async () => {
    const { run, runAgain, save, view, lift, google } = await start(
      workloads(),
    );
    await save();
    google.fail('instances.stop', { code: 'FORBIDDEN', resource: 'web' });
    await run();
    expect(vmStates(google)).toMatchObject({
      web: 'RUNNING',
      batch: 'TERMINATED',
    });
    expect(await view()).toMatchObject({
      hardCap: { enforced: false, reason: 'cap_unconfirmed' },
      cap: { status: 'unknown' },
    });
    await runAgain();
    expect(vmStates(google).web).toBe('TERMINATED');
    expect((await view()).cap.status).toBe('enforced');
    await lift();
    expect(vmStates(google)).toEqual({
      web: 'RUNNING',
      batch: 'RUNNING',
      off: 'TERMINATED',
    });
  });

  it('an accepted stop with no effect is not said enforced', async () => {
    const { run, save, view, google } = await start(workloads());
    await save();
    google.fail('instances.stop', { noEffect: true, resource: 'web' });
    await run();
    expect((await view()).cap.status).toBe('unknown');
  });

  it('restores after lost answers and a restart', async () => {
    const google = workloads();
    const before = await start(google);
    await before.save();
    google.fail('instances.stop', { after: true, resource: 'web' });
    await before.run();
    const after = await start(google);
    google.fail('services.patch', { after: true });
    expect((await after.lift()).status).toBeGreaterThanOrEqual(400);
    await after.runAgain();
    expect(vmStates(google)).toEqual({
      web: 'RUNNING',
      batch: 'RUNNING',
      off: 'TERMINATED',
    });
    expect(scalings(google)).toMatchObject({
      api: { minInstanceCount: 2, maxInstanceCount: 9 },
      site: { scalingMode: 'AUTOMATIC' },
    });
    expect((await after.view()).policy.isCapped).toBe(false);
  });

  it('does not start a VM stopped by hand after a refused stop', async () => {
    const google = createSimulatedWorkloadApi();
    google.addVm(PROJECT, 'web');
    const { run, save, lift } = await start(google);
    await save();
    google.fail('instances.stop', { code: 'FORBIDDEN' });
    await run();
    const [vm] = google.vms.values();
    vm.status = 'TERMINATED';
    vm.lastStopTimestamp = new Date().toISOString();
    google.calls.length = 0;
    await lift();
    expect(google.calls).toEqual([]);
  });

  it('a start that does not happen keeps the lift unconfirmed, and is asked again', async () => {
    const { run, runAgain, save, view, lift, google } = await start(
      workloads(),
    );
    await save();
    await run();
    google.fail('instances.start', { noEffect: true, resource: 'web' });
    expect((await lift()).status).toBeGreaterThanOrEqual(400);
    expect((await view()).cap.status).toBe('lift_unconfirmed');
    await runAgain();
    expect(vmStates(google).web).toBe('RUNNING');
  });

  it('two replicas stop each resource once', async () => {
    const google = workloads();
    const one = await start(google);
    const two = await start(google);
    await one.save();
    await Promise.all([one.run(), two.run()]);
    expect(google.calls).toHaveLength(4);
  });

  it('stops no more than maxResources, and says the stop is partial', async () => {
    const { run, save, view, google } = await start(workloads(), {
      section: {
        environments: ['dev'],
        computeEngine: true,
        maxResources: 1,
      },
    });
    await save();
    await run();
    expect(google.calls).toHaveLength(1);
    expect((await view()).cap.status).toBe('unknown');
  });

  it('leaves a VM suspended by hand', async () => {
    const google = createSimulatedWorkloadApi();
    google.addVm(PROJECT, 'web');
    const { run, save, lift } = await start(google);
    await save();
    await run();
    const [vm] = google.vms.values();
    vm.status = 'SUSPENDED';
    google.calls.length = 0;
    expect((await lift()).status).toBe(200);
    expect(google.calls).toEqual([]);
    expect((await knex('spend_workload_stops').first()).state).toBe('left');
  });

  it('does not confirm a lift while an unanswered stop may still land', async () => {
    const google = createSimulatedWorkloadApi();
    google.addVm(PROJECT, 'web');
    const { run, save, view, lift } = await start(google);
    await save();
    google.fail('instances.stop');
    await run();
    expect((await lift()).status).toBeGreaterThanOrEqual(400);
    expect((await view()).cap.status).toBe('lift_unconfirmed');
  });

  it('a lift still works after the section is removed', async () => {
    const google = workloads();
    const before = await start(google);
    await before.save();
    await before.run();
    const after = await start(google, { section: null });
    expect((await after.lift()).status).toBe(200);
    expect(vmStates(google).web).toBe('RUNNING');
  });

  it.each([
    ['the policy soft then hard', {}, 'SOFT'],
    ['shadow mode and back', { mode: 'shadow' }, 'HARD'],
    [
      'the allow-list and back',
      { section: { environments: ['other'], computeEngine: true } },
      'HARD',
    ],
    [
      'the exclusion label and back',
      { labels: { 'spend-cap-exempt': '' } },
      'HARD',
    ],
    ['a restart', {}, 'HARD'],
  ])(
    'a lift holds through %s: nothing is stopped again this month',
    async (_n, options, mode) => {
      const google = workloads();
      const first = await start(google);
      await first.save();
      await first.run();
      expect((await first.lift()).status).toBe(200);
      google.calls.length = 0;
      const during = await start(google, options);
      if (mode === 'SOFT') await during.save(mode);
      await during.run();
      const back = await start(google);
      await back.save();
      await back.runAgain();
      expect(google.calls).toEqual([]);
      expect((await back.view()).hardCap).toEqual({
        enforced: false,
        reason: 'lifted',
      });
    },
  );
});

