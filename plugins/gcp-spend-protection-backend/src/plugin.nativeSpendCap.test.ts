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
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import {
  createGcpCoreService,
  createSimulatedBigQueryReader,
  createSimulatedProjectAccessResolver,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import request from 'supertest';
import { spendCapDisplayName } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { createNativeSpendCapProvider } from './enforcement/nativeSpendCap';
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
      'spend_state',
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
    noProjectNumber?: boolean;
    account?: string;
    /** Month-to-date gross cost of Gemini in the billing export; switches the export on. */
    gross?: number;
    /** The project is no longer in the inventory (which still lists others). */
    gone?: boolean;
    /** The inventory answers with no project at all. */
    emptyInventory?: boolean;
    /** Month-to-date net cost of the project in the billing export. */
    net?: number;
    currency?: string;
    permissions?: string[];
    /** gcp-core's access resolver, the catalog or the billing export answer nothing. */
    resolverFails?: boolean;
    catalogFails?: boolean;
    bigQueryFails?: boolean;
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
    const mails: string[] = [];
    const inventory = { reads: 0 };
    const bigQuery = createSimulatedBigQueryReader([
      {
        match: /gross_cost/,
        rows: () => [
          { project_id: PROJECT, service_id: GEMINI, gross_cost: now.gross },
        ],
      },
      {
        match: /month_to_date_net_cost/,
        rows: () =>
          now.net === undefined
            ? []
            : [
                {
                  project_id: PROJECT,
                  month_to_date_net_cost: now.net,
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
              projects: {
                value: {
                  id: 'test',
                  checkProjectAccess: projects.checkProjectAccess,
                  listUserProjects: async (...args: [string, string[]]) => {
                    if (now.resolverFails) throw new Error('directory down');
                    return projects.listUserProjects(...args);
                  },
                },
              },
              inventory: {
                value: {
                  id: 'test',
                  listProjects: async () => {
                    inventory.reads++;
                    if (now.inventoryFails) throw new Error('down');
                    const all = [
                      {
                        projectId: PROJECT,
                        displayName: 'Project',
                        environment: now.environment ?? 'dev',
                        labels: now.labels ?? {},
                        billingAccountId: now.account ?? ACCOUNT,
                        ...(now.noProjectNumber
                          ? {}
                          : { projectNumber: String(10 ** 11 + 1) }),
                      },
                      {
                        projectId: 'demo-project-002',
                        displayName: 'Other',
                        environment: 'dev',
                        labels: {},
                        billingAccountId: ACCOUNT,
                      },
                    ];
                    if (now.emptyInventory) return [];
                    return now.gone ? all.slice(1) : all;
                  },
                },
              },
              http: { value: google.http },
              clients: {
                value: {
                  ...core.clients,
                  bigQuery: {
                    query: async (q: never) => {
                      if (now.bigQueryFails) throw new Error('export down');
                      return bigQuery.query(q);
                    },
                  },
                },
              },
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
              currency: options.currency ?? 'EUR',
              notifications: { finopsRecipients: ['finops@example.com'] },
              ...(options.gross === undefined
                ? {}
                : {
                    billingExport: {
                      enabled: true,
                      bigqueryTable: 'demo-billing-project.billing.export_v1',
                    },
                  }),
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
        options.catalogFails
          ? createServiceFactory({
              service: catalogServiceRef,
              deps: {},
              factory: () =>
                new Proxy({} as never, {
                  get: (_t, p) =>
                    p === 'then'
                      ? undefined
                      : async () => {
                          throw new Error('catalog down');
                        },
                }),
            })
          : catalogServiceMock.factory({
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
                options.permissions ?? [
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
    const restore = () =>
      request(server)
        .post(`${BASE}/projects/${PROJECT}/restore-cap-amount`)
        .set(AUTH)
        .send({});
    return {
      server,
      run,
      save,
      view,
      lift,
      restore,
      google,
      now,
      logger,
      mails,
      inventory,
    };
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

  it('never takes a threshold budget, the plugin own or one made by hand, for a cap (#127)', async () => {
    const { run, save, view, lift, restore, google } = await start();
    const number = String(10 ** 11 + 1);
    const others = [`gcp-spend-protection ${PROJECT}`, 'Team budget'].map(
      (displayName, i) => ({
        name: `billingAccounts/${ACCOUNT}/budgets/threshold-${i}`,
        etag: `t${i}`,
        displayName,
        budgetFilter: {
          projects: [`projects/${number}`],
          calendarPeriod: 'MONTH',
          creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
        },
        amount: {
          specifiedAmount: { currencyCode: 'EUR', units: '500', nanos: 0 },
        },
        thresholdRules: [],
      }),
    );
    for (const b of others) {
      google.budgets.set(b.name, JSON.parse(JSON.stringify(b)));
    }
    const untouched = () =>
      expect(others.map(b => google.budgets.get(b.name))).toEqual(others);
    await save();
    await run();
    expect((await view()).hardCap).toEqual({ enforced: true });
    google.spend(PROJECT, GEMINI, 700);
    await run();
    expect((await view()).cap).toMatchObject({
      pausedServices: ['Gemini API'],
    });
    expect((await lift()).status).toBe(200);
    await restore();
    await save(500, 'SOFT');
    await run();
    untouched();
    expect((await view()).changedInGoogle ?? []).toEqual([]);
    expect(writes(google).filter(c => c.name?.includes('/threshold-'))).toEqual(
      [],
    );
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

  describe('a lift holds for its month, whatever happens in between', () => {
    type App = Awaited<ReturnType<typeof start>>;
    const BASE_OPTIONS: Options = {};
    /** What happens to the project between the lift and the next run, then goes back. */
    const EVENTS: Array<
      [string, Options, ((app: App) => Promise<void>) | undefined]
    > = [
      ['the policy soft then hard', {}, app => app.save(500, 'SOFT')],
      ['shadow mode and back', { mode: 'shadow' }, undefined],
      [
        'the allow-list and back',
        { native: { services: [GEMINI, RUN], environments: ['other'] } },
        undefined,
      ],
      [
        'the exclusion label and back',
        { labels: { 'spend-cap-exempt': '' } },
        undefined,
      ],
      ['the environment and back', { environment: 'prod' }, undefined],
      ['another provider and back', { provider: 'dry-run' }, undefined],
      ['a restart', {}, undefined],
    ];

    async function liftedThen(
      options: Options,
      action: ((app: App) => Promise<void>) | undefined,
      state: 'same month' | 'month after the cap' | 'raised' | 'next month',
    ) {
      const google = createSimulatedSpendCapApi();
      const first = await start(google, BASE_OPTIONS);
      await first.save();
      await first.run();
      google.spend(PROJECT, GEMINI, 700);
      await first.run();
      expect((await first.lift()).status).toBe(200);
      await first.run();
      if (state === 'month after the cap') {
        // The cap was of an earlier month; the lift is of this one.
        await knex('spend_caps').update({ period_key: '2000-01' });
      }
      const during = await start(google, options);
      await action?.(during);
      await during.run();
      if (state === 'next month') {
        google.nextMonth();
        google.spend(PROJECT, GEMINI, 700);
        await knex('spend_native_caps').update({ lift_period: '2000-01' });
      }
      const back = await start(google, BASE_OPTIONS);
      await back.save(state === 'raised' ? 600 : 500);
      await back.run();
      await back.run();
      const gemini = [...google.budgets.values()]
        .filter(
          (b: any) => b.spendCap && b.budgetFilter.services[0].endsWith(GEMINI),
        )
        .map((b: any) => [
          b.amount.specifiedAmount.units,
          b.spendCap.outputState,
        ]);
      return { gemini, view: await back.view() };
    }

    it.each(EVENTS)(
      '%s: not paused again in the month of the lift',
      async (_n, options, action) => {
        for (const state of ['same month', 'month after the cap'] as const) {
          await knex('spend_native_caps').del();
          await knex('spend_caps').del();
          await knex('spend_project_policies').del();
          const { gemini, view } = await liftedThen(options, action, state);
          expect(
            gemini.filter(([, s]) => s !== 'AWAITING_NEXT_PERIOD'),
          ).toEqual([]);
          expect(view.policy.isCapped).toBe(false);
        }
      },
    );

    it.each(EVENTS)(
      '%s: armed again once the amount is raised',
      async (_n, options, action) => {
        const { gemini } = await liftedThen(options, action, 'raised');
        expect(gemini).toEqual([['720', 'CONFIGURED']]);
      },
    );

    it.each(EVENTS)(
      '%s: armed again the next month',
      async (_n, options, action) => {
        const { gemini } = await liftedThen(options, action, 'next month');
        expect(gemini).toEqual([['600', 'ENFORCED']]);
      },
    );
  });

  it('a lift made in the Google console holds like one of the page', async () => {
    const { run, save, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    const budget: any = [...google.budgets.values()][0];
    budget.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
    await run();
    await save(500, 'SOFT');
    await run();
    await save();
    await run();
    expect(budgetsOf(google).filter(b => b.state === 'ENFORCED')).toEqual([]);
  });

  it('keeps an amount changed by hand, shows both, and restores on demand', async () => {
    const { run, save, view, restore, google } = await start();
    await save();
    await run();
    const [first] = [...google.budgets.values()];
    first.amount.specifiedAmount!.units = '50';
    google.budgets.delete([...google.budgets.keys()][1]);
    await run();
    await save(500);
    await run();
    expect(writes(google)).toHaveLength(2);
    expect(await view()).toMatchObject({
      hardCap: { enforced: false, reason: 'by_hand' },
      changedInGoogle: [
        { service: 'Cloud Run', amount: 600, googleAmount: null },
        { service: 'Gemini API', amount: 600, googleAmount: 50 },
      ],
    });
    expect((await restore()).status).toBe(200);
    expect(budgetsOf(google).map(b => [b.amount, b.state])).toEqual([
      ['600', 'CONFIGURED'],
      ['600', 'CONFIGURED'],
    ]);
    expect((await view()).hardCap).toEqual({ enforced: true });
  });

  it('a save that changes the amount replaces the hand-made one', async () => {
    const { run, save, google } = await start();
    await save();
    await run();
    [...google.budgets.values()][0].amount.specifiedAmount!.units = '50';
    await run();
    await save(600);
    await run();
    expect(budgetsOf(google).map(b => b.amount)).toEqual(['720', '720']);
  });

  it.each([
    ['soft', undefined],
    ['shadow mode', { mode: 'shadow' }],
  ])(
    'disarms a budget changed by hand when the policy is %s',
    async (_n, options) => {
      const google = createSimulatedSpendCapApi();
      const app = await start(google);
      await app.save();
      await app.run();
      [...google.budgets.values()][0].amount.specifiedAmount!.units = '50';
      await app.run();
      const after = await start(google, options);
      if (!options) await after.save(500, 'SOFT');
      await after.run();
      expect(budgetsOf(google).map(b => b.state)).toEqual([
        'alerts-only',
        'alerts-only',
      ]);
      expect((await after.view()).armedAtGoogle).toBeUndefined();
    },
  );

  it('does not read a missing project number as a change by hand', async () => {
    const { run, save, view, google, now } = await start();
    await save();
    await run();
    now.noProjectNumber = true;
    await run();
    expect((await view()).hardCap).toEqual({ enforced: true });
    expect(writes(google)).toHaveLength(2);
  });

  it('says a cap is still armed until it is proven disarmed, and tells FinOps once', async () => {
    const { run, save, view, google, mails } = await start();
    await save();
    await run();
    await save(500, 'SOFT');
    // Before any run.
    expect((await view()).armedAtGoogle).toEqual(['Cloud Run', 'Gemini API']);
    google.fail('budgets.patch', { times: 4 });
    await run();
    await run();
    expect((await view()).armedAtGoogle).toEqual(['Cloud Run', 'Gemini API']);
    expect(mails.filter(m => /still armed at Google/.test(m))).toHaveLength(1);
    expect(
      await knex('spend_audit_log').where('action', 'cap.native.still_armed'),
    ).toHaveLength(1);
    await run();
    expect((await view()).armedAtGoogle).toBeUndefined();
  });

  it('a service that cannot be armed hides no pause, and the pause is mailed once', async () => {
    const { run, save, view, google, mails } = await start();
    google.broken.add(RUN);
    await save();
    // Paused at creation, in the very run where the other service fails.
    google.spend(PROJECT, GEMINI, 700);
    await run();
    expect(await view()).toMatchObject({
      policy: { isCapped: true },
      cap: { status: 'enforced', pausedServices: ['Gemini API'] },
    });
    await run();
    expect(mails.filter(m => /Gemini API paused/.test(m))).toHaveLength(1);
  });

  it('creates no second budget while a lost creation is not listed yet', async () => {
    const { run, save, view, google } = await start(
      createSimulatedSpendCapApi(),
      { native: { services: [GEMINI], environments: ['dev'] } },
    );
    await save();
    google.fail('budgets.create', { after: true });
    await run();
    const [late] = google.budgets.keys();
    google.unlisted.add(late);
    await run();
    await run();
    expect(google.budgets.size).toBe(1);
    google.unlisted.clear();
    await run();
    expect(google.budgets.size).toBe(1);
    expect((await view()).hardCap).toEqual({ enforced: true });
  });

  it('disarms the one that shows up after a second was created', async () => {
    const { run, save, google } = await start(createSimulatedSpendCapApi(), {
      native: { services: [GEMINI], environments: ['dev'] },
    });
    await save();
    google.fail('budgets.create', { after: true });
    await run();
    const [late] = google.budgets.keys();
    google.unlisted.add(late);
    for (let i = 0; i < 4; i++) await run();
    expect(google.budgets.size).toBe(2);
    google.unlisted.clear();
    await run();
    await run();
    expect(
      budgetsOf(google)
        .map(b => b.state)
        .sort(),
    ).toEqual(['CONFIGURED', 'alerts-only']);
  });

  it('a project whose creations fail leaves maxCapsPerRun to the others', async () => {
    const { run, save, google } = await start(createSimulatedSpendCapApi(), {
      enforcement: { maxCapsPerRun: 1 },
    });
    google.refused.add(PROJECT);
    await save();
    await save(500, 'HARD', 'demo-project-002');
    await run();
    expect(budgetsOf(google)).toHaveLength(2);
  });

  it('moves the caps to the new billing account, disarming the old ones', async () => {
    const { run, save, google, now } = await start();
    await save();
    await run();
    now.account = '111111-111111-111111';
    await run();
    expect(
      [...google.budgets.values()].map((b: any) => [
        b.name.split('/')[1],
        !!b.spendCap,
      ]),
    ).toEqual([
      [ACCOUNT, false],
      [ACCOUNT, false],
      ['111111-111111-111111', true],
      ['111111-111111-111111', true],
    ]);
  });

  it('never arms below what was asked, nor at zero', async () => {
    const { run, save, google } = await start();
    await save(0.0025);
    await run();
    expect(budgetsOf(google).map(b => b.amount)).toEqual(['1', '1']);
    await save(500.001);
    await run();
    const amount: any = [...google.budgets.values()][0].amount;
    expect(amount.specifiedAmount).toMatchObject({
      units: '600',
      nanos: 10_000_000,
    });
  });

  it('reads the inventory once per run', async () => {
    const { run, save, inventory } = await start();
    await save();
    await save(500, 'HARD', 'demo-project-002');
    await run();
    inventory.reads = 0;
    await run();
    expect(inventory.reads).toBe(1);
  });

  it('gives the gross cost of a service, to warn of an immediate pause', async () => {
    const { run, save, view } = await start(createSimulatedSpendCapApi(), {
      gross: 650,
    });
    await save();
    await run();
    expect((await view()).serviceGross).toEqual([
      { service: 'Gemini API', gross: 650 },
    ]);
  });

  it('holds the project after a lift of a cap of another provider', async () => {
    const { run, save, google } = await start();
    await save();
    const now = new Date();
    await knex('spend_caps').insert({
      id: 'other',
      project_id: PROJECT,
      period_key: now.toISOString().slice(0, 7),
      cap_amount: 600,
      monthly_threshold: 500,
      margin_pct: 20,
      current_spend: 700,
      currency: 'EUR',
      provider: 'webhook',
      status: 'lifted',
      shadow: false,
      attempts: 1,
      created_at: now,
      updated_at: now,
      lifted_at: now,
    });
    await run();
    expect(writes(google)).toEqual([]);
  });

  it.each(['the page', 'the Google console'])(
    'holds a lift made on %s with no run before the policy goes soft and back',
    async where => {
      const { run, save, lift, google } = await start();
      await save();
      await run();
      google.spend(PROJECT, GEMINI, 700);
      await run();
      const inConsole = () => {
        const budget: any = [...google.budgets.values()][0];
        budget.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
        return Promise.resolve({ status: 200 });
      };
      const done = await (where === 'the page' ? lift() : inConsole());
      expect(done.status).toBe(200);
      await save(500, 'SOFT');
      await run();
      await save();
      await run();
      expect(budgetsOf(google).filter(b => b.state === 'ENFORCED')).toEqual([]);
    },
  );

  it('a month Google ended by itself is no lift', async () => {
    const { run, save, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    google.nextMonth();
    await run();
    const [record] = await knex('spend_caps');
    expect([record.status, record.lifted_at]).toEqual(['lifted', null]);
  });

  it('a lift waits for the run that arms the project', async () => {
    const { run, save, lift, google } = await start();
    await save();
    const gate = google.hold('budgets.create');
    const running = run();
    await gate.reached;
    const answer = await lift();
    gate.release();
    await running;
    expect([answer.status, answer.body.error.code]).toEqual([409, 'CAP_BUSY']);
  });

  it('amends a cap while the inventory gives no project number', async () => {
    const { run, save, google, now } = await start();
    await save();
    await run();
    now.noProjectNumber = true;
    await save(600);
    await run();
    expect(budgetsOf(google).map(b => b.amount)).toEqual(['720', '720']);
  });

  it('cannot judge an unlisted budget without the project number', async () => {
    const { run, save, view, google, now } = await start();
    await save();
    await run();
    now.noProjectNumber = true;
    for (const name of google.budgets.keys()) google.unlisted.add(name);
    await run();
    expect((await view()).changedInGoogle).toBeUndefined();
  });

  it('asks a project always refused once a day, its first refusals audited', async () => {
    const { run, save, google } = await start();
    google.refused.add(PROJECT);
    await save();
    for (let i = 0; i < 5; i++) await run();
    const creates = () =>
      google.calls.filter(c => c.operation === 'budgets.create').length;
    expect(creates()).toBe(2);
    // The first refusal of each service has its row.
    expect(
      await knex('spend_audit_log').where('action', 'cap.native.arm'),
    ).toHaveLength(2);
    // A day later, and once the right is granted.
    await knex('spend_native_caps').update({
      updated_at: new Date(Date.now() - 25 * 3_600_000),
    });
    await knex('spend_project_policies').update({
      updated_at: new Date(Date.now() - 26 * 3_600_000),
    });
    await run();
    expect(creates()).toBe(4);
    google.refused.clear();
    await save();
    await run();
    expect(budgetsOf(google)).toHaveLength(2);
  });

  describe('months are billing months: midnight US Pacific time', () => {
    const at = (instant: string) => jest.setSystemTime(new Date(instant));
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
    });
    afterEach(() => jest.useRealTimers());

    it.each([
      // Lifted during the month, evening of the last day, next month: UTC instants.
      [
        'summer',
        '2026-06-20T12:00:00Z',
        '2026-07-01T03:00:00Z',
        '2026-07-01T09:00:00Z',
      ],
      [
        'winter',
        '2026-11-20T12:00:00Z',
        '2026-12-01T03:00:00Z',
        '2026-12-01T09:00:00Z',
      ],
    ])(
      'in %s, a lift neither ends early nor holds the next month',
      async (_n, during, lastEvening, nextMonth) => {
        for (const liftedAt of [during, lastEvening]) {
          await knex('spend_native_caps').del();
          await knex('spend_caps').del();
          await knex('spend_project_policies').del();
          at(during);
          const { run, save, lift, google } = await start();
          await save();
          await run();
          google.spend(PROJECT, GEMINI, 700);
          await run();
          at(liftedAt);
          expect((await lift()).status).toBe(200);
          // Still the month of the lift, past midnight UTC: nothing pauses it again.
          at(lastEvening);
          await run();
          await save(500, 'SOFT');
          await run();
          await save();
          await run();
          const gemini = () =>
            [...google.budgets.values()]
              .filter(
                (b: any) =>
                  b.spendCap && b.budgetFilter.services[0].endsWith(GEMINI),
              )
              .map((b: any) => b.spendCap.outputState);
          expect(gemini()).not.toContain('ENFORCED');
          expect(gemini()).not.toContain('CONFIGURED');
          // The next month has its cap.
          at(nextMonth);
          google.nextMonth();
          await run();
          expect(gemini()).toEqual(['CONFIGURED']);
        }
      },
    );
  });

  const raisedByHand = async () => {
    const app = await start();
    await app.save();
    await app.run();
    const budget: any = [...app.google.budgets.values()][0];
    budget.amount.specifiedAmount.units = '2000';
    await app.run();
    app.google.spend(PROJECT, GEMINI, 2100);
    await app.run();
    return app;
  };

  it.each(['the page', 'the Google console'])(
    'holds up to the amount in force at Google, raised by hand (lifted on %s)',
    async where => {
      const { run, save, lift, google } = await raisedByHand();
      if (where === 'the page') await lift();
      else {
        const budget: any = [...google.budgets.values()][0];
        budget.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
      }
      await run();
      const gemini = () =>
        [...google.budgets.values()]
          .filter((b: any) => b.budgetFilter.services[0].endsWith(GEMINI))
          .map((b: any) => [
            b.amount.specifiedAmount.units,
            b.spendCap?.outputState ?? 'alerts-only',
          ]);
      await save(600);
      await run();
      await save(600, 'SOFT');
      await run();
      await save(600);
      await run();
      expect(gemini().map(([, state]) => state)).toEqual(['alerts-only']);
      // Above what was in force: a cap again.
      await save(2000);
      await run();
      expect(gemini()).toContainEqual(['2400', 'CONFIGURED']);
    },
  );

  /** Two armed budgets of one service: a creation listed late, both paused before any run saw them. */
  const twoPaused = async () => {
    const app = await start(createSimulatedSpendCapApi(), {
      native: { services: [GEMINI], environments: ['dev'] },
    });
    await app.save();
    app.google.fail('budgets.create', { after: true });
    await app.run();
    const [late] = app.google.budgets.keys();
    app.google.unlisted.add(late);
    for (let i = 0; i < 3; i++) await app.run();
    app.google.unlisted.clear();
    app.google.spend(PROJECT, GEMINI, 700);
    return app;
  };

  it('a lift frees every budget of the plugin that pauses the service', async () => {
    const { lift, run, view, google } = await twoPaused();
    expect((await lift()).status).toBe(200);
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'AWAITING_NEXT_PERIOD',
      'AWAITING_NEXT_PERIOD',
    ]);
    await run();
    expect((await view()).policy.isCapped).toBe(false);
  });

  it('does not say lifted while one of its budgets still pauses', async () => {
    const { lift, view, google } = await twoPaused();
    google.fail('budgets.patch');
    const answer = await lift();
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect((await view()).cap.status).toBe('lift_unconfirmed');
  });

  it('says a second budget that pauses, and records the cap', async () => {
    const { run, view, mails } = await twoPaused();
    await run();
    expect((await view()).policy.isCapped).toBe(true);
    expect(mails.some(m => /Gemini API.*paused/.test(m))).toBe(true);
    // Two budgets of one service: the service is named once.
    expect(mails.filter(m => /Gemini API, Gemini API/.test(m))).toEqual([]);
  });

  it('after one service is lifted, says the other is still armed', async () => {
    const { run, save, view, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    await lift();
    expect((await view()).armedAtGoogle).toEqual(['Cloud Run']);
    expect((await view()).hardCap).toMatchObject({ enforced: false });
    await run();
    expect((await view()).armedAtGoogle).toEqual(['Cloud Run']);
  });

  // #149: the card of the cap that acted names what stays armed beside it, and nothing else.
  it('names, with the cap in force, only the other services still armed', async () => {
    const { run, save, view, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    expect((await view()).cap).toMatchObject({
      pausedServices: ['Gemini API'],
      armedServices: ['Cloud Run'],
    });
    expect((await view()).cap).not.toHaveProperty('outcome');
    const other = () =>
      knex('spend_native_caps').whereNot('output_state', 'ENFORCED');
    for (const gone of [
      { state: 'disarmed' },
      { state: 'armed', output_state: null },
    ]) {
      await other().update(gone);
      expect((await view()).cap).not.toHaveProperty('armedServices');
      await knex('spend_native_caps')
        .whereNot('output_state', 'ENFORCED')
        .orWhereNull('output_state')
        .update({ state: 'armed', output_state: 'CONFIGURED' });
    }
    await knex('spend_caps').update({ provider: 'webhook' });
    expect((await view()).cap).not.toHaveProperty('armedServices');
  });

  it('disarms a project gone from the inventory, and tells until it is', async () => {
    const { run, save, google, now, mails } = await start();
    await save();
    await run();
    now.gone = true;
    google.fail('budgets.patch', { times: 2 });
    await run();
    expect(mails.filter(m => /still armed at Google/.test(m))).toHaveLength(1);
    await run();
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'alerts-only',
      'alerts-only',
    ]);
  });

  it('switches nothing off with a lift when nothing is paused', async () => {
    const { run, save, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    expect((await lift()).status).toBe(200);
    // A new month, and the lift asked again.
    google.nextMonth();
    await knex('spend_native_caps').update({ lift_period: '2000-01' });
    await run();
    expect((await lift()).status).toBe(200);
    await run();
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'CONFIGURED',
      'CONFIGURED',
    ]);
  });

  it('switches nothing off with a lift after Google ended the month by itself', async () => {
    const { run, save, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    google.nextMonth();
    expect((await lift()).status).toBe(200);
    await run();
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'CONFIGURED',
      'CONFIGURED',
    ]);
  });

  it('never patches a paused budget to disarm it', async () => {
    const { run, save, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    const [paused] = google.budgets.keys();
    await save(500, 'SOFT');
    await run();
    expect(
      google.calls.filter(
        c => c.operation === 'budgets.patch' && c.name === paused,
      ),
    ).toEqual([]);
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'ENFORCED',
      'alerts-only',
    ]);
  });

  it('a lost answer to an amend is not read as a change by hand', async () => {
    const { run, save, view, google } = await start();
    await save();
    await run();
    await save(600);
    google.fail('budgets.patch', { after: true });
    await run();
    await run();
    expect((await view()).changedInGoogle).toBeUndefined();
    expect((await view()).hardCap).toEqual({ enforced: true });
  });

  it('a lost amend followed by a save back is no change by hand', async () => {
    const { run, save, view, google } = await start();
    await save();
    await run();
    await save(600);
    google.fail('budgets.patch', { after: true });
    await run();
    await save(500);
    await run();
    await run();
    expect((await view()).changedInGoogle).toBeUndefined();
    expect(budgetsOf(google).map(b => b.amount)).toEqual(['600', '600']);
  });

  it('disarms a raised cap when the amount goes back to the lifted one', async () => {
    const { run, save, lift, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    await lift();
    await save(600);
    await run();
    expect(budgetsOf(google)[0]).toMatchObject({
      amount: '720',
      state: 'CONFIGURED',
    });
    await save(500);
    await run();
    expect(budgetsOf(google)[0].state).toBe('alerts-only');
  });

  it('a lower save right after a console lift arms nothing again', async () => {
    const { run, save, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    const budget: any = [...google.budgets.values()][0];
    budget.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
    await save(400);
    await run();
    expect(budgetsOf(google)[0].state).toBe('AWAITING_NEXT_PERIOD');
  });

  it('records and mails a pause of a second budget alone', async () => {
    const app = await start(createSimulatedSpendCapApi(), {
      native: { services: [GEMINI], environments: ['dev'] },
    });
    await app.save();
    app.google.fail('budgets.create', { after: true });
    await app.run();
    const [late] = app.google.budgets.keys();
    app.google.unlisted.add(late);
    for (let i = 0; i < 3; i++) await app.run();
    app.google.unlisted.clear();
    // The one the plugin holds is raised by hand: only the late one pauses.
    const held: any = [...app.google.budgets.values()][1];
    held.amount.specifiedAmount.units = '2000';
    app.google.spend(PROJECT, GEMINI, 700);
    await app.run();
    expect((await app.view()).policy.isCapped).toBe(true);
    expect(app.mails.filter(m => /Gemini API paused/.test(m))).toHaveLength(1);
    await app.run();
    expect(app.mails.filter(m => /Gemini API paused/.test(m))).toHaveLength(1);
  });

  it('reads an inventory that lists nothing as not read', async () => {
    const { run, save, google, now } = await start();
    await save();
    await run();
    now.emptyInventory = true;
    await run();
    expect(budgetsOf(google).map(b => b.state)).toEqual([
      'CONFIGURED',
      'CONFIGURED',
    ]);
  });

  it('leaves the cap of another provider as it is', async () => {
    const { run, save } = await start();
    await save();
    const now = new Date();
    await knex('spend_caps').insert({
      id: 'other',
      project_id: PROJECT,
      period_key: now.toISOString().slice(0, 7),
      cap_amount: 600,
      monthly_threshold: 500,
      margin_pct: 20,
      current_spend: 700,
      currency: 'EUR',
      provider: 'webhook',
      status: 'enforced',
      shadow: false,
      attempts: 1,
      created_at: now,
      updated_at: now,
    });
    await run();
    await run();
    expect(await knex('spend_caps').select('provider', 'status')).toEqual([
      { provider: 'webhook', status: 'enforced' },
    ]);
  });

  it('a reading too old says nothing', async () => {
    const { run, save, view } = await start();
    await save();
    await run();
    const row = await knex('spend_state')
      .where('key', 'enforcement.native')
      .first();
    await knex('spend_state')
      .where('key', 'enforcement.native')
      .update({
        value_json: JSON.stringify({
          ...row.value_json,
          checkedAt: new Date(Date.now() - 48 * 3_600_000).toISOString(),
        }),
      });
    expect((await view()).hardCap).toEqual({
      enforced: false,
      reason: 'not_checked',
    });
  });

  it('calls no provider at a crossing of the project total', async () => {
    const { run, save } = await start(createSimulatedSpendCapApi(), {
      gross: 0,
      net: 900,
    });
    await save();
    await run();
    expect(await knex('spend_caps')).toEqual([]);
  });

  it('arms whole units for a currency without decimals', async () => {
    const { run, save, google } = await start(createSimulatedSpendCapApi(), {
      currency: 'JPY',
    });
    await save(500.4);
    await run();
    expect(
      [...google.budgets.values()].map((b: any) => b.amount.specifiedAmount)[0],
    ).toEqual({ currencyCode: 'JPY', units: '601', nanos: 0 });
  });

  it('says when an immediate pause cannot be told', async () => {
    const without = await start();
    await without.save();
    await without.run();
    expect((await without.view()).grossUnchecked).toBe(true);
    const withExport = await start(createSimulatedSpendCapApi(), { gross: 1 });
    await withExport.run();
    expect((await withExport.view()).grossUnchecked).toBeUndefined();
  });

  const FINOPS = [
    'gcp.spend.project.read',
    'gcp.spend.project.configure',
    'gcp.spend.admin.manage',
  ];
  const paused = async () => {
    const google = createSimulatedSpendCapApi();
    const app = await start(google);
    await app.save();
    await app.run();
    google.spend(PROJECT, GEMINI, 700);
    await app.run();
    return google;
  };

  it.each([
    ['the inventory is down', { inventoryFails: true }],
    ['the inventory is empty', { emptyInventory: true }],
    ['the inventory has lost the project', { gone: true }],
    ['the access resolver is down', { resolverFails: true }],
    ['the catalog is down', { catalogFails: true }],
    ['the billing export is down', { bigQueryFails: true, gross: 1 }],
    [
      'everything read is down',
      {
        inventoryFails: true,
        resolverFails: true,
        catalogFails: true,
        bigQueryFails: true,
      },
    ],
  ])('FinOps lifts while %s', async (_n, down) => {
    const google = await paused();
    const app = await start(google, { permissions: FINOPS, ...down });
    const answer = await app.lift();
    expect(answer.status).toBe(200);
    expect(budgetsOf(google)[0].state).toBe('AWAITING_NEXT_PERIOD');
  });

  it.each([
    ['the billing export is down', { bigQueryFails: true, gross: 1 }],
    ['the catalog is down', { catalogFails: true }],
  ])('an owner lifts while %s, or is told why not', async (_n, down) => {
    const google = await paused();
    const app = await start(google, down);
    const answer = await app.lift();
    // Without the catalog nobody can say who the owner is.
    expect(answer.status === 200 || 'catalogFails' in down).toBe(true);
  });

  const audits = async (action: string) =>
    (await knex('spend_audit_log').where('action', action).orderBy('id')).map(
      r => r.action,
    );

  /** A lift in November, the pause seen or not, and a run after midnight Pacific before Google reset the month. */
  describe.each(['the page', 'the console, seen', 'the console, not seen yet'])(
    'a November lift on %s and a late reset',
    where => {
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
      });
      afterEach(() => jest.useRealTimers());

      it.each(['Google resets after our run', 'Google resets before our run'])(
        'never holds December: %s',
        async order => {
          jest.setSystemTime(new Date('2026-12-01T05:00:00Z'));
          const { run, save, lift, google } = await start();
          await save();
          await run();
          google.spend(PROJECT, GEMINI, 700);
          await run();
          const inConsole = async () => {
            const budget: any = [...google.budgets.values()][0];
            budget.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
            if (where === 'the console, seen') await run();
            return { status: 200 };
          };
          const done = await (where === 'the page' ? lift() : inConsole());
          expect(done.status).toBe(200);
          // 09:00 UTC is December in Pacific time.
          jest.setSystemTime(new Date('2026-12-01T09:00:00Z'));
          if (order === 'Google resets after our run') {
            await run();
            jest.setSystemTime(new Date('2026-12-01T15:00:00Z'));
            await run();
          }
          google.nextMonth();
          await run();
          await save(500, 'SOFT');
          await run();
          await save();
          await run();
          expect(budgetsOf(google).map(b => b.state)).toEqual(
            expect.arrayContaining(['CONFIGURED']),
          );
          expect(
            [...google.budgets.values()].filter(
              (b: any) =>
                b.spendCap && b.budgetFilter.services[0].endsWith(GEMINI),
            ),
          ).toHaveLength(1);
          // No cap record says it was lifted in December either.
          for (const record of await knex('spend_caps')) {
            expect(record.lifted_at?.toISOString() ?? '').not.toContain(
              '2026-12-01T09',
            );
            expect(record.lifted_at?.toISOString() ?? '').not.toContain(
              '2026-12-01T15',
            );
          }
          // November's, or none at all when Google reset before the plugin saw the lift.
          expect([null, '2026-11']).toContain(
            (await knex('spend_native_caps').where('service_id', GEMINI))[0]
              .lift_period,
          );
        },
      );
    },
  );

  it('records a console lift once, and the next one of a new pause', async () => {
    const { run, save, google } = await start();
    await save();
    await run();
    const inConsole = async () => {
      google.spend(PROJECT, GEMINI, 700);
      await run();
      const budget: any = [...google.budgets.values()][0];
      budget.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
      await run();
      await run();
    };
    await inConsole();
    expect(await audits('cap.native.lifted_in_google')).toHaveLength(1);
    google.nextMonth();
    // As a month later: the hold is over.
    await knex('spend_native_caps').update({ lift_period: '2000-01' });
    await run();
    await inConsole();
    expect(await audits('cap.native.lifted_in_google')).toHaveLength(2);
  });

  it('a lift asked in December of a pause still standing holds December', async () => {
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
    try {
      jest.setSystemTime(new Date('2026-12-01T05:00:00Z'));
      const { run, save, lift, google } = await start();
      await save();
      await run();
      google.spend(PROJECT, GEMINI, 700);
      await run();
      jest.setSystemTime(new Date('2026-12-01T09:00:00Z'));
      // The read before the lift fails: the last one the plugin has is November's.
      google.fail('budgets.list');
      expect((await lift()).status).toBe(200);
      await run();
      expect(
        (await knex('spend_native_caps').where('service_id', GEMINI))[0]
          .lift_period,
      ).toBe('2026-12');
    } finally {
      jest.useRealTimers();
    }
  });

  it('records the lift of a pause that followed a lifted one with no run between', async () => {
    const { run, save, google } = await start();
    await save();
    await run();
    google.spend(PROJECT, GEMINI, 700);
    await run();
    const budget: any = [...google.budgets.values()][0];
    budget.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
    await run();
    // Google ends the month and pauses again before the plugin looks.
    google.nextMonth();
    google.spend(PROJECT, GEMINI, 700);
    await knex('spend_native_caps').update({ lift_period: '2000-01' });
    await run();
    budget.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
    [...google.budgets.values()].forEach((b: any) => {
      if (b.name === budget.name) {
        b.spendCap.outputState = 'AWAITING_NEXT_PERIOD';
      }
    });
    await run();
    expect(await audits('cap.native.lifted_in_google')).toHaveLength(2);
  });

  it('writes a row for every arming and disarming beside a refusal', async () => {
    const { run, save, google } = await start();
    google.broken.add(RUN);
    await save();
    await run();
    // Armed beside the refused one.
    expect(await audits('cap.native.arm')).toHaveLength(2);
    const retry = () =>
      knex('spend_native_caps')
        .where('service_id', RUN)
        .update({ updated_at: new Date(Date.now() - 25 * 3_600_000) });
    const older = () =>
      knex('spend_project_policies').update({
        updated_at: new Date(Date.now() - 48 * 3_600_000),
      });
    await older();
    await retry();
    await run();
    // The same refusal again: silent.
    expect(await audits('cap.native.arm')).toHaveLength(2);
    // The same refusal of another amount is not identical.
    await save(600);
    await run();
    expect(await audits('cap.native.arm')).toHaveLength(3);
    await save();
    await retry();
    await older();
    await run();
    // Another refusal is not a repeat of it.
    google.brokenAs.code = 'INVALID_REQUEST';
    await retry();
    await run();
    expect(await audits('cap.native.arm')).toHaveLength(5);
    google.broken.clear();
    await retry();
    await run();
    // Armed at last: written.
    expect(await audits('cap.native.arm')).toHaveLength(6);
    await save(500, 'SOFT');
    await run();
    expect(await audits('cap.native.disarm')).toHaveLength(2);
    await save();
    await run();
    expect(await audits('cap.native.arm')).toHaveLength(8);
  });

  it('arms no Google cap on a project whose workload stop is not settled (#148)', async () => {
    const t = await start();
    await t.save();
    await knex('spend_caps').insert({
      id: 'unsettled',
      lift_attempts: 5,
      project_id: PROJECT,
      period_key: '2026-01',
      cap_amount: 600,
      monthly_threshold: 500,
      margin_pct: 20,
      current_spend: 700,
      currency: 'EUR',
      provider: 'reversible-workload-stop',
      status: 'enforced',
      shadow: false,
      attempts: 1,
      created_at: new Date(),
      updated_at: new Date(),
      lift_requested_at: new Date(),
    });
    await t.run();
    expect([...t.google.budgets.values()]).toEqual([]);
    // The restore of amounts changed by hand creates nothing either.
    await t.restore();
    expect([...t.google.budgets.values()]).toEqual([]);
    await knex('spend_caps').del();
    await t.run();
    expect([...t.google.budgets.values()]).not.toEqual([]);
  });

  it.each([
    ['no lift of it was asked', { lift_requested_at: null }],
    ['it is lifted', { status: 'lifted', lifted_at: new Date('2026-01-20') }],
    ['the lift under way is of another provider', { provider: 'custom-test' }],
  ])('arms them when %s', async (_n, over) => {
    const t = await start();
    await t.save();
    await knex('spend_caps').insert({
      id: 'settled',
      lift_attempts: 5,
      project_id: PROJECT,
      period_key: '2026-01',
      cap_amount: 600,
      monthly_threshold: 500,
      margin_pct: 20,
      current_spend: 700,
      currency: 'EUR',
      provider: 'reversible-workload-stop',
      status: 'enforced',
      shadow: false,
      attempts: 1,
      created_at: new Date(),
      updated_at: new Date(),
      lift_requested_at: new Date(),
      ...over,
    });
    // By the restore of amounts as by the job.
    await t.restore();
    expect([...t.google.budgets.values()]).not.toEqual([]);
    for (const table of ['spend_native_caps']) await knex(table).del();
    t.google.budgets.clear();
    await t.run();
    expect([...t.google.budgets.values()]).not.toEqual([]);
  });
});

describe('the lift of the provider', () => {
  it.each([
    [
      'the inventory gives no account',
      async (): Promise<string | undefined> => undefined,
      async (): Promise<number> => 600,
    ],
    [
      'the inventory and the policy cannot be read',
      async (): Promise<string> => {
        throw new Error('down');
      },
      async (): Promise<number> => {
        throw new Error('down');
      },
    ],
  ])(
    'frees a late budget from the account of the record when %s',
    async (_n, account, capAmount) => {
      const paused = {
        name: 'billingAccounts/a/budgets/late',
        displayName: spendCapDisplayName('install', GEMINI, PROJECT),
        spendCap: { outputState: 'ENFORCED' } as { outputState: string },
        amount: { specifiedAmount: { currencyCode: 'EUR', units: '600' } },
      };
      const asked: string[] = [];
      const provider = createNativeSpendCapProvider({
        budgets: {
          listForScope: async (id: string) => {
            asked.push(id);
            return id === ACCOUNT ? [paused] : [];
          },
          get: async () => paused,
          patch: async () => {
            paused.spendCap = { outputState: 'AWAITING_NEXT_PERIOD' };
          },
        } as any,
        records: {
          list: async () => [
            {
              projectId: PROJECT,
              serviceId: GEMINI,
              billingAccountId: ACCOUNT,
              budgetName: null,
              amount: 600,
            } as any,
          ],
          save: jest.fn(),
        },
        capAmount,
        installation: async () => 'install',
        account,
        now: () => new Date(),
      });
      const result = await provider.liftCap(PROJECT, OWNER, {
        capId: 'c',
        signal: new AbortController().signal,
      });
      expect(result.status).toBe('lifted');
      expect(asked).toEqual([ACCOUNT]);
      expect(paused.spendCap.outputState).toBe('AWAITING_NEXT_PERIOD');
    },
  );

  it('frees a budget of the marker that no record names', async () => {
    const paused = (name: string) => ({
      name,
      displayName: spendCapDisplayName('install', GEMINI, PROJECT),
      spendCap: { outputState: 'ENFORCED' } as { outputState: string },
      amount: { specifiedAmount: { currencyCode: 'EUR', units: '600' } },
    });
    const budgets = [paused('billingAccounts/a/budgets/late')];
    const provider = createNativeSpendCapProvider({
      budgets: {
        listForScope: async () => budgets,
        get: async (name: string) => budgets.find(b => b.name === name),
        patch: async () => {
          budgets[0].spendCap = { outputState: 'AWAITING_NEXT_PERIOD' };
        },
      } as any,
      records: { list: async () => [], save: jest.fn() },
      capAmount: async () => 600,
      installation: async () => 'install',
      account: async () => ACCOUNT,
      now: () => new Date(),
    });
    const result = await provider.liftCap(PROJECT, OWNER, {
      capId: 'c',
      signal: new AbortController().signal,
    });
    expect(result.status).toBe('lifted');
    expect(budgets[0].spendCap.outputState).toBe('AWAITING_NEXT_PERIOD');
  });

  it('asks nothing of Google once its deadline passed', async () => {
    const patch = jest.fn();
    const provider = createNativeSpendCapProvider({
      budgets: { patch, get: jest.fn(), listForScope: async () => [] } as any,
      records: {
        list: async () => [
          {
            projectId: PROJECT,
            serviceId: GEMINI,
            billingAccountId: ACCOUNT,
            budgetName: 'billingAccounts/a/budgets/b',
          } as any,
        ],
        save: jest.fn(),
      },
      capAmount: async () => 600,
      installation: async () => 'install',
      account: async () => ACCOUNT,
      now: () => new Date(),
    });
    const abort = new AbortController();
    abort.abort();
    const result = await provider.liftCap(PROJECT, OWNER, {
      capId: 'c',
      signal: abort.signal,
    });
    expect(result.status).toBe('failed');
    expect(patch).not.toHaveBeenCalled();
  });
});
