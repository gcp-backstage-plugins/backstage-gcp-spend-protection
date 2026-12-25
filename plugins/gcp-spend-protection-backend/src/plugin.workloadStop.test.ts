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
import { createWorkloadClients } from './enforcement/workloadClients';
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
      'spend_enforcement_log',
      'spend_state',
    ]) {
      if (await knex.schema.hasTable(table)) await knex(table).del();
    }
  });

  interface Options {
    mode?: string;
    section?: object | null;
    environment?: string;
    labels?: Record<string, string>;
    inventoryFails?: boolean;
    finops?: boolean;
  }
  const mails: string[] = [];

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
                    ...(options.inventoryFails
                      ? (() => {
                          throw new Error('down');
                        })()
                      : []),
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
              notifications: {
                value: {
                  send: async (m: { text: string }) => {
                    mails.push(m.text);
                    return { status: 'sent' };
                  },
                },
              },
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
              notifications: { finopsRecipients: ['finops@example.com'] },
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
                ...(options.finops ? ['gcp.spend.admin.manage'] : []),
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
    /** The next try of the lifts under way, past their wait. */
    const follow = async () => {
      await knex('spend_caps').update({ next_attempt_at: null });
      await tasks.get('follow-lifts')!();
    };
    const preview = async () =>
      (
        await request(server)
          .get(`${BASE}/projects/${PROJECT}/cap-preview`)
          .set(AUTH)
      ).body.preview;
    return { run, runAgain, follow, preview, save, view, lift, google };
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
      api: {
        minInstanceCount: 2,
        maxInstanceCount: 9,
        scalingMode: 'AUTOMATIC',
      },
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
      api: {
        minInstanceCount: 2,
        maxInstanceCount: 9,
        scalingMode: 'AUTOMATIC',
      },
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
    expect((await lift()).status).toBe(202);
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
    expect((await lift()).status).toBe(202);
    expect((await view()).cap.status).toBe('lift_unconfirmed');
  });

  it('FinOps lifts while the inventory is down', async () => {
    const google = workloads();
    const before = await start(google);
    await before.save();
    await before.run();
    const after = await start(google, { inventoryFails: true, finops: true });
    expect((await after.lift()).status).toBe(200);
    expect(vmStates(google).web).toBe('RUNNING');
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

  const one = async (extra: object = {}) => {
    const google = createSimulatedWorkloadApi();
    google.addVm(PROJECT, 'web', extra);
    const app = await start(google);
    await app.save();
    return app;
  };
  const vm = (google: ReturnType<typeof createSimulatedWorkloadApi>) =>
    [...google.vms.values()][0];
  const rowState = async () =>
    (await knex('spend_workload_stops').first()).state;
  const starts = (google: ReturnType<typeof createSimulatedWorkloadApi>) =>
    google.calls.filter(c => c.startsWith('instances.start'));

  it.each([
    ['a TPU machine type', 'ct5lp-hightpu-4t', 'TPU or unknown machine type'],
    ['a series the guide does not list', 'q9-standard-4', 'TPU or unknown'],
    ['a bare metal type', 'c3-highcpu-192-metal', 'TPU or unknown'],
  ])('leaves up %s', async (_n, type, reason) => {
    const { run, preview, google } = await one({
      machineType: `zones/z/machineTypes/${type}`,
    });
    await run();
    expect(google.calls).toEqual([]);
    expect((await preview()).wouldStayUp[0].reason).toContain(reason);
  });

  it.each([
    ['no machine type', { machineType: undefined }],
    ['no disk listed', { disks: undefined }],
    ['a disk of no known type', { disks: [{}] }],
    ['an instance schedule', { resourcePolicies: ['regions/r/policies/p'] }],
    ['a Dataproc node', { labels: { 'goog-dataproc-cluster-name': 'c' } }],
  ])('leaves up a VM with %s', async (_n, extra) => {
    const { run, google } = await one(extra);
    await run();
    expect(google.calls).toEqual([]);
  });

  it.each(['custom-4-8192', 'n2-custom-2-4096', 'g1-small', 'a2-highgpu-1g'])(
    'stops a %s',
    async type => {
      const { run, google } = await one({
        machineType: `zones/z/machineTypes/${type}`,
      });
      await run();
      expect(vm(google).status).toBe('TERMINATED');
    },
  );

  it('says before the cap what would stay up, the temporary address first', async () => {
    const google = createSimulatedWorkloadApi();
    google.addVm(PROJECT, 'ssd1', { disks: [{ type: 'SCRATCH' }] });
    google.addVm(PROJECT, 'ssd2', { disks: [{ type: 'SCRATCH' }] });
    google.addVm(PROJECT, 'front', {
      networkInterfaces: [{ accessConfigs: [{ natIP: '192.0.2.9' }] }],
    });
    google.addVm(PROJECT, 'job');
    const { preview } = await start(google);
    expect(await preview()).toEqual({
      wouldStop: 1,
      wouldStayUp: [
        { reason: 'temporary public address', count: 1 },
        { reason: 'Local SSD', count: 2 },
      ],
      partial: false,
    });
    expect(google.calls).toEqual([]);
  });

  it('follows a stop still under way at the lift, then starts the VM', async () => {
    const { run, lift, follow, view, google } = await one();
    google.slow.stop = true;
    await run();
    // A graceful shutdown can last hours: not confirmed yet.
    expect((await view()).cap.status).toBe('unknown');
    expect((await lift()).status).toBe(202);
    for (let i = 0; i < 8; i++) await follow();
    expect((await view()).cap.status).toBe('lift_unconfirmed');
    expect(starts(google)).toEqual([]);
    google.finish();
    await follow();
    expect(vm(google).status).toBe('RUNNING');
    expect((await view()).cap.status).toBe('lifted');
  });

  it('starts a VM whose stop ended hours after it was asked', async () => {
    const { run, lift, google } = await one();
    google.slow.stop = true;
    await run();
    google.finish();
    await knex('spend_workload_stops').update({
      asked_at: new Date(Date.now() - 7 * 3_600_000),
    });
    vm(google).lastStopTimestamp = new Date().toISOString();
    expect((await lift()).status).toBe(200);
    expect(vm(google).status).toBe('RUNNING');
  });

  it('does not take a stop made by somebody else for its own', async () => {
    const { run, lift, google } = await one();
    // The call never arrives, and somebody stops the VM.
    google.fail('instances.stop');
    await run();
    vm(google).status = 'TERMINATED';
    google.calls.length = 0;
    expect((await lift()).status).toBe(200);
    expect(google.calls).toEqual([]);
    expect(await rowState()).toBe('left');
    const log = await knex('spend_enforcement_log')
      .where('action', 'lift')
      .first();
    expect(JSON.stringify(log.actions_json)).toContain('web: left as it is');
  });

  it('is not fooled by another operation on the VM', async () => {
    const { run, lift, google } = await one();
    google.fail('instances.stop');
    await run();
    await createWorkloadClients(google.http).stopInstance(
      [...google.vms.keys()][0],
      'theirs',
    );
    google.calls.length = 0;
    await lift();
    expect(google.calls).toEqual([]);
  });

  it('a start not visible yet is followed and confirmed', async () => {
    const { run, lift, follow, view, google } = await one();
    await run();
    google.slow.start = true;
    expect((await lift()).status).toBe(202);
    await follow();
    expect((await view()).cap.status).toBe('lift_unconfirmed');
    google.finish();
    await follow();
    expect((await view()).cap.status).toBe('lifted');
  });

  it('a start that fails at Google is told and asked again', async () => {
    const { run, lift, follow, view, google } = await one();
    await run();
    google.slow.start = true;
    google.slow.startError = 'ZONE_RESOURCE_POOL_EXHAUSTED';
    await lift();
    google.finish();
    await follow();
    expect((await view()).cap.status).toBe('lift_unconfirmed');
    expect((await knex('spend_caps').first()).error).toContain(
      'ZONE_RESOURCE_POOL_EXHAUSTED',
    );
    google.slow.startError = '';
    google.slow.start = false;
    await follow();
    expect(vm(google).status).toBe('RUNNING');
    expect((await view()).cap.status).toBe('lifted');
  });

  it('records a stop read back after its answer was lost, and keeps a later start', async () => {
    const { run, runAgain, save, view, lift, google } = await one();
    google.fail('instances.stop', { after: true });
    await run();
    expect(await rowState()).toBe('stopped');
    await save();
    await runAgain();
    expect((await view()).cap.status).toBe('enforced');
    expect((await lift()).status).toBe(200);
    expect(vm(google).status).toBe('RUNNING');
  });

  it('a lost Cloud Run answer, then a deployment: the lift still restores it', async () => {
    const google = createSimulatedWorkloadApi();
    google.addService(PROJECT, 'api', { scaling: { minInstanceCount: 2 } });
    const { run, runAgain, save, lift } = await start(google);
    await save();
    google.fail('services.patch', { after: true });
    await run();
    expect(await rowState()).toBe('stopped');
    await runAgain();
    const [service] = google.services.values();
    service.updateTime = new Date(Date.now() + 3_600_000).toISOString();
    expect((await lift()).status).toBe(200);
    expect(service.scaling).toEqual({
      minInstanceCount: 2,
      scalingMode: 'AUTOMATIC',
    });
    expect(service.annotations).toEqual({});
  });

  it('keeps a minimum or maximum changed by hand, at the stop and at the lift', async () => {
    const google = createSimulatedWorkloadApi();
    google.addService(PROJECT, 'api', {
      scaling: { minInstanceCount: 2, maxInstanceCount: 9 },
    });
    const { run, runAgain, save, lift } = await start(google);
    await save();
    google.fail('services.patch', { code: 'CONFLICT' });
    await run();
    const [service] = google.services.values();
    // Edited between the refused stop and its retry.
    service.scaling = {
      scalingMode: 'MANUAL',
      manualInstanceCount: 4,
      maxInstanceCount: 9,
    };
    await runAgain();
    service.scaling = { ...service.scaling, maxInstanceCount: 20 };
    await lift();
    expect(service.scaling).toEqual({
      scalingMode: 'MANUAL',
      manualInstanceCount: 4,
      maxInstanceCount: 20,
    });
  });

  it('leaves a service recreated since', async () => {
    const google = createSimulatedWorkloadApi();
    google.addService(PROJECT, 'api');
    const { run, save, lift } = await start(google);
    await save();
    await run();
    [...google.services.values()][0].uid = 'other';
    google.calls.length = 0;
    expect((await lift()).status).toBe(200);
    expect(google.calls).toEqual([]);
  });

  it('does not restore a service at zero that nothing proves it set', async () => {
    const google = createSimulatedWorkloadApi();
    google.addService(PROJECT, 'api');
    const { run, save, lift } = await start(google);
    await save();
    google.fail('services.patch');
    await run();
    const [service] = google.services.values();
    service.scaling = { scalingMode: 'MANUAL', manualInstanceCount: 0 };
    await knex('spend_workload_stops').update({
      state: 'planned',
      asked_at: new Date(Date.now() - 3_600_000),
    });
    google.calls.length = 0;
    expect((await lift()).status).toBe(200);
    expect(google.calls).toEqual([]);
  });

  it.each([
    ['a scope of the VM list', { vmScope: true }],
    ['unreachables of the VM list', { vmUnreachables: true }],
    ['a scope of the address list', { addresses: true }],
    ['a region of the Cloud Run list', { run: true }],
  ])('never says enforced with %s unreachable', async (_n, partial) => {
    const { run, view, preview, google } = await one();
    Object.assign(google.partial, partial);
    expect((await preview()).partial).toBe(true);
    await run();
    expect((await view()).cap.status).toBe('unknown');
  });

  it.each([
    ['Compute Engine', 'instances.aggregatedList'],
    ['the addresses', 'addresses.aggregatedList'],
    ['Cloud Run', 'services.list'],
  ])('never says enforced when %s cannot be listed', async (_n, operation) => {
    const { run, view, google } = await one();
    // Something else is stopped all the same.
    google.addService(PROJECT, 'api');
    google.addVm(PROJECT, 'batch');
    google.fail(operation);
    await run();
    expect((await view()).cap?.status).not.toBe('enforced');
  });

  it.each([
    ['nothing runs', 'TERMINATED'],
    ['the VM is being repaired', 'REPAIRING'],
  ])('says nothing was stopped when %s', async (_n, status) => {
    const { run, view, google } = await one({ status });
    await run();
    expect(await view()).toMatchObject({
      hardCap: { enforced: false, reason: 'cap_failed' },
      policy: { isCapped: false },
    });
    const [record] = await knex('spend_caps');
    expect(record.error).toMatch(
      status === 'REPAIRING' ? /being repaired/ : /nothing is running/,
    );
    expect(google.calls).toEqual([]);
  });

  it('names the resources to FinOps and in the audit log', async () => {
    mails.length = 0;
    const { run } = await one();
    await run();
    expect(mails.join('\n')).toContain('stopped: web');
    const audit = await knex('spend_audit_log')
      .where('action', 'cap.enforce')
      .orderBy('id', 'desc')
      .first();
    expect(JSON.stringify(audit)).toContain('stopped: web');
  });
});

