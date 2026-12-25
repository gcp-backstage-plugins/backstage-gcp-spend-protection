/**
 * `gcp-native-spend-cap` through the started backend (#25), against the simulated Budgets API at the HTTP boundary:
 * the job arms the spend caps, Google pauses a service on its own, the page says so, the lift sets the cap back.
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
  createSimulatedProjectAccessResolver,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import request from 'supertest';
import { createSimulatedSpendCapApi } from './enforcement/spendCapSimulator';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const OWNER = 'owner@example.com';
const PROJECT = 'demo-project-001';
const GEMINI = 'AEFD-7695-64FA';
const RUN = '152E-C115-5142';
const ACCOUNT = '000000-000000-000000';

describeWithPostgres('Google spend caps of the started plugin', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    for (const table of [
      'spend_native_caps',
      'spend_caps',
      'spend_project_policies',
      'spend_plugin_state',
      'spend_audit_log',
    ]) {
      if (await knex.schema.hasTable(table)) await knex(table).del();
    }
  });

  interface Options {
    mode?: string;
    native?: object | null;
    provider?: string;
    environment?: string;
    labels?: Record<string, string>;
    inventoryFails?: boolean;
    enforcement?: object;
    /** A second project the owner configures. */
    second?: boolean;
  }

  async function start(
    google = createSimulatedSpendCapApi(),
    options: Options = {},
  ) {
    // Read at each call: a test changes what the project looks like between two runs.
    const now: Options = { ...options };
    const tasks = new Map<string, () => Promise<void>>();
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
    google.numbers.set(PROJECT, String(10 ** 11 + 1));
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
                {
                  projectId: 'demo-project-002',
                  displayName: 'Other',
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
                  listProjects: async () => {
                    if (now.inventoryFails) throw new Error('down');
                    return [
                      {
                        projectId: PROJECT,
                        displayName: 'Project',
                        environment: now.environment ?? 'dev',
                        labels: now.labels ?? {},
                        billingAccountId: ACCOUNT,
                        projectNumber: String(10 ** 11 + 1),
                      },
                      {
                        projectId: 'demo-project-002',
                        displayName: 'Other',
                        environment: 'dev',
                        labels: {},
                        billingAccountId: ACCOUNT,
                      },
                    ];
                  },
                },
              },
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
              environments: {
                dev: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: 'soft_or_hard',
                },
                prod: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: 'soft_only',
                },
              },
              enforcement: {
                defaultProvider: options.provider ?? 'gcp-native-spend-cap',
                ...(options.native === null
                  ? {}
                  : {
                      nativeSpendCap: options.native ?? {
                        services: [GEMINI, RUN],
                        environments: ['dev'],
                      },
                    }),
                ...options.enforcement,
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
    const save = async (
      threshold = 500,
      capMode = 'HARD',
      project = PROJECT,
    ) => {
      const res = await request(server)
        .put(`${BASE}/projects/${project}/policy`)
        .set(AUTH)
        .send({
          monthlyThreshold: threshold,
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
    return { server, run, save, view, lift, google, now, logger };
  }

  const budgetsOf = (google: ReturnType<typeof createSimulatedSpendCapApi>) =>
    [...google.budgets.values()].map((b: any) => ({
      service: b.budgetFilter.services?.[0],
      amount: b.amount.specifiedAmount.units,
      state: b.spendCap?.outputState ?? 'alerts-only',
    }));
  const writes = (google: ReturnType<typeof createSimulatedSpendCapApi>) =>
    google.calls.filter(c =>
      ['budgets.create', 'budgets.patch'].includes(c.operation),
    );

  it('arms one cap of the full amount per service, and says enforced only then', async () => {
    const { run, save, view, google } = await start();
    await save();
    expect((await view()).hardCap).toMatchObject({ enforced: false });
    await run();
    expect(budgetsOf(google)).toEqual([
      { service: `services/${GEMINI}`, amount: '600', state: 'CONFIGURED' },
      { service: `services/${RUN}`, amount: '600', state: 'CONFIGURED' },
    ]);
    expect(await view()).toMatchObject({
      hardCap: { enforced: true },
      policy: { isCapped: false },
      cap: null,
    });
    // A second run changes nothing.
    await run();
    expect(writes(google)).toHaveLength(2);
  });

  it('records the service Google paused, and lifts it', async () => {
    const { run, save, view, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    expect(await view()).toMatchObject({
      policy: { isCapped: true },
      cap: { status: 'enforced', pausedServices: ['Gemini API'] },
    });
    const done = await lift();
    expect(done.status).toBe(200);
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'AWAITING_NEXT_PERIOD',
      'CONFIGURED',
    ]);
    await run();
    expect(await view()).toMatchObject({
      hardCap: { enforced: false, reason: 'lifted' },
      policy: { isCapped: false },
    });
    // Never armed again this month by itself; armed again by a higher amount.
    expect(writes(google)).toHaveLength(3);
    await save(600);
    await run();
    expect(budgetsOf(google)).toEqual([
      { service: `services/${GEMINI}`, amount: '720', state: 'CONFIGURED' },
      { service: `services/${RUN}`, amount: '720', state: 'CONFIGURED' },
    ]);
    expect((await view()).hardCap).toEqual({ enforced: true });
  });

  it('lifts a pause no run has seen yet', async () => {
    const { run, save, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, RUN, 700);
    expect((await lift()).status).toBe(200);
    expect(budgetsOf(google)[1].state).toBe('AWAITING_NEXT_PERIOD');
  });

  it('a lift that fails stays unconfirmed and is asked again', async () => {
    const { run, save, view, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    google.fail('budgets.patch');
    expect((await lift()).status).toBeGreaterThanOrEqual(400);
    expect((await view()).cap.status).toBe('lift_unconfirmed');
    await knex('spend_caps').update({ next_attempt_at: null });
    await run();
    expect(budgetsOf(google)[0].state).toBe('AWAITING_NEXT_PERIOD');
    expect((await view()).policy.isCapped).toBe(false);
  });

  it('says a new month ended the cap, without a write', async () => {
    const { run, save, view, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    google.nextMonth();
    await run();
    expect(await view()).toMatchObject({
      hardCap: { enforced: true },
      policy: { isCapped: false },
    });
    expect(writes(google)).toHaveLength(2);
  });

  it('creates no second budget after a lost answer', async () => {
    const { run, save, view, google } = await start();
    await save();
    google.fail('budgets.create', { after: true });
    await run();
    expect((await view()).hardCap).toMatchObject({ enforced: false });
    await run();
    expect(budgetsOf(google)).toHaveLength(2);
    expect((await view()).hardCap).toEqual({ enforced: true });
  });

  it('two replicas create one budget per service', async () => {
    const google = createSimulatedSpendCapApi();
    const one = await start(google);
    const two = await start(google);
    await one.save();
    await Promise.all([one.run(), two.run()]);
    await one.run();
    expect(budgetsOf(google)).toHaveLength(2);
  });

  it('leaves a budget changed by hand until the policy is saved again', async () => {
    const { run, save, view, google } = await start();
    await save();
    await run();
    const [first] = [...google.budgets.values()];
    first.amount.specifiedAmount!.units = '50';
    google.budgets.delete([...google.budgets.keys()][1]);
    await run();
    await run();
    expect(writes(google)).toHaveLength(2);
    expect((await view()).hardCap).toEqual({
      enforced: false,
      reason: 'by_hand',
    });
    await save(500);
    await run();
    expect(budgetsOf(google).map(b => [b.amount, b.state])).toEqual([
      ['600', 'CONFIGURED'],
      ['600', 'CONFIGURED'],
    ]);
  });

  it.each([
    ['the policy becomes a soft cap', {}, 'SOFT', undefined],
    [
      'the project moves to an environment without hard caps',
      { environment: 'prod' },
      'HARD',
      'environment_changed',
    ],
    [
      'the project is excluded by label',
      { labels: { 'spend-cap-exempt': '' } },
      'HARD',
      'excluded',
    ],
  ])('disarms when %s, deleting nothing', async (_n, change, mode, reason) => {
    const { run, save, view, google, now } = await start();
    await save();
    await run();
    Object.assign(now, change);
    if (mode === 'SOFT') await save(500, 'SOFT');
    await run();
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'alerts-only',
      'alerts-only',
    ]);
    expect((await view()).hardCap?.reason).toBe(reason);
    expect(google.calls.map(c => c.operation)).not.toContain('budgets.delete');
  });

  it('changes nothing while the inventory or the Budgets API cannot be read', async () => {
    const { run, save, view, google, now } = await start();
    await save();
    await run();
    now.inventoryFails = true;
    await run();
    now.inventoryFails = false;
    google.fail('budgets.list');
    await run();
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'CONFIGURED',
      'CONFIGURED',
    ]);
    expect(writes(google)).toHaveLength(2);
    expect((await view()).hardCap).toMatchObject({
      enforced: false,
      reason: 'not_checked',
    });
  });

  it.each([
    ['shadow mode', { mode: 'shadow' }, 'shadow'],
    [
      'no allow-list',
      { native: { services: [GEMINI] } },
      'provider_unavailable',
    ],
    ['no section', { native: null }, 'provider_unavailable'],
    [
      'a project not listed',
      { native: { services: [GEMINI], projects: ['other-project'] } },
      'not_allowed',
    ],
    ['another provider', { provider: 'dry-run' }, 'no_billing_export'],
    [
      'a mistake in the section',
      { native: { services: ['nope'], environments: ['dev'] } },
      'configuration',
    ],
    [
      'an environment without hard caps',
      { environment: 'prod' },
      'environment_changed',
    ],
  ])('creates nothing with %s', async (_n, options, reason) => {
    const google = createSimulatedSpendCapApi();
    // The policy is saved where it is allowed; the project is what it is when the job runs.
    const { environment, ...rest } = options as Options;
    const app = await start(google, rest);
    await app.save();
    if (environment) app.now.environment = environment;
    await app.run();
    expect(writes(google)).toEqual([]);
    expect((await app.view()).hardCap).toEqual({ enforced: false, reason });
  });

  it('arms no more projects in one run than maxCapsPerRun', async () => {
    const { run, save, google } = await start(createSimulatedSpendCapApi(), {
      enforcement: { maxCapsPerRun: 1 },
    });
    await save();
    await save(500, 'HARD', 'demo-project-002');
    await run();
    expect(budgetsOf(google)).toHaveLength(2);
    await run();
    expect(budgetsOf(google)).toHaveLength(4);
  });

  it('disarms an allow-listed project that moves to an environment without hard caps', async () => {
    const { run, save, view, google, now } = await start(
      createSimulatedSpendCapApi(),
      { native: { services: [GEMINI], projects: [PROJECT] } },
    );
    await save();
    await run();
    now.environment = 'prod';
    await run();
    expect(budgetsOf(google)[0].state).toBe('alerts-only');
    expect((await view()).hardCap?.reason).toBe('environment_changed');
  });

  it.each([
    ['another provider is chosen', { provider: 'dry-run' }, 'alerts-only'],
    [
      'the section has a mistake',
      { native: { services: ['nope'], environments: ['dev'] } },
      'CONFIGURED',
    ],
  ])('after a restart where %s', async (_n, options, state) => {
    const google = createSimulatedSpendCapApi();
    const before = await start(google);
    await before.save();
    await before.run();
    const after = await start(google, options);
    await after.run();
    expect(budgetsOf(google).map(b => b.state)).toEqual([state, state]);
  });

  it('edits neither a paused cap nor, downwards, a lifted one', async () => {
    const { run, save, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    await save(600);
    await run();
    // Only the running service is amended.
    expect(budgetsOf(google).map(b => b.amount)).toEqual(['600', '720']);
    expect(writes(google)).toHaveLength(3);
    await lift();
    await save(400);
    await run();
    expect(budgetsOf(google).map(b => b.amount)).toEqual(['600', '480']);
  });

  it('a lift accepted and not yet applied is not confirmed', async () => {
    const { run, save, view, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    google.slow.lifts = true;
    expect((await lift()).status).toBeGreaterThanOrEqual(400);
    expect((await view()).cap.status).toBe('lift_unconfirmed');
  });

  it('a lift writes nothing but the lift', async () => {
    const { run, save, lift, google } = await start();
    await save();
    await run();
    await save(600);
    google.spend(PROJECT, GEMINI, 700);
    await lift();
    expect(writes(google).slice(2)).toEqual([
      expect.objectContaining({ updateMask: 'spendCap.inputState' }),
    ]);
  });

  it.each([
    ['the section is removed', { native: null }],
    ['the section has a mistake', { native: { services: ['nope'] } }],
    ['another provider is chosen', { provider: 'dry-run' }],
  ])('still lifts a pause after %s', async (_n, options) => {
    const google = createSimulatedSpendCapApi();
    const before = await start(google);
    await before.save();
    await before.run();
    google.spend(PROJECT, GEMINI, 700);
    await before.run();
    const after = await start(google, options);
    await after.run();
    expect((await after.lift()).status).toBe(200);
    expect(budgetsOf(google)[0].state).toBe('AWAITING_NEXT_PERIOD');
  });

  it('does not say enforced at an amount saved since the last run', async () => {
    const { run, save, view } = await start();
    await save();
    await run();
    await save(600);
    expect((await view()).hardCap).toEqual({
      enforced: false,
      reason: 'not_armed',
    });
  });
});
