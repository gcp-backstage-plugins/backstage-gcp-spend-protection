/**
 * The hard cap in the budget file of `mutationMode: gitops` (#96), through the started backend: the policy route, the
 * budget-sync job, gcp-core's own GitLab provider and a forge faked at the HTTP level.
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
  createGitlabGitOpsProvider,
  createSimulatedProjectAccessResolver,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  buildBudgetFile,
  budgetFileSchema,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const OWNER = 'owner@example.com';
const PROJECT = 'demo-project-001';
const FORGE = '/api/v4/projects/platform%2Fbudgets';
const WEBHOOK = {
  url: 'https://soar.example.com/hooks/spend-cap',
  allowedHosts: ['soar.example.com'],
  signingSecret: 's'.repeat(32),
};

describeWithPostgres('the hard cap in the budget file', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    for (const table of ['spend_budget_sync', 'spend_project_policies']) {
      if (await knex.schema.hasTable(table)) await knex(table).del();
    }
  });

  interface Options {
    enforcement?: object;
    billingExport?: boolean;
    mode?: string;
    environment?: string;
    simulated?: boolean;
    /** gcp-core's shadow mode: the plugin previews the change request. */
    coreShadow?: boolean;
    /** `gitops.writeHardCap`; on in these tests unless said otherwise. */
    write?: boolean | 'absent';
    dev?: object;
    mutationMode?: 'api';
    currency?: string;
  }

  async function start(options: Options = {}) {
    const now: Options = { ...options };
    const tasks = new Map<string, () => Promise<void>>();
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
    const commits: any[] = [];
    /** The budget file on the base branch, once a request was merged. */
    const merged: { content?: string } = {};
    const requests: any[] = [];
    const gitops = createGitlabGitOpsProvider({
      baseUrl: 'https://gitlab.example.com',
      token: 'test-token',
      shadowMode: false,
      sleep: async () => {},
      fetch: async (u, init) => {
        const { pathname } = new URL(u);
        let status = 404;
        let json: unknown;
        if (init.method === 'GET' && pathname === FORGE) {
          [status, json] = [200, { default_branch: 'main' }];
        } else if (pathname === `${FORGE}/repository/branches/main`) {
          [status, json] = [200, { commit: { id: 'base' } }];
        } else if (
          pathname.startsWith(`${FORGE}/repository/files/`) &&
          merged.content
        ) {
          [status, json] = [
            200,
            {
              content: Buffer.from(merged.content).toString('base64'),
              encoding: 'base64',
              blob_id: 'blob',
            },
          ];
        } else if (pathname === `${FORGE}/repository/commits`) {
          commits.push(JSON.parse(init.body!));
          [status, json] = [201, { id: 'abc' }];
        } else if (pathname === `${FORGE}/merge_requests`) {
          requests.push(JSON.parse(init.body!));
          [status, json] = [201, { iid: 7, web_url: 'https://x.test/mr/7' }];
        }
        const text = json === undefined ? '' : JSON.stringify(json);
        return { status, ok: status < 300, text: async () => text };
      },
    });
    /** What the provider was asked: by the preview of shadow mode, and live. */
    const asked: Array<{
      title: string;
      description: string;
      content: string;
    }> = [];
    const note = (r: Parameters<typeof gitops.openChangeRequest>[0]) => {
      asked.push({
        title: r.title,
        description: r.description,
        content: JSON.stringify(r.mutations),
      });
    };
    // gcp-core's provider cannot be assigned to: a layer over it.
    const provider: typeof gitops = Object.create(gitops, {
      openChangeRequest: {
        value: async (r: Parameters<typeof gitops.openChangeRequest>[0]) => {
          note(r);
          return gitops.openChangeRequest(r);
        },
      },
      previewChangeRequest: {
        value: async (r: Parameters<typeof gitops.openChangeRequest>[0]) => {
          note(r);
          return { status: 'ready', files: [], notChecked: ['write_access'] };
        },
      },
    });
    const { server } = await startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        logger.factory,
        scheduler.factory,
        createServiceFactory({
          service: gcpCoreServiceRef,
          deps: { config: coreServices.rootConfig },
          factory({ config }) {
            const core = createGcpCoreService({ config, logger });
            return Object.create(core, {
              gitops: { value: provider },
              projects: {
                value: createSimulatedProjectAccessResolver({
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
                }),
              },
              inventory: {
                value: {
                  id: 'test',
                  listProjects: async () => [
                    {
                      projectId: PROJECT,
                      displayName: 'Project',
                      environment: now.environment ?? 'dev',
                      labels: {},
                    },
                  ],
                },
              },
              settings: {
                value: {
                  ...core.settings,
                  clientsMode: options.simulated ? 'simulated' : 'google',
                  shadowMode: options.coreShadow ?? false,
                  gitopsProvider: 'gitlab',
                },
              },
            });
          },
        }),
        mockServices.database.factory({ knex }),
        mockServices.rootConfig.factory({
          data: {
            gcpSpendProtection: {
              mode: options.mode ?? 'active',
              mutationMode: options.mutationMode ?? 'gitops',
              currency: options.currency ?? 'EUR',
              gitops: {
                repository: 'platform/budgets',
                ...(options.write === 'absent'
                  ? {}
                  : { writeHardCap: options.write ?? true }),
              },
              billingExport:
                options.billingExport === false
                  ? { enabled: false }
                  : {
                      enabled: true,
                      bigqueryTable: 'demo-billing-project.billing.export_v1',
                    },
              environments: {
                dev: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: 'soft_or_hard',
                  ...options.dev,
                },
                prod: {
                  maxSelfServiceThreshold: 5000,
                  allowedCapModes: 'soft_only',
                },
              },
              enforcement: options.enforcement ?? {
                defaultProvider: 'webhook',
                webhook: WEBHOOK,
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
          authorize: async list =>
            list.map(r => ({
              // An owner, not FinOps: the self-service ceiling applies to what they save.
              result:
                r.permission.name === 'gcp.spend.admin.manage'
                  ? AuthorizeResult.DENY
                  : AuthorizeResult.ALLOW,
            })) as any,
        }).factory,
      ],
    });
    const run = () => tasks.get('budget-sync')!();
    const save = async (capMode = 'HARD', threshold = 500) => {
      const res = await request(server)
        .put(`${BASE}/projects/${PROJECT}/policy`)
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
    /** The last file proposed and the last change request. */
    const proposed = () => ({
      content: commits.at(-1)?.actions[0].content as string,
      file: JSON.parse(commits.at(-1)?.actions[0].content ?? 'null'),
      description: requests.at(-1)?.description as string,
    });
    const status = async () =>
      (await knex('spend_budget_sync').first()) as {
        status: string;
        last_error: string | null;
      };
    return {
      run,
      save,
      proposed,
      requests,
      now,
      status,
      logger,
      asked,
      merged,
    };
  }

  const PLAIN = buildBudgetFile({
    projectId: PROJECT,
    amount: 500,
    currency: 'EUR',
  });

  it('carries mode, margin and the provider that acts, and says it in words', async () => {
    const { run, save, proposed } = await start();
    await save();
    await run();
    const { file, description } = proposed();
    expect(file).toMatchObject({
      capMode: 'HARD',
      hardCapMarginPct: 20,
      capEnforcement: { provider: 'webhook', appliesTo: 'project' },
    });
    expect(file.capEnforcement.note).toContain('Not enforced by this file');
    expect(budgetFileSchema.parse(file)).toBeTruthy();
    expect(description).toContain('Hard cap asked: 600 EUR');
    expect(description).toContain('webhook');
    expect(description).toContain(
      'takes effect when this change request is merged',
    );
  });

  it('opens no change request for the same values saved another day', async () => {
    const { run, save, proposed, requests, status, merged } = await start();
    await save();
    await run();
    merged.content = proposed().content;
    await knex('spend_budget_sync').del();
    jest.useFakeTimers({
      now: Date.now() + 3 * 86_400_000,
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'],
    });
    try {
      await save();
      await run();
    } finally {
      jest.useRealTimers();
    }
    expect((await status()).status).toBe('SYNCED');
    expect(requests).toHaveLength(1);
    expect(proposed().file.capEnforcement.note).toContain(
      'as configured when this file was written',
    );
  });

  describe('with gitops.writeHardCap off, the default', () => {
    it.each(['absent', false] as const)(
      'writes a hard cap project as master does (%s)',
      async write => {
        const { run, save, proposed } = await start({ write });
        await save();
        await run();
        expect(JSON.parse(proposed().content)).toEqual(PLAIN);
        expect(proposed().content).not.toMatch(/cap(Mode|Enforcement)|hardCap/);
        expect(proposed().description).not.toMatch(/cap/i);
      },
    );

    it('says at start that caps exist and are not in the files', async () => {
      const first = await start();
      await first.save();
      const said = (l: ReturnType<typeof mockServices.logger.mock>) =>
        l.info.mock.calls
          .map(c => String(c[0]))
          .filter(m => /writeHardCap/.test(m));
      expect(said(first.logger)).toEqual([]);
      const off = await start({ write: false });
      expect(said(off.logger)).toEqual([
        expect.stringMatching(/1 project.*hard cap.*do not carry it/),
      ]);
      const on = await start();
      expect(said(on.logger)).toEqual([]);
    });

    it('says nothing at start when every budget is soft', async () => {
      const first = await start({ write: false });
      await first.save('SOFT');
      const again = await start({ write: false });
      expect(
        again.logger.info.mock.calls.filter(c => /writeHardCap/.test(c[0])),
      ).toEqual([]);
    });

    it('turning it on or off opens no request: a file changes at its next save or retry', async () => {
      const off = await start({ write: false });
      await off.save();
      await off.run();
      const plain = off.proposed().content;
      await knex('spend_budget_sync').update({
        status: 'SYNCED',
        change_request_json: null,
      });
      const on = await start();
      await on.run();
      expect(on.requests).toEqual([]);
      await on.save();
      await on.run();
      expect(on.proposed().file.capMode).toBe('HARD');
      await knex('spend_budget_sync').update({
        status: 'SYNCED',
        change_request_json: null,
      });
      const again = await start({ write: false });
      await again.run();
      expect(again.requests).toEqual([]);
      await again.save();
      await again.run();
      expect(again.proposed().content).toBe(plain);
    });

    it('a sync retried after a failure is written as master does', async () => {
      const off = await start({ write: false });
      await off.save();
      await knex('spend_budget_sync').update({ status: 'FAILED' });
      const after = await start({ write: false });
      await after.run();
      expect(JSON.parse(after.proposed().content)).toEqual(PLAIN);
    });
  });

  it.each([
    ['the budget below the minimum', { minSelfServiceThreshold: 1000 }],
    [
      'the margin above the maximum',
      { maxHardCapMarginPct: 10, defaultHardCapMarginPct: 5 },
    ],
  ])('says none with %s of its environment', async (_n, dev) => {
    const before = await start();
    await before.save();
    const { run, proposed } = await start({ dev });
    await run();
    expect(proposed().file.capEnforcement.provider).toBe('none');
  });

  it.each([
    [false, 'none'],
    [true, 'webhook'],
  ])(
    'applies the self-service limits unless FinOps saved the cap (saved by FinOps: %s)',
    async (byAdmin, provider) => {
      const before = await start();
      await before.save();
      await knex('spend_project_policies').update({ saved_by_admin: byAdmin });
      const { run, proposed } = await start({
        dev: { allowedCapModes: 'hard_admin_only' },
      });
      await run();
      expect(proposed().file.capEnforcement.provider).toBe(provider);
    },
  );

  it('words the native cap to the cent Google arms, whatever the provider', async () => {
    const { run, save, proposed } = await start();
    await save('HARD', 500.01);
    await run();
    expect(proposed().description).toContain('600.01 EUR (the budget + 20 %)');
  });

  it('words the amount Google arms in a currency without cents', async () => {
    const { run, save, proposed } = await start({
      currency: 'JPY',
      billingExport: false,
      enforcement: {
        defaultProvider: 'gcp-native-spend-cap',
        nativeSpendCap: {
          services: ['AEFD-7695-64FA'],
          environments: ['dev'],
        },
      },
    });
    await save('HARD', 501);
    await run();
    expect(proposed().description).toContain('602 JPY');
  });

  it('says nothing at start of hard caps in api mode', async () => {
    const first = await start({ write: false });
    await first.save();
    const api = await start({ write: false, mutationMode: 'api' });
    expect(
      api.logger.info.mock.calls.filter(c => /writeHardCap/.test(c[0])),
    ).toEqual([]);
  });

  it('words the amount Google arms, rounded up', async () => {
    const native = await start({
      billingExport: false,
      enforcement: {
        defaultProvider: 'gcp-native-spend-cap',
        nativeSpendCap: {
          services: ['AEFD-7695-64FA'],
          environments: ['dev'],
        },
      },
    });
    await native.save('HARD', 500.01);
    await native.run();
    expect(native.proposed().description).toContain('600.02 EUR');
    await knex('spend_budget_sync').del();
    const webhook = await start();
    await webhook.save('HARD', 500.01);
    await webhook.run();
    expect(webhook.proposed().description).toContain('600.01 EUR');
  });

  it('says a native cap is per service', async () => {
    const { run, save, proposed } = await start({
      billingExport: false,
      enforcement: {
        defaultProvider: 'gcp-native-spend-cap',
        nativeSpendCap: {
          services: ['AEFD-7695-64FA'],
          environments: ['dev'],
        },
      },
    });
    await save();
    await run();
    const { file, description } = proposed();
    expect(file.capEnforcement).toMatchObject({
      provider: 'gcp-native-spend-cap',
      appliesTo: 'each-service',
    });
    expect(description).toContain('the project total is not');
  });

  it('names the workload stop where the project is allowed', async () => {
    const { run, save, proposed } = await start({
      enforcement: {
        defaultProvider: 'reversible-workload-stop',
        reversibleWorkloadStop: {
          environments: ['dev'],
          computeEngine: true,
        },
      },
    });
    await save();
    await run();
    expect(proposed().file.capEnforcement.provider).toBe(
      'reversible-workload-stop',
    );
  });

  const native = (section: object) => ({
    enforcement: {
      defaultProvider: 'gcp-native-spend-cap',
      nativeSpendCap: section,
    },
  });

  it.each([
    ['a dry run', { enforcement: { defaultProvider: 'dry-run' } }],
    ['no billing export', { billingExport: false }],
    ['simulated clients', { simulated: true }],
    ['a webhook not configured', { enforcement: {} as object }],
    [
      'a mistake in the section',
      {
        enforcement: {
          defaultProvider: 'webhook',
          webhook: WEBHOOK,
          maxCapsPerRun: 0,
        },
      },
    ],
    ['a provider that is not configured', native({})],
    [
      'a project not allowed',
      native({ services: ['AEFD-7695-64FA'], environments: ['other'] }),
    ],
    [
      'a workload stop without a resource type',
      {
        enforcement: {
          defaultProvider: 'reversible-workload-stop',
          reversibleWorkloadStop: { environments: ['dev'] },
        },
      },
    ],
    [
      'a webhook section left out',
      { enforcement: { defaultProvider: 'webhook' } },
    ],
    [
      'a workload stop on a project not allowed',
      {
        enforcement: {
          defaultProvider: 'reversible-workload-stop',
          reversibleWorkloadStop: {
            environments: ['other'],
            computeEngine: true,
          },
        },
      },
    ],
    [
      'a custom provider no module adds',
      { enforcement: { defaultProvider: 'custom-absent' } },
    ],
  ])('says none with %s', async (_n, options) => {
    const { run, save, proposed } = await start(options);
    await save();
    await run();
    const { file, description } = proposed();
    expect(file).toMatchObject({
      capMode: 'HARD',
      capEnforcement: { provider: 'none' },
    });
    expect(file.capEnforcement.appliesTo).toBeUndefined();
    expect(file.capEnforcement.note).toContain('Nothing enforces');
    expect(description).toContain('nothing enforces it');
  });

  it.each([
    ['on', true, 'active'],
    ['off', false, 'active'],
    ['on', true, 'shadow'],
  ])(
    'previews in shadow mode the words of the live change request (switch %s, plugin %s)',
    async (_n, write, mode) => {
      const preview = await start({ write, mode, coreShadow: true });
      await preview.save();
      await preview.run();
      expect(preview.requests).toEqual([]);
      const row = await knex('spend_audit_log')
        .where({ action: 'budget.sync', target: PROJECT })
        .orderBy('id', 'desc')
        .first();
      await knex('spend_budget_sync').del();
      const live = await start({ write });
      await live.save();
      await live.run();
      expect(preview.asked).toHaveLength(1);
      expect(preview.asked[0]).toEqual(live.asked[0]);
      expect(live.asked[0].description.includes('Hard cap asked')).toBe(write);
      expect(JSON.stringify(row).includes('webhook')).toBe(write);
    },
  );

  it('writes no cap for a soft budget that kept a margin', async () => {
    const { run, save, proposed } = await start();
    await save('SOFT');
    await knex('spend_project_policies').update({ hard_cap_margin_pct: 20 });
    await run();
    expect(proposed().file).toEqual(PLAIN);
  });

  it('says none for a project that moved to an environment without hard caps', async () => {
    const { run, save, proposed, now } = await start();
    await save();
    now.environment = 'prod';
    await run();
    expect(proposed().file.capEnforcement.provider).toBe('none');
  });

  it('writes a soft budget byte for byte as before, and drops the cap when the policy turns soft', async () => {
    const { run, save, proposed } = await start();
    await save('SOFT');
    await run();
    const soft = proposed().content;
    expect(JSON.parse(soft)).toEqual(PLAIN);
    expect(soft).not.toContain('cap');
    await knex('spend_budget_sync').del();
    await save();
    await run();
    expect(proposed().file.capMode).toBe('HARD');
    await knex('spend_budget_sync').del();
    await save('SOFT');
    await run();
    expect(proposed().content).toBe(soft);
    expect(proposed().description).toContain('No hard cap');
  });

  it('holds a newer cap setting while the request is open, and says so', async () => {
    const { run, save, requests, status } = await start();
    await save();
    await run();
    await save('SOFT');
    await run();
    // The forge answers no state for the open request: it is not proposed twice.
    expect(requests).toHaveLength(1);
    expect((await status()).status).not.toBe('SYNCED');
  });

  it('opens no change request on upgrade for the files already written', async () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const before = await start();
    await before.save();
    // As the previous version left its projects: written and merged, or waiting on a request still open.
    const [policy] = await knex('spend_project_policies');
    const ids = Array.from({ length: 40 }, (_, i) => `demo-upgrade-${i}`);
    for (const [i, id] of ids.entries()) {
      await knex('spend_project_policies').insert({
        ...policy,
        project_id: id,
        cap_mode: i % 2 ? 'HARD' : 'SOFT',
        hard_cap_margin_pct: i % 2 ? 20 : null,
      });
    }
    const [row] = await knex('spend_budget_sync');
    await knex('spend_budget_sync').del();
    await knex('spend_budget_sync').insert(
      ids.map(id => ({
        ...row,
        project_id: id,
        status: 'SYNCED',
        requested_at: at,
      })),
    );
    const after = await start();
    await after.run();
    await after.run();
    expect(after.requests).toEqual([]);
  });
});
