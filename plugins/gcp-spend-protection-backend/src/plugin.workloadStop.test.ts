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
    noRead?: boolean;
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
                ...(options.noRead ? [] : ['gcp.spend.project.read']),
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
    return { server, run, runAgain, follow, preview, save, view, lift, google };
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
    [
      'a run limit',
      { scheduling: { terminationTime: '2027-01-01T00:00:00Z' } },
    ],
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
    const api = [...google.services.values()].find(s =>
      s.name.endsWith('api'),
    )!;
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
    // Off, and not by the cap alone: never said lifted.
    expect((await lift()).status).toBe(202);
    expect(google.calls).toEqual([]);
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
    mails.length = 0;
    const { run, lift, follow, view, google } = await one();
    // The call never arrives, and somebody stops the VM.
    google.fail('instances.stop');
    await run();
    vm(google).status = 'TERMINATED';
    google.calls.length = 0;
    await knex('spend_workload_stops').update({
      asked_at: new Date(Date.now() - 3_600_000),
    });
    expect((await lift()).status).toBe(202);
    for (let i = 0; i < 3; i++) await follow();
    expect(google.calls).toEqual([]);
    // Never lifted: said on the page and mailed once, with what to do.
    expect((await view()).cap).toMatchObject({ status: 'lift_unconfirmed' });
    expect((await view()).cap.note).toMatch(
      /start them in Compute Engine.*web stays off: nothing proves/s,
    );
    expect(mails.filter(m => /web stays off/.test(m))).toHaveLength(1);
    // Somebody starts it: the lift ends, and that is mailed too.
    vm(google).status = 'RUNNING';
    await follow();
    expect((await view()).cap.status).toBe('lifted');
    expect(mails.filter(m => /running again: web/.test(m))).toHaveLength(1);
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
    // Not asked again before its wait.
    expect(vm(google).status).toBe('TERMINATED');
    await knex('spend_workload_stops').update({ start_after: null });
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

  describe('Google forgets completed operations from an hour after their end', () => {
    const HOUR = 3_600_000;
    beforeEach(() => {
      jest.useFakeTimers({
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
      jest.setSystemTime(new Date('2026-06-02T00:00:00Z'));
    });
    afterEach(() => jest.useRealTimers());
    const later = (ms: number) => jest.setSystemTime(new Date(Date.now() + ms));

    /** A stop whose operation ends after the run that asked it. */
    const slowStop = async () => {
      const app = await one();
      app.google.slow.stop = true;
      await app.run();
      return app;
    };

    it.each([
      ['an hour', HOUR],
      ['a day', 24 * HOUR],
      ['three weeks', 21 * 24 * HOUR],
    ])('starts the VM after a cap of %s', async (_n, duration) => {
      const { follow, lift, view, google } = await slowStop();
      later(20 * 60_000);
      google.finish();
      // The job, within minutes: what proves the stop is kept.
      await follow();
      later(duration);
      google.forget();
      expect((await lift()).status).toBe(200);
      expect(vm(google).status).toBe('RUNNING');
      expect((await view()).cap.status).toBe('lifted');
    });

    it('keeps the proof across a restart', async () => {
      const first = await slowStop();
      later(20 * 60_000);
      first.google.finish();
      const second = await start(first.google);
      await second.follow();
      later(21 * 24 * HOUR);
      first.google.forget();
      const third = await start(first.google);
      expect((await third.lift()).status).toBe(200);
      expect(vm(first.google).status).toBe('RUNNING');
    });

    it('leaves the VM off, and says so, after a backend down for the first hours', async () => {
      mails.length = 0;
      const { follow, lift, view, google } = await slowStop();
      google.finish();
      later(3 * HOUR);
      google.forget();
      await follow();
      google.calls.length = 0;
      expect((await lift()).status).toBe(202);
      later(21 * 24 * HOUR);
      await follow();
      expect(google.calls).toEqual([]);
      expect((await view()).cap.status).toBe('lift_unconfirmed');
      expect((await view()).cap.note).toContain('web stays off');
      expect(mails.filter(m => /web stays off/.test(m))).toHaveLength(1);
    });

    it('does not send again a request Google may have forgotten', async () => {
      const { run, runAgain, google } = await one();
      // The operation fails and the answer is lost.
      google.slow.stopError = 'INTERNAL_ERROR';
      google.fail('instances.stop', { after: true });
      await run();
      expect(vm(google).status).toBe('RUNNING');
      google.slow.stopError = '';
      later(3 * HOUR);
      google.forget();
      await runAgain();
      expect(vm(google).status).toBe('TERMINATED');
    });

    it('starts the VM when the backend stops right after the cap', async () => {
      const { run, lift, google } = await one();
      await run();
      later(3 * HOUR);
      google.forget();
      expect((await lift()).status).toBe(200);
      expect(vm(google).status).toBe('RUNNING');
    });
  });

  it('writes a log and an audit row only when something changes', async () => {
    const { run, lift, follow, google } = await one();
    google.slow.stop = true;
    await run();
    expect((await lift()).status).toBe(202);
    const rows = async () => [
      (await knex('spend_enforcement_log')).length,
      (await knex('spend_audit_log').where('action', 'cap.lift')).length,
    ];
    await follow();
    const before = await rows();
    for (let i = 0; i < 4; i++) await follow();
    expect(await rows()).toEqual(before);
    google.finish();
    await follow();
    const after = await rows();
    expect(after[0]).toBeGreaterThan(before[0]);
    expect(after[1]).toBeGreaterThan(before[1]);
  });

  it('does not ask FinOps to check the project while a shutdown runs', async () => {
    mails.length = 0;
    const { run, runAgain, view, google } = await one();
    google.slow.stop = true;
    await run();
    for (let i = 0; i < 7; i++) await runAgain();
    expect(mails.filter(m => /check the project/.test(m))).toEqual([]);
    google.finish();
    await runAgain();
    expect((await view()).cap.status).toBe('enforced');
  });

  it('records as stopped a lost stop read back while it shuts down', async () => {
    const { run, google } = await one();
    google.slow.stop = true;
    google.fail('instances.stop', { after: true });
    await run();
    expect(await rowState()).toBe('stopped');
  });

  it('a VM still starting is not counted as stopped', async () => {
    const { run, view, google } = await one({ status: 'STAGING' });
    google.addService(PROJECT, 'api');
    await run();
    expect((await view()).cap.status).toBe('unknown');
    expect(google.calls.filter(c => c.startsWith('instances'))).toEqual([]);
  });

  it('without capacity, tries on at a slower pace and names the VMs once', async () => {
    mails.length = 0;
    const { run, lift, follow, view, google } = await one();
    await run();
    google.slow.startError = 'ZONE_RESOURCE_POOL_EXHAUSTED';
    await lift();
    const waits: number[] = [];
    for (let i = 0; i < 18; i++) {
      await follow();
      const row = await knex('spend_workload_stops').first();
      if (row.start_after) {
        waits.push(
          Math.round((row.start_after.getTime() - Date.now()) / 300_000),
        );
      }
      await knex('spend_workload_stops').update({ start_after: null });
    }
    // More tries than the five a failed lift gets, further apart each time, at most 6 hours.
    expect(starts(google).length).toBeGreaterThan(5);
    expect(Math.max(...waits)).toBeLessThanOrEqual(72);
    expect(waits[1]).toBeGreaterThan(waits[0]);
    expect((await view()).cap.note).toMatch(/web.*could not be started/);
    expect(mails.filter(m => /could not be started/.test(m))).toHaveLength(1);
    google.slow.startError = '';
    for (let i = 0; i < 3; i++) {
      await knex('spend_workload_stops').update({ start_after: null });
      await follow();
    }
    expect((await view()).cap.status).toBe('lifted');
    expect(mails.filter(m => /running again: web/.test(m))).toHaveLength(1);
  });

  describe('a start that Google refuses or cannot do (#24, review 3)', () => {
    const two = async () => {
      const google = createSimulatedWorkloadApi();
      google.addVm(PROJECT, 'web');
      google.addVm(PROJECT, 'batch');
      const context = await start(google);
      await context.save();
      await context.run();
      mails.length = 0;
      return context;
    };
    const refuseWeb = (
      google: ReturnType<typeof createSimulatedWorkloadApi>,
      times = 1000,
    ) =>
      google.fail('instances.start', {
        code: 'FORBIDDEN',
        resource: 'web',
        times,
      });
    const later = () =>
      knex('spend_workload_stops').update({ start_after: null });
    const passes = async (follow: () => Promise<void>, n: number) => {
      for (let i = 0; i < n; i++) {
        await later();
        await follow();
      }
    };
    const about = (re: RegExp) => mails.filter(m => re.test(m));

    // #149: what stays off is never lost, by a later try, a second lift or a release.
    describe('what stays off or was left as it is', () => {
      const BATCH_LEFT =
        /batch: left as it is, it has the exclusion label since/;
      const labelBatch = (
        google: ReturnType<typeof createSimulatedWorkloadApi>,
      ) => {
        const batch = [...google.vms.values()].find(v => v.name === 'batch')!;
        batch.labels = { ...batch.labels, 'spend-cap-exempt': 'yes' };
        return batch;
      };
      /** `batch` is left at the first try; `web` is started by hand before the next. */
      const leftThenEnded = async () => {
        const t = await two();
        labelBatch(t.google);
        refuseWeb(t.google);
        await t.lift();
        const underWay = (await t.view()).cap.note;
        mails.length = 0;
        [...t.google.vms.values()].find(v => v.name === 'web')!.status =
          'RUNNING';
        await passes(t.follow, 1);
        return { ...t, underWay };
      };

      it('names what an earlier try left, under way and at the end, on the page and by mail', async () => {
        const { view, underWay } = await leftThenEnded();
        expect(underWay).toMatch(BATCH_LEFT);
        const { cap } = await view();
        expect(cap.status).toBe('lifted');
        expect(cap.outcome).toMatch(BATCH_LEFT);
        expect(cap.outcome).toMatch(/running again: web/);
        expect(mails.at(-1)).toMatch(BATCH_LEFT);
      });

      it('names it after a second lift', async () => {
        const { lift, view } = await leftThenEnded();
        expect((await lift()).status).toBe(200);
        expect((await view()).cap.outcome).toMatch(BATCH_LEFT);
      });

      it('names it no more once it is read running', async () => {
        const { lift, view, google } = await leftThenEnded();
        [...google.vms.values()].find(v => v.name === 'batch')!.status =
          'RUNNING';
        await lift();
        const { outcome } = (await view()).cap;
        expect(outcome).toMatch(/running again: batch/);
        expect(outcome).not.toMatch(/left as it is/);
      });

      it('goes on naming it when it cannot be read', async () => {
        const { lift, view, google } = await leftThenEnded();
        google.fail('instances.get', {
          code: 'FORBIDDEN',
          resource: 'batch',
          times: 1000,
        });
        await lift();
        expect((await view()).cap.outcome).toMatch(BATCH_LEFT);
      });

      it('mails every one of them, however many', async () => {
        const google = createSimulatedWorkloadApi();
        const names = Array.from({ length: 25 }, (_, i) => `vm-${i + 10}`);
        for (const name of names) google.addVm(PROJECT, name);
        const t = await start(google);
        await t.save();
        await t.run();
        for (const machine of google.vms.values()) {
          machine.labels = { 'spend-cap-exempt': 'yes' };
        }
        mails.length = 0;
        await t.lift();
        await passes(t.follow, 1);
        const mail = mails.join('\n');
        for (const name of names) expect(mail).toContain(`${name}: left`);
      });

      it('after a release, names what was off and promises nothing', async () => {
        const google = createSimulatedWorkloadApi();
        google.addVm(PROJECT, 'web');
        google.addVm(PROJECT, 'batch');
        const t = await start(google, { finops: true });
        await t.save();
        await t.run();
        labelBatch(google);
        refuseWeb(google);
        await t.lift();
        mails.length = 0;
        await request(t.server)
          .post(`${BASE}/projects/${PROJECT}/lift-cap`)
          .set(AUTH)
          .send({ release: true });
        const { cap } = await t.view();
        expect(cap.released).toBe(true);
        for (const said of [cap.outcome, mails.join('\n')]) {
          expect(said).toMatch(/web stays off/);
          expect(said).toMatch(BATCH_LEFT);
          expect(said).not.toMatch(
            /asks again|Free capacity|No new cap|The lift covers/,
          );
        }
      });
    });

    it('names the VM, the reason and what to do, once, and never ends the attempts', async () => {
      const { lift, follow, view, google } = await two();
      refuseWeb(google);
      await lift();
      await passes(follow, 8);
      expect(vmStates(google)).toEqual({ web: 'TERMINATED', batch: 'RUNNING' });
      const mail = about(/web could not be started \(FORBIDDEN/);
      expect(mail).toHaveLength(1);
      expect(mail[0]).toMatch(/grant the permission/);
      const { note } = (await view()).cap;
      expect(note).toMatch(/web could not be started \(FORBIDDEN/);
      expect(note).not.toContain('batch could not');
      expect((await knex('spend_caps').first()).lift_attempts).toBeLessThan(5);
      expect(starts(google).filter(c => c.includes('/web')).length).toBe(9);
    });

    /** Seven days of failed starts, then the next pass. */
    const weekLater = async (follow: () => Promise<void>) => {
      await knex('spend_workload_stops')
        .whereNotNull('start_failed_since')
        .update({
          start_failed_since: new Date(Date.now() - 7 * 86_400_000),
        });
      await passes(follow, 3);
    };

    /** A higher cap, still under the spend: a lift that ended holds no more. */
    const raise = () =>
      knex('spend_project_policies').update({ monthly_threshold: 700 });

    it('stops asking after 7 days, tells once, and takes no new cap until it is settled (#148)', async () => {
      const { lift, follow, view, google, runAgain } = await two();
      refuseWeb(google);
      await lift();
      await knex('spend_workload_stops').update({
        start_failed_since: new Date(Date.now() - 6.9 * 86_400_000),
      });
      await passes(follow, 1);
      const asked = starts(google).length;
      mails.length = 0;
      // A start asked just before the seven days, its operation not listed.
      await knex('spend_workload_stops')
        .where('resource', 'like', '%/web')
        .update({ start_request_id: 'stale', start_asked_at: new Date() });
      await weekLater(follow);
      expect(starts(google)).toHaveLength(asked);
      expect((await view()).cap.status).toBe('lift_unconfirmed');
      expect(
        (
          await knex('spend_workload_stops')
            .where('resource', 'like', '%/web')
            .first()
        ).start_request_id,
      ).toBeNull();
      const { note } = (await view()).cap;
      expect(note).toMatch(/web stays off, not started by the plugin anymore/);
      expect(note).toContain('No new cap is applied to this project');
      expect(note).not.toContain('asks again');
      const mail = about(/web stays off, not started by the plugin anymore/);
      expect(mail).toHaveLength(1);
      expect(mail[0]).toContain('FORBIDDEN');
      expect(mail[0]).toMatch(/FinOps release/);
      // A crossing, of the same cap or of a higher one: nothing is stopped.
      const stops = () =>
        google.calls.filter(c => c.startsWith('instances.stop')).length;
      const before = stops();
      await runAgain();
      await raise();
      await runAgain();
      expect(stops()).toBe(before);
      expect(await knex('spend_caps')).toHaveLength(1);
    });

    const refuseReads = (
      google: ReturnType<typeof createSimulatedWorkloadApi>,
      code: 'FORBIDDEN' | 'UPSTREAM_UNAVAILABLE',
      times: number,
    ) => google.fail('instances.get', { code, resource: 'web', times });

    it('keeps looking at a held machine whatever fails, and says so', async () => {
      const { lift, follow, view, google } = await two();
      refuseWeb(google);
      await lift();
      await weekLater(follow);
      mails.length = 0;
      refuseReads(google, 'UPSTREAM_UNAVAILABLE', 3);
      await passes(follow, 4);
      expect((await knex('spend_caps').first()).lift_attempts).toBeLessThan(5);
      refuseReads(google, 'FORBIDDEN', 8);
      await passes(follow, 8);
      const { note } = (await view()).cap;
      expect(note).toContain(
        'web stays off, the plugin cannot read or restore it',
      );
      expect(about(/web stays off, the plugin/)).toHaveLength(1);
      expect((await knex('spend_caps').first()).lift_attempts).toBeLessThan(5);
      [...google.vms.values()].find(v => v.name === 'web')!.status = 'RUNNING';
      await passes(follow, 2);
      expect((await view()).cap.status).toBe('lifted');
    });

    const CASES = [
      ['vm', 'the start is refused', 'instances.start', 'FORBIDDEN'],
      ['vm', 'it cannot be read, refused', 'instances.get', 'FORBIDDEN'],
      ['vm', 'it cannot be read', 'instances.get', 'UPSTREAM_UNAVAILABLE'],
      ['run', 'the restore is refused', 'services.patch', 'FORBIDDEN'],
      ['run', 'the restore fails', 'services.patch', 'UPSTREAM_UNAVAILABLE'],
      ['run', 'it cannot be read, refused', 'services.get', 'FORBIDDEN'],
      ['run', 'it cannot be read', 'services.get', 'UPSTREAM_UNAVAILABLE'],
    ] as const;

    it.each(
      CASES.flatMap(c => [
        [...c, true],
        [...c, false],
      ]),
    )(
      'names a %s when %s (%s %s, another machine held: %s), on the page and once by mail',
      async (kind, _why, operation, code, held) => {
        const google = createSimulatedWorkloadApi();
        const name = kind === 'vm' ? 'web' : 'api';
        if (kind === 'vm') google.addVm(PROJECT, name);
        else google.addService(PROJECT, name);
        if (held) google.addVm(PROJECT, 'batch');
        const t = await start(google);
        await t.save();
        await t.run();
        if (held) {
          await knex('spend_workload_stops')
            .where('resource', 'like', '%/batch')
            .update({
              start_error: 'FORBIDDEN',
              start_failed_since: new Date(),
              start_after: new Date('2100-01-01'),
            });
        }
        const again = async (n: number) => {
          for (let i = 0; i < n; i += 1) {
            await knex('spend_workload_stops')
              .whereNot('resource', 'like', '%/batch')
              .update({ start_after: null });
            await t.follow();
          }
        };
        const line = new RegExp(
          `${name} (could not be started|stays off, the plugin)`,
        );
        const told = () =>
          mails.filter(m => line.test(m) && !m.includes('does not ask again'));
        mails.length = 0;
        google.fail(operation, { code, resource: name, times: 1000 });
        await t.lift();
        await again(6);
        const { cap } = await t.view();
        // Still off: a VM whose start alone is refused is named by its own line.
        expect(cap).toMatchObject({
          status: 'lift_unconfirmed',
          note: expect.stringMatching(line),
        });
        expect(cap.note).toContain('a higher one saved or merged since');
        expect(told()).toHaveLength(1);
        // Back to normal: it is restored, and named no more.
        // Nothing fails any more (the failure asked names no resource).
        google.fail(operation, { resource: 'nothing' });
        // Without a held machine the job stops asking after five failures: asked by hand.
        await t.lift();
        await again(3);
        expect((await t.view()).cap.note ?? '').not.toMatch(line);
      },
    );

    it('says once a refusal that comes and goes', async () => {
      const { lift, follow, google } = await two();
      refuseWeb(google);
      await lift();
      mails.length = 0;
      for (let i = 0; i < 3; i += 1) {
        refuseReads(google, 'FORBIDDEN', 1000);
        await follow();
        // Read again, its next start not due yet.
        google.fail('instances.get', { resource: 'nothing' });
        await follow();
      }
      expect(about(/web stays off, the plugin/)).toHaveLength(1);
    });

    it('names a resource saved by a newer version', async () => {
      const google = createSimulatedWorkloadApi();
      google.addService(PROJECT, 'api');
      const t = await start(google);
      await t.save();
      await t.run();
      await knex('spend_workload_stops').update({
        before_json: JSON.stringify({ v: 2 }),
      });
      await t.lift();
      expect((await t.view()).cap.note).toContain(
        'api stays off, the plugin cannot read or restore it (saved by a newer version',
      );
    });

    it('covers the cap as it was when the lift was asked, not one raised during the hold', async () => {
      const google = createSimulatedWorkloadApi();
      google.addVm(PROJECT, 'web');
      const t = await start(google, { finops: true });
      await t.save();
      await t.run();
      refuseWeb(google);
      await t.lift();
      await weekLater(t.follow);
      // 700 × 1.2 = 840, under the spend of 900.
      await raise();
      await passes(t.follow, 2);
      const res = await request(t.server)
        .post(`${BASE}/projects/${PROJECT}/lift-cap`)
        .set(AUTH)
        .send({ release: true });
      expect(res.status).toBe(200);
      await t.runAgain();
      expect(await knex('spend_caps')).toHaveLength(2);
    });

    // #154. Each ends the lift by starting `web` by hand, then asks what a next run caps.
    const endThenRun = async (t: Awaited<ReturnType<typeof two>>) => {
      [...t.google.vms.values()].find(v => v.name === 'web')!.status =
        'RUNNING';
      await passes(t.follow, 1);
      expect((await t.view()).cap.status).toBe('lifted');
      await t.runAgain();
      return (await knex('spend_caps')).length;
    };
    const heldLift = async () => {
      const t = await two();
      refuseWeb(t.google);
      await t.lift();
      return t;
    };

    it('covers an amount raised before the lift was first asked', async () => {
      const t = await two();
      refuseWeb(t.google);
      await raise();
      await t.lift();
      expect(await endThenRun(t)).toBe(1);
    });

    it('covers a raise when a person asks the lift again, whatever the job retries after', async () => {
      const t = await heldLift();
      await raise();
      await t.lift();
      await passes(t.follow, 2);
      expect(await endThenRun(t)).toBe(1);
    });

    it('does not cover a raise for the retries of the job alone', async () => {
      const t = await heldLift();
      await raise();
      await passes(t.follow, 2);
      expect(await endThenRun(t)).toBe(2);
    });

    it('stops saying it cannot read a resource once a read succeeds', async () => {
      const t = await heldLift();
      t.google.fail('instances.get', {
        code: 'UPSTREAM_UNAVAILABLE',
        resource: 'web',
        times: 1,
      });
      await passes(t.follow, 1);
      expect((await t.view()).cap.note).toContain('cannot read or restore it');
      await passes(t.follow, 1);
      const { note } = (await t.view()).cap;
      expect(note).not.toContain('cannot read or restore it');
      expect(note).toContain('web could not be started');
    });

    it('counts the failures of a lift from its last good pass', async () => {
      const google = createSimulatedWorkloadApi();
      google.addVm(PROJECT, 'web');
      const { save, run, lift, follow } = await start(google);
      await save();
      await run();
      google.slow.start = true;
      await lift();
      for (let i = 0; i < 3; i += 1) {
        refuseReads(google, 'UPSTREAM_UNAVAILABLE', 3);
        await passes(follow, 3);
        // A good pass: the start is still under way.
        await passes(follow, 1);
      }
      expect((await knex('spend_caps').first()).lift_attempts).toBeLessThan(5);
    });

    it('never starts a machine recorded as left, whatever it looks like now', async () => {
      const { lift, view, google } = await two();
      await knex('spend_workload_stops')
        .where('resource', 'like', '%/web')
        .update({ state: 'left' });
      await lift();
      expect(vmStates(google)).toEqual({ web: 'TERMINATED', batch: 'RUNNING' });
      expect((await view()).cap.status).toBe('lifted');
    });

    it('is settled once somebody starts the machine, and takes a cap again', async () => {
      const { lift, follow, view, google, runAgain } = await two();
      refuseWeb(google);
      await lift();
      await weekLater(follow);
      [...google.vms.values()].find(v => v.name === 'web')!.status = 'RUNNING';
      await passes(follow, 1);
      expect((await view()).cap.status).toBe('lifted');
      await raise();
      await runAgain();
      expect(await knex('spend_caps')).toHaveLength(2);
      expect(vmStates(google).web).not.toBe('RUNNING');
    });

    it('is settled once FinOps releases it, and takes a cap again', async () => {
      const google = createSimulatedWorkloadApi();
      google.addVm(PROJECT, 'web');
      const t = await start(google, { finops: true });
      await t.save();
      await t.run();
      refuseWeb(google);
      await t.lift();
      await weekLater(t.follow);
      const res = await request(t.server)
        .post(`${BASE}/projects/${PROJECT}/lift-cap`)
        .set(AUTH)
        .send({ release: true });
      expect(res.status).toBe(200);
      expect(mails.at(-1)).toMatch(/released.*restored by hand/);
      await raise();
      await t.runAgain();
      expect(await knex('spend_caps')).toHaveLength(2);
    });

    it('does not start a machine given up before, and holds its project (upgrade)', async () => {
      const { lift, follow, view, google } = await two();
      refuseWeb(google);
      await lift();
      // As the previous version left a machine it had given up, its lift not ended.
      await knex('spend_workload_stops')
        .whereNotNull('start_failed_since')
        .update({
          state: 'left',
          start_failed_since: new Date(Date.now() - 8 * 86_400_000),
        });
      const asked = starts(google).length;
      await passes(follow, 2);
      expect(starts(google)).toHaveLength(asked);
      expect((await view()).cap.status).toBe('lift_unconfirmed');
    });

    it('a VM that runs again leaves the list at the next pass', async () => {
      const { lift, follow, view, google } = await two();
      google.addVm(PROJECT, 'db');
      google.slow.startError = '';
      refuseWeb(google);
      await lift();
      expect((await view()).cap.note).toContain('web could not be started');
      // Looked at again within minutes, however far the next start is.
      const [cap] = await knex('spend_caps');
      expect(cap.next_attempt_at.getTime() - Date.now()).toBeLessThan(310_000);
      [...google.vms.values()].find(v => v.name === 'web')!.status = 'RUNNING';
      await follow();
      expect((await view()).cap.status).toBe('lifted');
    });

    it('one mail per state of a VM while a slow one is waited for', async () => {
      const google = createSimulatedWorkloadApi();
      google.addVm(PROJECT, 'web');
      google.addVm(PROJECT, 'slow');
      const { run, save, lift, follow, view } = await start(google);
      await save();
      google.slow.stop = true;
      await run();
      google.finish();
      // `web` cannot start for lack of capacity; `slow` takes long to start.
      mails.length = 0;
      google.slow.start = true;
      await lift();
      const failStart = async (code: string) => {
        google.slow.startError = code;
        google.finish();
        google.slow.startError = '';
      };
      await failStart('ZONE_RESOURCE_POOL_EXHAUSTED');
      for (let i = 0; i < 6; i++) {
        await later();
        await follow();
        await failStart(
          i % 2 ? 'QUOTA_EXCEEDED' : 'ZONE_RESOURCE_POOL_EXHAUSTED',
        );
        await follow();
        expect((await view()).cap.note).toContain('web could not be started');
      }
      expect(about(/web could not be started/)).toHaveLength(1);
    });

    it('does not start a VM that got the exclusion label since (proposed)', async () => {
      const { lift, view, google } = await two();
      [...google.vms.values()].find(v => v.name === 'web')!.labels = {
        'spend-cap-exempt': 'true',
      };
      await lift();
      expect(vmStates(google)).toEqual({ web: 'TERMINATED', batch: 'RUNNING' });
      expect((await view()).cap.status).toBe('lifted');
      expect(
        about(/web: left as it is, it has the exclusion label since/),
      ).toHaveLength(1);
    });

    const webRow = () =>
      knex('spend_workload_stops').where('resource', 'like', '%/web').first();

    it('does not say "stays off" of a VM that runs when the 7 days end', async () => {
      const { lift, follow, view, google } = await two();
      refuseWeb(google);
      await lift();
      await knex('spend_workload_stops').update({
        start_failed_since: new Date(Date.now() - 8 * 86_400_000),
      });
      [...google.vms.values()].find(v => v.name === 'web')!.status = 'RUNNING';
      mails.length = 0;
      await passes(follow, 1);
      expect((await view()).cap.status).toBe('lifted');
      expect(about(/stays off/)).toEqual([]);
    });

    it('counts the 7 days from the first failure, and asks again within minutes', async () => {
      const { lift, follow, google } = await two();
      refuseWeb(google);
      await lift();
      const since = (await webRow()).start_failed_since;
      await passes(follow, 8);
      expect((await webRow()).start_failed_since).toEqual(since);
      // The next start is hours away: the VM is still looked at within 5 minutes.
      const [cap] = await knex('spend_caps');
      expect(cap.next_attempt_at.getTime() - Date.now()).toBeLessThan(310_000);
    });

    it('a VM deleted since is not listed as given up', async () => {
      const { lift, follow, view, google } = await two();
      refuseWeb(google);
      await lift();
      [...google.vms.values()].find(v => v.name === 'web')!.id = '4242';
      mails.length = 0;
      await passes(follow, 1);
      expect((await view()).cap.status).toBe('lifted');
      expect(about(/stays off/)).toEqual([]);
    });

    it.each(['refused', 'under way'])(
      'spends no attempt on a VM that cannot be read while another is %s',
      async other => {
        const { lift, follow, google } = await two();
        if (other === 'refused') refuseWeb(google);
        else google.slow.start = true;
        google.fail('instances.get', {
          code: 'FORBIDDEN',
          resource: 'batch',
          times: 1000,
        });
        await lift();
        await passes(follow, 8);
        expect((await knex('spend_caps').first()).lift_attempts).toBeLessThan(
          5,
        );
      },
    );

    it('shows no note once the lift ended', async () => {
      const { lift, follow, view, google } = await two();
      refuseWeb(google, 1);
      await lift();
      expect((await view()).cap.note).toBeDefined();
      await passes(follow, 2);
      expect((await view()).cap.status).toBe('lifted');
      expect((await view()).cap.note).toBeUndefined();
    });

    it('sends a new request when a start long asked left no trace', async () => {
      const { lift, follow, google } = await two();
      const lost = () =>
        google.fail('instances.start', { noEffect: true, resource: 'web' });
      lost();
      await lift();
      const id = async () =>
        (
          await knex('spend_workload_stops')
            .where('resource', 'like', '%/web')
            .first()
        ).start_request_id;
      const first = await id();
      lost();
      await follow();
      expect(await id()).toBe(first);
      await knex('spend_workload_stops').update({
        start_asked_at: new Date(Date.now() - 31 * 60_000),
      });
      await follow();
      expect(await id()).not.toBe(first);
    });
  });

  it('mails a stop that was under way and then fails, once, by name and reason', async () => {
    mails.length = 0;
    const { run, runAgain, view, google } = await one();
    google.slow.stop = true;
    await run();
    expect(mails).toEqual([]);
    google.slow.stopError = 'INTERNAL_ERROR';
    google.finish();
    google.slow.stop = false;
    google.slow.stopError = '';
    google.fail('instances.stop', {
      code: 'FORBIDDEN',
      resource: 'web',
      times: 1000,
    });
    for (let i = 0; i < 6; i++) await runAgain();
    expect((await view()).cap.status).toBe('unknown');
    expect(mails.filter(m => /web: .*FORBIDDEN/.test(m))).toHaveLength(1);
  });

  it.each([['of a project the user does not see', 'demo-project-002', 404]])(
    'refuses the preview %s',
    async (_n, id, status) => {
      const google = workloads();
      google.addVm(id, 'theirs');
      const { server } = await start(google);
      const res = await request(server)
        .get(`${BASE}/projects/${id}/cap-preview`)
        .set(AUTH);
      expect(res.status).toBe(status);
    },
  );

  it('refuses the preview without the read permission', async () => {
    const { server } = await start(workloads(), { noRead: true });
    const res = await request(server)
      .get(`${BASE}/projects/${PROJECT}/cap-preview`)
      .set(AUTH);
    expect(res.status).toBe(403);
  });

  it.each([
    [
      'not allow-listed',
      { section: { environments: ['other'], computeEngine: true } },
    ],
    ['excluded by label', { labels: { 'spend-cap-exempt': '' } }],
  ])('previews nothing of a project %s', async (_n, options) => {
    const google = workloads();
    const { preview } = await start(google, options);
    expect(await preview()).toBeNull();
  });
});
