/**
 * The GitOps shadow run (#126) through the started backend: gcp-core's own GitLab provider on a forge faked at the HTTP
 * level, its `openChangeRequest` replaced by one that fails on any call.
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
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const ACTOR = 'owner@example.com';
const FILE = 'terraform/billing/budgets/demo-project-001.json';
const CONTACT = 'typed.person@example.com';
const PROJECT = 'demo-project-001';
const FORGE = '/api/v4/projects/platform%2Fbudgets';

describeWithPostgres('the GitOps shadow run', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    if (await knex.schema.hasTable('spend_budget_sync')) {
      await knex('spend_budget_sync').del();
      await knex('spend_alert_contacts').del();
      await knex('spend_project_policies').del();
      await knex('spend_audit_log').del();
    }
  });

  interface Options {
    /** `gcpCore.shadowMode`; the plugin's own mode is `shadow` unless given. */
    coreShadow?: boolean;
    mode?: 'shadow' | 'active';
    /** Status the forge answers to every read. */
    forge?: number;
    /** What stands for the preview: the built-in one, none, or an adopter's that throws. */
    preview?: 'none' | 'throws' | 'quotes' | 'linked' | 'no_change';
    /** The paths the refusal of `linked` names, over the budget file. */
    paths?: string[];
    pathTemplate?: string;
    /** No `gcpCore.gitops.provider`: gcp-core's own default, its simulator. */
    simulated?: boolean;
  }

  async function start(opts: Options = {}) {
    const coreShadow = opts.coreShadow ?? true;
    const tasks = new Map<string, () => Promise<void>>();
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
    const calls: Array<{ method: string; path: string }> = [];
    const gitops = createGitlabGitOpsProvider({
      baseUrl: 'https://gitlab.example.com',
      token: 'test-token',
      shadowMode: coreShadow,
      sleep: async () => {},
      fetch: async (u, init) => {
        const { pathname } = new URL(u);
        calls.push({ method: init.method, path: pathname });
        let status = 404;
        let json: unknown;
        if (opts.forge) status = opts.forge;
        else if (pathname === FORGE) {
          [status, json] = [200, { default_branch: 'main' }];
        } else if (pathname === `${FORGE}/repository/branches/main`) {
          [status, json] = [200, { commit: { id: 'base' } }];
        } else if (pathname === `${FORGE}/repository/tree`) {
          [status, json] = [200, []];
        }
        const text = json === undefined ? '' : JSON.stringify(json);
        return {
          status,
          ok: status < 300,
          headers: { get: () => null },
          text: async () => text,
        };
      },
    });
    const opened = jest.fn(async () => {
      throw new Error('openChangeRequest was called in shadow mode');
    });
    gitops.openChangeRequest = opened;
    // A provider of the adopter: a copy of a built-in one carries no preview (gcp-core).
    const provider =
      opts.preview === undefined
        ? gitops
        : {
            ...gitops,
            ...(opts.preview === 'throws'
              ? {
                  previewChangeRequest: async () => {
                    throw new Error('boom at db.example.com');
                  },
                }
              : {}),
            ...(opts.preview === 'quotes'
              ? {
                  previewChangeRequest: async () => ({
                    status: 'refused' as const,
                    files: [],
                    notChecked: [],
                    refusal: {
                      reason: 'invalid_request' as const,
                      code: 'INVALID_REQUEST' as const,
                      message: `rejected: "alertContacts": ["${CONTACT}"]`,
                    },
                  }),
                }
              : {}),
            ...(opts.preview === 'linked'
              ? {
                  previewChangeRequest: async () => ({
                    status: 'refused' as const,
                    files: [],
                    notChecked: [],
                    refusal: {
                      reason: 'symlink' as const,
                      code: 'INVALID_REQUEST' as const,
                      message: `${FILE} is a symbolic link`,
                      paths: opts.paths ?? [FILE],
                    },
                  }),
                }
              : {}),
            ...(opts.preview === 'no_change'
              ? {
                  previewChangeRequest: async () => ({
                    status: 'no_change' as const,
                    files: [],
                    notChecked: ['write_access' as const],
                  }),
                }
              : {}),
          };
    const backend = await startTestBackend({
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
              ...(opts.simulated ? {} : { gitops: { value: provider } }),
              projects: {
                value: createSimulatedProjectAccessResolver({
                  everyoneReads: false,
                  projects: [
                    {
                      projectId: PROJECT,
                      displayName: 'Project',
                      environment: 'dev',
                      labels: {},
                      grants: [{ principal: ACTOR, level: 'configure' }],
                    },
                  ],
                }),
              },
              settings: {
                value: {
                  ...core.settings,
                  shadowMode: coreShadow,
                  gitopsProvider: opts.simulated ? 'simulated' : 'gitlab',
                },
              },
            });
          },
        }),
        mockServices.database.factory({ knex }),
        mockServices.rootConfig.factory({
          data: {
            gcpSpendProtection: {
              mode: opts.mode ?? 'shadow',
              mutationMode: 'gitops',
              currency: 'EUR',
              gitops: {
                repository: 'platform/budgets',
                // Where `FILE` is: a path long enough for the error filter to hide it in a message.
                pathTemplate:
                  opts.pathTemplate ??
                  'terraform/billing/budgets/{projectId}.json',
              },
              alerts: {
                contacts: {
                  allowedDomains: ['example.com'],
                  writeToGit: true,
                },
              },
              environments: { dev: { maxSelfServiceThreshold: 5000 } },
            },
          },
        }),
        catalogServiceMock.factory({
          entities: [
            {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'mock', namespace: 'default' },
              spec: { profile: { email: ACTOR }, memberOf: [] },
            },
          ],
        }),
        mockServices.permissions.mock({
          authorize: async requests =>
            requests.map(() => ({ result: AuthorizeResult.ALLOW })),
        }).factory,
      ],
    });
    const { server } = backend;
    const saveAndSync = async (alertContacts?: string[]) => {
      const res = await request(server)
        .put(`${BASE}/projects/${PROJECT}/policy`)
        .set(AUTH)
        .send({
          monthlyThreshold: 100,
          capMode: 'SOFT',
          ...(alertContacts ? { alertContacts } : {}),
        });
      expect(res.status).toBe(200);
      await tasks.get('budget-sync')!();
      const [row] = await knex('spend_budget_sync').select('*');
      return { status: row.status, error: row.last_error as string };
    };
    const audited = async () =>
      (await knex('spend_audit_log').where({ action: 'budget.sync' })).map(
        r => r.details_json,
      );
    const logged = () =>
      JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls]);
    const view = async () =>
      (await request(server).get(`${BASE}/projects/${PROJECT}`).set(AUTH)).body
        .project;
    const sync = () => tasks.get('budget-sync')!();
    return { backend, calls, opened, saveAndSync, audited, logged, view, sync };
  }

  it('reads the repository and writes nothing, and says what no read tests', async () => {
    const t = await start();
    const { status, error } = await t.saveAndSync();
    expect(status).toBe('SHADOW');
    for (const part of [
      'the change request would be opened',
      'write_access',
      'repository_rules',
    ]) {
      expect(error).toContain(part);
    }
    expect(t.calls.length).toBeGreaterThan(0);
    expect(t.calls.filter(c => c.method !== 'GET')).toEqual([]);
    expect(t.opened).not.toHaveBeenCalled();
    expect(await t.audited()).toMatchObject([{ preview: 'ready' }]);
    await t.backend.stop();
  });

  it.each([
    [401, 'unauthorised'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [500, 'unavailable'],
  ])(
    'tells a forge answering %i with its reason, in the state and the audit',
    async (forge, reason) => {
      const t = await start({ forge });
      const { status, error } = await t.saveAndSync();
      expect(status).toBe('FAILED');
      expect(error).toContain(`refused (${reason})`);
      expect(await t.audited()).toMatchObject([{ preview: 'refused', reason }]);
      expect(t.logged()).toContain(reason);
      expect(t.opened).not.toHaveBeenCalled();
      await t.backend.stop();
    },
  );

  it('says the repository was not checked with a provider that has no preview', async () => {
    const t = await start({ preview: 'none' });
    const { status, error } = await t.saveAndSync();
    expect(status).toBe('SHADOW');
    expect(error).toContain('not checked');
    expect(t.calls).toEqual([]);
    expect(t.opened).not.toHaveBeenCalled();
    await t.backend.stop();
  });

  it('fails the sync when a preview of an adopter throws, without its text', async () => {
    const t = await start({ preview: 'throws' });
    const { status, error } = await t.saveAndSync();
    expect(status).toBe('FAILED');
    expect(error).not.toContain('example.com');
    expect(t.opened).not.toHaveBeenCalled();
    await t.backend.stop();
  });

  it('keeps an alert contact out of the state, the log and the audit when a refusal quotes it', async () => {
    const t = await start({ preview: 'quotes' });
    const { status, error } = await t.saveAndSync([CONTACT]);
    expect(status).toBe('FAILED');
    expect(error).toContain('quotes an alert contact');
    expect(
      error + t.logged() + JSON.stringify(await t.audited()),
    ).not.toContain(CONTACT);
    await t.backend.stop();
  });

  it("says nothing was tested with gcp-core's simulated provider, in the state, the API and the audit", async () => {
    const t = await start({ simulated: true });
    const { status, error } = await t.saveAndSync();
    expect(status).toBe('SHADOW');
    const api = await t.view();
    for (const text of [error, api.budgetSync.lastError]) {
      expect(text).toContain(
        'the Git provider is simulated, nothing was tested',
      );
      expect(text).toContain('gcpCore.gitops.provider');
      expect(text).not.toMatch(/was read|would be opened/);
    }
    expect(await t.audited()).toMatchObject([{ preview: 'simulated' }]);
    await t.backend.stop();
  });

  it('shows the path of a refused file, which the error filter hides in a message', async () => {
    const t = await start({ preview: 'linked' });
    const { error } = await t.saveAndSync();
    expect(error).toContain('refused (symlink)');
    expect(error).toContain(`file: ${FILE}`);
    expect((await t.view()).budgetSync.lastError).toContain(FILE);
    expect(await t.audited()).toMatchObject([{ file: FILE }]);
    expect(t.logged()).toContain(FILE);
    const [row] = await knex('spend_audit_log').where({
      action: 'budget.sync',
    });
    expect(row.dry_run).toBe(true);
    await t.backend.stop();
  });

  it('shows a parent directory of the budget file as it is', async () => {
    const parent = 'terraform/billing/budgets-of-all-the-projects';
    const t = await start({
      preview: 'linked',
      paths: [parent],
      pathTemplate: `${parent}/{projectId}.json`,
    });
    const { error } = await t.saveAndSync();
    expect(error).toContain(`file: ${parent}`);
    await t.backend.stop();
  });

  it('filters a path that is neither the budget file nor above it', async () => {
    const address = 'somebody.else@example.net';
    const token = 'glpat-0123456789abcdefghij0123456789';
    const t = await start({
      preview: 'linked',
      paths: [`notes/${address}`, `keys/${token}`, `${FILE}.bak/${token}`],
    });
    const { error } = await t.saveAndSync();
    const said =
      error +
      t.logged() +
      JSON.stringify(await t.audited()) +
      (await t.view()).budgetSync.lastError;
    expect(said).not.toContain(address);
    expect(said).not.toContain(token);
    expect(error).toContain('refused (symlink)');
    expect(error).not.toContain('(file: ');
    expect((await t.audited())[0]).not.toHaveProperty('file');
    await t.backend.stop();
  });

  it('with gcp-core in shadow mode, still looks at an open request', async () => {
    const t = await start();
    await t.saveAndSync();
    await knex('spend_budget_sync').update({
      status: 'AWAITING_MERGE',
      next_attempt_at: new Date(0),
      change_request_json: JSON.stringify({
        repository: 'platform/budgets',
        id: '7',
        url: 'https://git.example.com/mr/7',
        branch: 'b',
      }),
      change_request_for: knex.ref('requested_at'),
    });
    t.calls.length = 0;
    await t.sync();
    expect(t.calls).toEqual([
      { method: 'GET', path: `${FORGE}/merge_requests/7` },
    ]);
    await t.backend.stop();
  });

  it('says that the file already holds the budget', async () => {
    const t = await start({ preview: 'no_change' });
    const { error } = await t.saveAndSync();
    expect(error).toContain('the file already holds this budget');
    expect(error).not.toContain('would be opened');
    await t.backend.stop();
  });

  it("with only the plugin's switch on, reads nothing, not even an open request", async () => {
    const t = await start({ coreShadow: false });
    await t.saveAndSync();
    await knex('spend_budget_sync').update({
      status: 'AWAITING_MERGE',
      next_attempt_at: new Date(0),
      change_request_json: JSON.stringify({
        repository: 'platform/budgets',
        id: '7',
        url: 'https://git.example.com/mr/7',
        branch: 'b',
      }),
      change_request_for: knex.ref('requested_at'),
    });
    await t.sync();
    expect(t.calls).toEqual([]);
    const [row] = await knex('spend_budget_sync');
    expect(row.status).toBe('SHADOW');
    // Kept for when the plugin goes live: it is polled then, never opened twice.
    expect(row.change_request_json).toMatchObject({ id: '7' });
    await t.backend.stop();
  });

  it('with gcp-core shadow mode off, calls nothing, and says so at start', async () => {
    const t = await start({ coreShadow: false });
    const { status } = await t.saveAndSync();
    expect(status).toBe('SHADOW');
    expect(t.calls).toEqual([]);
    expect(t.opened).not.toHaveBeenCalled();
    expect(t.logged()).toContain(
      'neither the token nor the budget file is tested',
    );
    expect(t.logged()).toContain('set gcpCore.shadowMode: true to test them');
    await t.backend.stop();
  });

  it.each([
    ['gcp-core shadow mode on', {}],
    ['live', { coreShadow: false, mode: 'active' as const }],
  ])('says nothing of the kind at start with %s', async (_n, opts) => {
    const t = await start(opts);
    expect(t.logged()).not.toContain(
      'neither the token nor the budget file is tested',
    );
    await t.backend.stop();
  });
});
