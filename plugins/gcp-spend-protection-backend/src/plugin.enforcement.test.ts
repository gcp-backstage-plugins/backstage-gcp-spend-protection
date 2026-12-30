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
// The page's own client, against the started router: a request a browser would send wrong fails here (#149).
// eslint-disable-next-line @backstage/no-relative-monorepo-imports
import { GcpSpendClient } from '../../gcp-spend-protection/src/api/GcpSpendClient';
import { billingDay } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { gcpSpendProtectionPlugin } from './plugin';
import { createCapGateStore } from './store/CapGateStore';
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
    opts: {
      provider?: string;
      permissions?: string[];
      level?: 'read' | 'configure';
      core?: Record<string, unknown>;
      environment?: () => string;
      capModes?: string;
      enforcement?: object;
      reversible?: boolean;
      providerId?: string;
      devModes?: string;
      currency?: string;
      minimum?: number;
      liftFails?: boolean;
      /** How many projects the caller has, the first being PROJECT. */
      count?: number;
      onInventory?: () => void;
      writeHardCap?: boolean;
    } = {},
  ) {
    const ids = Array.from({ length: opts.count ?? 1 }, (_, i) =>
      i ? `demo-project-${100 + i}` : PROJECT,
    );
    const tasks = new Map<string, () => Promise<void>>();
    const lifted: unknown[] = [];
    const logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
    const enforced: unknown[] = [];
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      // As Backstage's scheduler does when it stores a task (its settings schema refuses the cadence).
      const { cron } = task.frequency as { cron?: string };
      if (cron === 'soon') throw new Error('Invalid cron');
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const bigQuery = createSimulatedBigQueryReader([
      {
        match: /month_to_date_net_cost/,
        rows: () => [
          {
            project_id: PROJECT,
            month_to_date_net_cost: 900,
            currency: opts.currency ?? 'EUR',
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
              id: opts.providerId ?? 'custom-test',
              reversible: (opts.reversible ?? true) as true,
              enforceCap: async ctx => {
                enforced.push(ctx);
                return {
                  status: 'enforced',
                  actions: [],
                  preState: ['vm-1'],
                };
              },
              liftCap: async (_projectId, actor, context) => {
                lifted.push({ actor, preState: context.preState });
                return {
                  status: opts.liftFails ? 'failed' : 'lifted',
                  actions: [],
                };
              },
            });
          },
        });
      },
    });
    const { server } = await startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        logger.factory,
        module,
        // gcp-core's own service, with a billing export that holds spend and clients declared real.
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
              projects: ids.map(projectId => ({
                projectId,
                displayName: 'Project',
                environment: 'dev',
                labels: {},
                grants: [
                  { principal: OWNER, level: opts.level ?? 'configure' },
                ],
              })),
            });
            return Object.create(core, {
              projects: { value: projects },
              inventory: {
                value: {
                  id: 'test',
                  listProjects: async () => {
                    opts.onInventory?.();
                    return ids.map(projectId => ({
                      projectId,
                      displayName: 'Project',
                      environment: (opts.environment?.() ?? 'dev') || undefined,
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
                  ...opts.core,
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
              ...(opts.writeHardCap
                ? {
                    gitops: {
                      repository: 'platform/budgets',
                      writeHardCap: true,
                    },
                  }
                : {}),
              currency: 'EUR',
              billingExport: {
                enabled: true,
                bigqueryTable: 'demo-billing-project.billing.export_v1',
              },
              environments: {
                prod: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: opts.capModes ?? 'soft_or_hard',
                },
                dev: {
                  maxSelfServiceThreshold: 5000,
                  minSelfServiceThreshold: opts.minimum ?? 0,
                  allowedCapModes:
                    opts.devModes ?? opts.capModes ?? 'soft_or_hard',
                },
                staging: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: opts.capModes ?? 'soft_or_hard',
                },
              },
              enforcement: {
                defaultProvider: opts.provider ?? 'custom-test',
                ...opts.enforcement,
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
    return { server, tasks, lifted, enforced, logger };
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
    // Asked again, the provider is asked again.
    expect((await lift().send({})).status).toBe(200);
    expect(lifted).toHaveLength(2);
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

  it('says a hard cap is not enforced when its provider is not configured', async () => {
    const { server } = await start({ provider: 'gcp-native-spend-cap' });
    expect(
      (await request(server).get(`${BASE}/settings`).set(AUTH)).body
        .hardCapEnforcement,
    ).toEqual({ enforced: false, reason: 'provider_unavailable' });
  });

  const save = (server: any) =>
    request(server).put(`${BASE}/projects/${PROJECT}/policy`).set(AUTH).send({
      monthlyThreshold: 500,
      capMode: 'HARD',
      hardCapMarginPct: 20,
      hardCapConfirmed: true,
    });
  const projectOf = async (server: any) =>
    (await request(server).get(`${BASE}/projects/${PROJECT}`).set(AUTH)).body
      .project;
  const settingsOf = async (server: any) =>
    (await request(server).get(`${BASE}/settings`).set(AUTH)).body;
  const reset = async () => {
    if (await knex.schema.hasTable('spend_caps')) {
      await knex('spend_caps').del();
      await knex('spend_project_policies').del();
    }
  };

  it.each([
    ['gcp-core is in shadow mode', { shadowMode: true }, 'shadow'],
    [
      'gcp-core clients are simulated',
      { clientsMode: 'simulated' },
      'simulated_spend',
    ],
  ])('calls no provider when %s', async (_n, core, reason) => {
    await reset();
    const t = await start({ core });
    expect((await save(t.server)).status).toBe(200);
    await t.tasks.get('enforce-caps')!();
    expect(t.enforced).toEqual([]);
    expect((await projectOf(t.server)).hardCap).toEqual({
      enforced: false,
      reason,
    });
  });

  // HOW_TO_INTEGRATE.md › The day you leave shadow mode: the list an operator makes before switching.
  describe('what the first live run would stop (`whenLive`)', () => {
    const spend = async (netCost: number) => {
      await knex('spend_cost_daily').del();
      await knex('spend_cost_daily').insert({
        project_id: PROJECT,
        usage_date: billingDay(new Date()),
        net_cost: netCost,
      });
    };
    const answer = async (server: any) =>
      (await request(server).get(`${BASE}/projects`).set(AUTH)).body;
    const listed = async (server: any) => (await answer(server)).projects[0];
    const jobRun = (name: string, status = 'succeeded', at = new Date()) =>
      knex('spend_job_runs').insert({
        job_name: name,
        started_at: at,
        finished_at: at,
        status,
      });
    const ADMIN = [
      'gcp.spend.project.read',
      'gcp.spend.project.configure',
      'gcp.spend.admin.manage',
    ];
    const put = (server: any, policy: object) =>
      request(server)
        .put(`${BASE}/projects/${PROJECT}/policy`)
        .set(AUTH)
        .send(policy);
    /** A hard cap of 600 saved and passed, seen by the job in shadow mode. */
    async function passed(opts: Parameters<typeof start>[0] = {}) {
      await reset();
      const shadow = await start({ ...opts, core: { shadowMode: true } });
      expect((await save(shadow.server)).status).toBe(200);
      await spend(700);
      await knex('spend_job_runs').del();
      await jobRun('spend-scan');
      await shadow.tasks.get('enforce-caps')!();
      return shadow;
    }
    afterAll(async () => {
      await knex('spend_cost_daily').del();
      await knex('spend_cap_gate').del();
    });

    it('lists a project the first live run then stops', async () => {
      const shadow = await passed();
      expect(await listed(shadow.server)).toMatchObject({ whenLive: 'stops' });
      expect(shadow.enforced).toEqual([]);
      const live = await start();
      expect(await listed(live.server)).not.toHaveProperty('whenLive');
      await live.tasks.get('enforce-caps')!();
      expect(live.enforced).toHaveLength(1);
    });

    it.each([
      ['whose cap was made soft', { monthlyThreshold: 500, capMode: 'SOFT' }],
      [
        'whose threshold was raised over the spend',
        {
          monthlyThreshold: 1000,
          capMode: 'HARD',
          hardCapMarginPct: 20,
          hardCapConfirmed: true,
        },
      ],
    ])(
      'does not list a settled project %s, which still reads dry_run',
      async (_n, policy) => {
        const shadow = await passed();
        expect((await put(shadow.server, policy)).status).toBe(200);
        const project = await listed(shadow.server);
        expect(project.cap.status).toBe('dry_run');
        expect(project).not.toHaveProperty('whenLive');
        const live = await start();
        await live.tasks.get('enforce-caps')!();
        expect(live.enforced).toEqual([]);
      },
    );

    it('does not list a project whose spend is under its cap', async () => {
      const shadow = await passed();
      await spend(599);
      expect(await listed(shadow.server)).not.toHaveProperty('whenLive');
    });

    it('does not list a project the environment keeps from a hard cap', async () => {
      await passed();
      const shadow = await start({
        core: { shadowMode: true },
        devModes: 'soft_only',
      });
      expect(await listed(shadow.server)).not.toHaveProperty('whenLive');
    });

    it('sums up every project for FinOps, with when the two jobs last succeeded', async () => {
      await passed();
      const finops = await start({
        core: { shadowMode: true },
        permissions: ADMIN,
      });
      const { live } = await answer(finops.server);
      expect(live).toMatchObject({
        stops: 1,
        stopsOnceMerged: 0,
        unknown: 0,
        nothingWouldBeStopped: false,
      });
      expect(Date.parse(live.spendScanSucceededAt)).toBeGreaterThan(0);
      expect(Date.parse(live.enforceCapsSucceededAt)).toBeGreaterThan(0);
      await spend(1);
      expect((await answer(finops.server)).live).toMatchObject({
        stops: 0,
        nothingWouldBeStopped: true,
      });
      const owner = await start({ core: { shadowMode: true } });
      expect(await answer(owner.server)).not.toHaveProperty('live');
      const running = await start({ permissions: ADMIN });
      expect(await answer(running.server)).not.toHaveProperty('live');
    });

    it.each([
      [
        'spend_scan_never_ran',
        () => knex('spend_job_runs').where({ job_name: 'spend-scan' }).del(),
      ],
      ['spend_scan_failed', () => jobRun('spend-scan', 'failed')],
      ['enforce_caps_failed', () => jobRun('enforce-caps', 'failed')],
    ])(
      'does not promise that nothing stops where it cannot know: %s',
      async (reason, breaks) => {
        await passed();
        await spend(1);
        await breaks();
        const finops = await start({
          core: { shadowMode: true },
          permissions: ADMIN,
        });
        const body = await answer(finops.server);
        expect(body.projects[0]).toMatchObject({
          whenLive: 'unknown',
          whenLiveReason: reason,
        });
        expect(body.live).toMatchObject({
          unknown: 1,
          nothingWouldBeStopped: false,
        });
      },
    );

    it('compares a lowered cap that waits for its merge too', async () => {
      const shadow = await passed({ writeHardCap: true });
      await knex('spend_cap_gate').del();
      await createCapGateStore(knex).put(
        PROJECT,
        {
          inForce: {
            capMode: 'HARD',
            monthlyThreshold: 1000,
            hardCapMarginPct: 20,
            currency: 'EUR',
            savedByAdmin: false,
            environment: 'dev',
          },
          requests: [],
          problem: null,
        },
        new Date(),
      );
      // 700: under the 1200 in force, over the 600 saved.
      expect(await listed(shadow.server)).toMatchObject({
        whenLive: 'stops_once_merged',
      });
    });

    it('says which cap acts only once its change request is merged', async () => {
      const shadow = await passed({ writeHardCap: true });
      await knex('spend_cap_gate').del();
      await createCapGateStore(knex).put(
        PROJECT,
        {
          inForce: {
            capMode: 'SOFT',
            monthlyThreshold: 500,
            hardCapMarginPct: null,
            currency: 'EUR',
            savedByAdmin: false,
            environment: 'dev',
          },
          requests: [],
          problem: null,
        },
        new Date(),
      );
      expect(await listed(shadow.server)).toMatchObject({
        whenLive: 'stops_once_merged',
      });
      const live = await start({ writeHardCap: true });
      await live.tasks.get('enforce-caps')!();
      expect(live.enforced).toEqual([]);
    });
  });

  describe('the lift from the page (#149)', () => {
    // The other tests of this file leave their caps: a lifted one would hold this month.
    beforeEach(async () => {
      for (const table of ['spend_caps', 'spend_project_policies']) {
        if (await knex.schema.hasTable(table)) await knex(table).del();
      }
    });

    const capped = async (opts: Parameters<typeof start>[0] = {}) => {
      const t = await start(opts);
      await request(t.server)
        .put(`${BASE}/projects/${PROJECT}/policy`)
        .set(AUTH)
        .send({
          monthlyThreshold: 500,
          capMode: 'HARD',
          hardCapMarginPct: 20,
          hardCapConfirmed: true,
        });
      const view = async () =>
        (await request(t.server).get(`${BASE}/projects/${PROJECT}`).set(AUTH))
          .body.project;
      return { ...t, view };
    };

    it('says whether the caller may lift, only while a cap holds', async () => {
      const t = await capped();
      expect((await t.view()).lift).toBeUndefined();
      await t.tasks.get('enforce-caps')!();
      expect((await t.view()).lift).toEqual({ allowed: true });
      await request(t.server)
        .post(`${BASE}/projects/${PROJECT}/lift-cap`)
        .set(AUTH)
        .send({});
      expect((await t.view()).lift).toBeUndefined();
    });

    it.each([
      ['a reader of the project', { level: 'read' as const }, {}],
      [
        'an owner where only FinOps caps',
        { devModes: 'hard_admin_only' },
        { finopsOnly: true },
      ],
    ])('says no to %s', async (_n, later, why) => {
      const first = await capped();
      await first.tasks.get('enforce-caps')!();
      const then = await capped(later);
      expect((await then.view()).lift).toEqual({ allowed: false, ...why });
    });

    it.each(['applying', 'enforced', 'unknown'])(
      'offers the lift of a cap that reads %s',
      async status => {
        const t = await capped();
        await t.tasks.get('enforce-caps')!();
        await knex('spend_caps').update({ status });
        expect((await t.view()).lift).toEqual({ allowed: true });
      },
    );

    it('offers the lift of a cap whose lift is not confirmed, and says no end of it', async () => {
      const t = await capped();
      await t.tasks.get('enforce-caps')!();
      await knex('spend_caps').update({
        status: 'failed',
        lift_requested_at: new Date(),
        lift_note: 'vm-1 stays off.',
      });
      await knex('spend_caps').update({ status: 'enforced' });
      const view = await t.view();
      expect(view.cap).toMatchObject({
        status: 'lift_unconfirmed',
        note: 'vm-1 stays off.',
      });
      expect(view.cap).not.toHaveProperty('outcome');
      expect(view.lift).toEqual({ allowed: true });
    });

    it.each(['failed', 'dry_run', 'lifted'])(
      'offers no lift of a cap that reads %s',
      async status => {
        const t = await capped();
        await t.tasks.get('enforce-caps')!();
        await knex('spend_caps').update({ status });
        expect((await t.view()).lift).toBeUndefined();
      },
    );

    it.each([
      ['blank', '   '],
      ['longer than 500 characters', 'x'.repeat(501)],
    ])('refuses a reason that is %s, and lifts nothing', async (_n, reason) => {
      const t = await capped();
      await t.tasks.get('enforce-caps')!();
      const res = await request(t.server)
        .post(`${BASE}/projects/${PROJECT}/lift-cap`)
        .set(AUTH)
        .send({ reason });
      expect(res.status).toBe(400);
      expect(t.lifted).toHaveLength(0);
    });

    /** As a browser's `fetchApi`: the token added, everything else as the client gave it. */
    const pageClient = (server: any) =>
      new GcpSpendClient({
        discoveryApi: {
          getBaseUrl: async (id: string) =>
            `http://127.0.0.1:${server.address().port}/api/${id}`,
        },
        fetchApi: {
          fetch: (url: any, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            headers.set('authorization', AUTH.authorization);
            return fetch(url, { ...init, headers });
          },
        },
      });

    const audited = async (action: string) =>
      (await knex('spend_audit_log').where('action', action)).map(r =>
        JSON.stringify(r),
      );

    const ADMIN = [
      'gcp.spend.project.read',
      'gcp.spend.project.configure',
      'gcp.spend.admin.manage',
    ];

    it('gets the reason of the page’s client', async () => {
      const t = await capped();
      await t.tasks.get('enforce-caps')!();
      await pageClient(t.server).liftCap(PROJECT, { reason: 'page reason' });
      expect((await audited('cap.lift.reason')).join()).toContain(
        'page reason',
      );
    });

    it('releases, and calls no provider, when the page’s client says so', async () => {
      const t = await capped({ liftFails: true, permissions: ADMIN });
      await t.tasks.get('enforce-caps')!();
      const client = pageClient(t.server);
      await expect(
        client.liftCap(PROJECT, { reason: 'x' }),
      ).rejects.toMatchObject({ status: 502 });
      const calls = t.lifted.length;
      await expect(
        client.liftCap(PROJECT, { reason: 'by hand', release: true }),
      ).resolves.toMatchObject({ cap: { status: 'lifted' } });
      expect(t.lifted).toHaveLength(calls);
    });

    it('understands every write of the page’s client', async () => {
      const t = await capped();
      const client = pageClient(t.server);
      await client.updatePolicy(PROJECT, {
        monthlyThreshold: 400,
        capMode: 'SOFT',
      });
      expect((await t.view()).policy.monthlyThreshold).toBe(400);
      // Nothing to restore here: what matters is that each is understood, never a 400.
      for (const write of [
        () => client.restoreBudgetAmount(PROJECT),
        () => client.restoreCapAmount(PROJECT),
      ]) {
        const status = await write().then(
          () => 200,
          e => e.status,
        );
        expect(status).not.toBe(400);
      }
    });

    it('tells the provider that acted, and keeps what a lift said stays off', async () => {
      const t = await capped();
      await t.tasks.get('enforce-caps')!();
      expect((await t.view()).cap).toMatchObject({ provider: 'custom-test' });
      await knex('spend_caps').update({ lift_note: 'vm-1 stays off.' });
      await request(t.server)
        .post(`${BASE}/projects/${PROJECT}/lift-cap`)
        .set(AUTH)
        .send({ reason: 'x' });
      // The provider answered with nothing to say: the older note is not shown as the end's.
      // An answer with nothing to say takes nothing away: no reading proved that it runs.
      expect((await t.view()).cap.outcome).toBe('vm-1 stays off.');
      await knex('spend_caps').update({ lift_note: 'running again: vm-1' });
      expect((await t.view()).cap).toMatchObject({
        status: 'lifted',
        outcome: 'running again: vm-1',
      });
    });

    // A list of 40 stopped projects must not read the inventory 41 times, every 15 seconds.
    it.each([
      [1, 'an owner', undefined],
      [40, 'an owner', undefined],
      [1, 'FinOps', 'admin'],
      [40, 'FinOps', 'admin'],
    ])(
      'reads the inventory once per request at most: %i project(s), %s',
      async (count, _who, admin) => {
        let reads = 0;
        const t = await capped({
          count,
          onInventory: () => {
            reads += 1;
          },
          ...(admin
            ? {
                permissions: [
                  'gcp.spend.project.read',
                  'gcp.spend.project.configure',
                  'gcp.spend.admin.manage',
                ],
              }
            : {}),
        });
        await t.tasks.get('enforce-caps')!();
        const [cap] = await knex('spend_caps');
        const [policy] = await knex('spend_project_policies');
        for (let i = 1; i < count; i++) {
          const project_id = `demo-project-${100 + i}`;
          await knex('spend_project_policies').insert({
            ...policy,
            project_id,
          });
          await knex('spend_caps').insert({
            ...cap,
            id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
            project_id,
          });
        }
        const one = `${BASE}/projects/${PROJECT}`;
        const get = (path: string) => request(t.server).get(path).set(AUTH);
        const post = (path: string) => request(t.server).post(path).set(AUTH);
        const counted = async (name: string, call: () => request.Test) => {
          reads = 0;
          const res = await call();
          return { name, reads, res };
        };
        const list = await counted('list', () => get(`${BASE}/projects`));
        expect(list.res.body.projects).toHaveLength(count);
        for (const p of list.res.body.projects) {
          expect(p.lift).toEqual({ allowed: true });
        }
        const all = [
          list,
          await counted('project', () => get(one)),
          await counted('settings', () => get(`${BASE}/settings`)),
          await counted('requests', () => get(`${BASE}/requests`)),
          await counted('cap-preview', () => get(`${one}/cap-preview`)),
          await counted('restore cap', () => post(`${one}/restore-cap-amount`)),
          await counted('restore budget', () =>
            post(`${one}/budget/restore-amount`),
          ),
          await counted('policy', () =>
            request(t.server).put(`${one}/policy`).set(AUTH).send({
              monthlyThreshold: 500,
              capMode: 'HARD',
              hardCapMarginPct: 20,
              hardCapConfirmed: true,
            }),
          ),
          await counted('lift', () => post(`${one}/lift-cap`).send({})),
        ];
        expect(
          all.filter(r => r.reads > 1).map(r => [r.name, r.reads]),
        ).toEqual([]);
      },
    );

    it('records the reason of a lift', async () => {
      const t = await capped();
      await t.tasks.get('enforce-caps')!();
      const res = await request(t.server)
        .post(`${BASE}/projects/${PROJECT}/lift-cap`)
        .set(AUTH)
        .send({ reason: 'the load test is over' });
      expect(res.status).toBe(200);
      expect((await audited('cap.lift.reason')).join()).toContain(
        'the load test is over',
      );
    });
  });

  it('refuses a lift with read access to the project only', async () => {
    const t = await start({ level: 'read' });
    const res = await request(t.server)
      .post(`${BASE}/projects/${PROJECT}/lift-cap`)
      .set(AUTH)
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe(
      'configure access to this project is required',
    );
  });

  it('caps nothing, and says why, once the environment of the project has changed', async () => {
    await reset();
    let environment = 'dev';
    const t = await start({ environment: () => environment });
    await save(t.server);
    environment = 'prod';
    await t.tasks.get('enforce-caps')!();
    expect(t.enforced).toEqual([]);
    expect((await projectOf(t.server)).hardCap).toEqual({
      enforced: false,
      reason: 'environment_changed',
    });
  });

  it('keeps the lift to FinOps where the environment is hard_admin_only', async () => {
    await reset();
    await start(); // the tables
    const owner = await start({ capModes: 'hard_admin_only' });
    const lift = (server: any) =>
      request(server)
        .post(`${BASE}/projects/${PROJECT}/lift-cap`)
        .set(AUTH)
        .send({});
    const refused = await lift(owner.server);
    expect([refused.status, refused.body.error.message]).toEqual([
      403,
      'gcp.spend.admin.manage is required to lift a cap in this environment',
    ]);
    const admin = await start({
      capModes: 'hard_admin_only',
      permissions: [
        'gcp.spend.project.read',
        'gcp.spend.project.configure',
        'gcp.spend.admin.manage',
      ],
    });
    expect((await lift(admin.server)).body.error.code).toBe('NOT_CAPPED');
  });

  it.each([
    ['a custom provider no module adds', { provider: 'custom-tset' }],
    ['no cap per run', { enforcement: { maxCapsPerRun: 0 } }],
    ['a schedule that is none', { enforcement: { scheduleCron: 'soon' } }],
  ])('starts with %s, caps nothing and names the key', async (_n, opts) => {
    await reset();
    const t = await start(opts);
    const settings = await settingsOf(t.server);
    expect(settings.hardCapEnforcement).toEqual({
      enforced: false,
      reason: 'configuration',
    });
    expect(settings.enforcementProblems).toEqual([
      expect.stringMatching(/^gcpSpendProtection\.enforcement\./),
    ]);
    await save(t.server);
    await t.tasks.get('enforce-caps')!();
    expect(t.enforced).toEqual([]);
  });

  it('refuses a module that would take the id of a built-in provider', async () => {
    await expect(start({ providerId: 'webhook' })).rejects.toThrow(
      /starts with 'custom-'/,
    );
  });

  const liftOf = (server: any) =>
    request(server)
      .post(`${BASE}/projects/${PROJECT}/lift-cap`)
      .set(AUTH)
      .send({});

  it.each([
    [
      'the environment cannot be read',
      {
        environment: () => {
          throw new Error('inventory down');
        },
      },
    ],
    ['the inventory gives no environment', { environment: () => '' }],
    ['the environment is not configured', { environment: () => 'gone' }],
  ])('keeps the lift to FinOps when %s', async (_n, opts) => {
    await reset();
    const t = await start(opts);
    // Saved where an owner may lift: it is today's environment that cannot say.
    await knex('spend_project_policies').insert({
      project_id: PROJECT,
      environment: 'dev',
      monthly_threshold: 500,
      cap_mode: 'HARD',
      updated_by: OWNER,
      updated_at: new Date(),
    });
    const res = await liftOf(t.server);
    expect([res.status, res.body.error.message]).toEqual([
      403,
      'gcp.spend.admin.manage is required to lift a cap in this environment',
    ]);
  });

  it('keeps the lift to FinOps for a policy saved where only FinOps caps, whatever the environment is now', async () => {
    await reset();
    let environment = 'staging';
    const t = await start({
      environment: () => environment,
      devModes: 'hard_admin_only',
    });
    await knex('spend_project_policies').insert({
      project_id: PROJECT,
      environment: 'dev',
      monthly_threshold: 500,
      cap_mode: 'HARD',
      updated_by: 'finops@example.com',
      updated_at: new Date(),
    });
    const res = await liftOf(t.server);
    expect(res.status).toBe(403);
    environment = 'dev';
    await knex('spend_project_policies').update({ environment: 'staging' });
    expect((await liftOf(t.server)).status).toBe(403);
  });

  it('says that the billing export is in another currency', async () => {
    await reset();
    const t = await start({ currency: 'USD' });
    await save(t.server);
    await t.tasks.get('enforce-caps')!();
    expect(t.enforced).toEqual([]);
    expect((await projectOf(t.server)).hardCap).toEqual({
      enforced: false,
      reason: 'currency',
    });
  });

  it.each([
    ['no environment', '', 'environment_unknown'],
    ['another environment', 'prod', 'environment_changed'],
  ])(
    'warns before a save when the inventory gives %s',
    async (_n, env, blocker) => {
      await reset();
      const t = await start({ environment: () => env });
      expect((await projectOf(t.server)).hardCapBlocker).toBe(blocker);
    },
  );

  it('says at start that no project of the inventory has an environment', async () => {
    const t = await start({ environment: () => '' });
    await new Promise(r => setTimeout(r, 50));
    expect(t.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('has an environment: no hard cap can be applied'),
    );
  });

  it('does not ask the minimum of a policy FinOps saved', async () => {
    await reset();
    const t = await start({
      minimum: 1000,
      permissions: [
        'gcp.spend.project.read',
        'gcp.spend.project.configure',
        'gcp.spend.admin.manage',
      ],
    });
    expect((await save(t.server)).status).toBe(200);
    await t.tasks.get('enforce-caps')!();
    expect(t.enforced).toHaveLength(1);
  });

  it('says of a lift the provider did not confirm that it is not confirmed', async () => {
    await reset();
    const t = await start({ liftFails: true });
    await save(t.server);
    await t.tasks.get('enforce-caps')!();
    expect((await liftOf(t.server)).status).toBe(502);
    expect(await projectOf(t.server)).toMatchObject({
      cap: { status: 'lift_unconfirmed' },
      hardCap: { enforced: false, reason: 'lift_unconfirmed' },
      policy: { isCapped: false },
    });
  });

  it('puts the saved amount back on one action, only where Google holds another', async () => {
    await reset();
    const t = await start();
    await save(t.server);
    const restore = () =>
      request(t.server)
        .post(`${BASE}/projects/${PROJECT}/budget/restore-amount`)
        .set(AUTH);
    expect((await restore()).body.error.code).toBe('NOTHING_TO_RESTORE');
    await knex('spend_project_policies').update({
      google_amount: '900 EUR',
      synced_amount: 500,
      synced_currency: 'EUR',
    });
    expect((await projectOf(t.server)).budgetDifference).toEqual({
      google: '900 EUR',
      backstage: 500,
      currency: 'EUR',
    });
    expect((await restore()).status).toBe(202);
    const [row] = await knex('spend_project_policies');
    expect(row.synced_amount).toBeNull();
    expect(await projectOf(t.server)).not.toHaveProperty('budgetDifference');
    expect(
      await knex('spend_audit_log').where({ action: 'budget.amount_restore' }),
    ).toHaveLength(1);
    await knex('spend_project_policies').update({
      google_amount: '900 EUR',
      synced_amount: 500,
      synced_currency: 'EUR',
    });
    const noPermission = await start({
      permissions: ['gcp.spend.project.read'],
    });
    expect(
      (
        await request(noPermission.server)
          .post(`${BASE}/projects/${PROJECT}/budget/restore-amount`)
          .set(AUTH)
      ).status,
    ).toBe(403);
    const reader = await start({ level: 'read' });
    expect(
      (
        await request(reader.server)
          .post(`${BASE}/projects/${PROJECT}/budget/restore-amount`)
          .set(AUTH)
      ).status,
    ).toBe(403);
  });

  it('refuses a provider that is not reversible', async () => {
    await expect(start({ reversible: false })).rejects.toThrow(
      /is not reversible/,
    );
  });
});
