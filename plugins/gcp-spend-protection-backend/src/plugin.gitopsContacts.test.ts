/**
 * Alert contacts in `mutationMode: gitops` (#99) through the started backend: the policy route, the budget-sync job,
 * gcp-core's own GitLab provider and a forge faked at the HTTP level, to read what really reaches the repository.
 */
import {
  coreServices,
  createServiceFactory,
} from '@backstage/backend-plugin-api';
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  createGcpCoreService,
  createGitlabGitOpsProvider,
  createSimulatedProjectAccessResolver,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createContactsStore } from './store/ContactsStore';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const ACTOR = 'owner@example.com';
const CONTACT = 'typed.person@example.com';
const PROJECT = 'demo-project-001';
const FORGE = '/api/v4/projects/platform%2Fbudgets';

describeWithPostgres('alert contacts in gitops mode', () => {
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
      await knex('spend_audit_log')
        .del()
        .catch(() => {});
    }
  });

  async function start(
    opts: {
      domains?: string[];
      refusal?: string;
      leftBranch?: boolean;
      /** `alerts.contacts.writeToGit`; undefined: the key is absent. */
      writeToGit?: boolean;
      api?: boolean;
      logger?: ReturnType<typeof mockServices.logger.mock>;
    } = { writeToGit: true },
  ) {
    const tasks = new Map<string, () => Promise<void>>();
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const logger = opts.logger ?? mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
    const writes: Array<{ path: string; body: any }> = [];
    const gitops = createGitlabGitOpsProvider({
      baseUrl: 'https://gitlab.example.com',
      token: 'test-token',
      shadowMode: false,
      sleep: async () => {},
      fetch: async (u, init) => {
        const { pathname } = new URL(u);
        let status = 404;
        let json: unknown;
        if (init.method === 'POST') {
          writes.push({ path: pathname, body: JSON.parse(init.body!) });
        }
        if (init.method === 'GET' && pathname === FORGE) {
          [status, json] = [200, { default_branch: 'main' }];
        } else if (pathname === `${FORGE}/repository/branches/main`) {
          [status, json] = [200, { commit: { id: 'base' } }];
        } else if (pathname === `${FORGE}/repository/commits`) {
          [status, json] = [201, { id: 'abc' }];
        } else if (pathname === `${FORGE}/merge_requests`) {
          [status, json] = [201, { iid: 7, web_url: 'https://x.test/mr/7' }];
        }
        const text = json === undefined ? '' : JSON.stringify(json);
        return { status, ok: status < 300, text: async () => text };
      },
    });
    if (opts.refusal) {
      const { refusal, leftBranch } = opts;
      gitops.openChangeRequest = async () => {
        throw new GcpCoreError(
          'UPSTREAM_ERROR',
          refusal,
          leftBranch ? { branchLeft: 'gcp-spend/x' } : undefined,
        );
      };
    }
    const domains = opts.domains ?? ['example.com'];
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
              gitops: { value: gitops },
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
                  shadowMode: false,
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
              mode: opts.api ? 'shadow' : 'active',
              mutationMode: opts.api ? 'api' : 'gitops',
              currency: 'EUR',
              gitops: { repository: 'platform/budgets' },
              alerts: {
                contacts: {
                  allowedDomains: domains,
                  ...('writeToGit' in opts && opts.writeToGit === undefined
                    ? {}
                    : { writeToGit: opts.writeToGit ?? true }),
                  ...(opts.api ? { channelProject: 'demo-project-006' } : {}),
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
            requests.map(r => ({
              result: r.permission.name.startsWith('gcp.spend.project')
                ? AuthorizeResult.ALLOW
                : AuthorizeResult.DENY,
            })),
        }).factory,
      ],
    });
    const { server } = backend;
    const save = (body: object) =>
      request(server)
        .put(`${BASE}/projects/${PROJECT}/policy`)
        .set(AUTH)
        .send({ monthlyThreshold: 100, capMode: 'SOFT', ...body });
    const sync = () => tasks.get('budget-sync')!();
    const file = () => {
      const commit = writes.find(w => w.path.endsWith('/commits'));
      return commit && JSON.parse(commit.body.actions[0].content);
    };
    const logged = () =>
      JSON.stringify(
        [logger.info, logger.warn, logger.error, logger.debug].map(
          f => f.mock.calls,
        ),
      );
    const view = async () =>
      (await request(server).get(`${BASE}/projects/${PROJECT}`).set(AUTH)).body
        .project;
    const settings = async () =>
      (await request(server).get(`${BASE}/settings`).set(AUTH)).body;
    return { backend, save, sync, file, writes, logged, view, settings };
  }

  it('writes the typed addresses in the budget file, and nowhere else', async () => {
    const t = await start();
    expect((await t.settings()).alertContacts).toEqual({
      enabled: true,
      allowedDomains: ['example.com'],
      max: 5,
    });
    expect((await t.save({ alertContacts: [CONTACT] })).status).toBe(200);
    await t.sync();

    expect(t.file().alertContacts).toEqual([CONTACT]);
    expect((await t.view()).alertContacts).toEqual([
      { email: CONTACT, state: null },
    ]);
    const mr = t.writes.find(w => w.path.endsWith('/merge_requests'))!;
    const commit = t.writes.find(w => w.path.endsWith('/commits'))!;
    for (const text of [
      mr.body.title,
      mr.body.description,
      mr.body.source_branch,
      commit.body.commit_message,
    ]) {
      expect(text).not.toContain(CONTACT);
    }
    expect(t.logged()).not.toContain(CONTACT);
    const audit = await knex('spend_audit_log').select('*');
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(CONTACT);
    await t.backend.stop();
  });

  it.each([
    ['another domain', { alertContacts: ['a@other.example.net'] }],
    ['no address', { alertContacts: ['nobody'] }],
    [
      'six addresses',
      { alertContacts: [1, 2, 3, 4, 5, 6].map(i => `a${i}@example.com`) },
    ],
    [
      'an existing channel, not offered in this mode',
      { alertChannels: [`projects/demo-project-001/notificationChannels/1`] },
    ],
  ])('refuses %s with the field, and proposes nothing', async (_name, body) => {
    const t = await start();
    const res = await t.save(body);
    expect(res.status).toBe(400);
    expect(res.body.error.details.field).toBe(Object.keys(body)[0]);
    expect(JSON.stringify(res.body)).not.toContain('@');
    await t.sync();
    expect(t.writes).toEqual([]);
    await t.backend.stop();
  });

  it('offers no contact and writes none while no domain is accepted', async () => {
    const t = await start({ domains: [] });
    expect((await t.settings()).alertContacts.enabled).toBe(false);
    expect((await t.save({ alertContacts: [CONTACT] })).status).toBe(400);
    expect((await t.save({})).status).toBe(200);
    await t.sync();
    expect(t.file()).not.toHaveProperty('alertContacts');
    await t.backend.stop();
  });

  it('writes no address whose domain is not accepted any more', async () => {
    const first = await start();
    await first.save({ alertContacts: [CONTACT] });
    await first.backend.stop();
    const t = await start({ domains: ['example.net'] });
    await t.sync();
    expect(t.file()).not.toHaveProperty('alertContacts');
    await t.backend.stop();
  });

  it('never writes to Git an address typed before this mode, and does not show it as a contact of the file', async () => {
    const t = await start();
    // As `mutationMode: api` stored it: nobody was told it would be in a repository.
    await createContactsStore(knex).setEmails(
      PROJECT,
      [CONTACT],
      ACTOR,
      new Date(),
    );
    await t.save({});
    await t.sync();
    expect(t.file()).not.toHaveProperty('alertContacts');
    expect((await t.view()).alertContacts).toEqual([]);
    await t.backend.stop();
  });

  it('keeps an address out of the state, the log and the audit when the provider quotes it in an error', async () => {
    const t = await start({
      refusal: `rejected: "alertContacts": ["${CONTACT}"]`,
    });
    await t.save({ alertContacts: [CONTACT] });
    await t.sync();
    const view = await t.view();
    expect(view.budgetSync.status).toBe('FAILED');
    expect(view.budgetSync.lastError).not.toContain(CONTACT);
    expect(t.logged()).not.toContain(CONTACT);
    expect(
      JSON.stringify(await knex('spend_audit_log').select('*')),
    ).not.toContain(CONTACT);
    await t.backend.stop();
  });

  it('still says where to look when the cause of a left branch quotes an address', async () => {
    const t = await start({
      refusal: `rejected ${CONTACT}; branch gcp-spend/x was left in platform/budgets`,
      leftBranch: true,
    });
    await t.save({ alertContacts: [CONTACT] });
    await t.sync();
    const view = await t.view();
    expect(view.budgetSync.lastError).toContain(
      `under the prefix gcp-spend/ for project ${PROJECT}`,
    );
    expect(view.budgetSync.lastError).not.toContain(CONTACT);
    expect(t.logged()).not.toContain(CONTACT);
    await t.backend.stop();
  });

  it.each([
    ['absent', undefined],
    ['false', false],
  ])(
    'offers and writes nothing while writeToGit is %s, and says at start that the option exists',
    async (_n, writeToGit) => {
      const t = await start({ writeToGit });
      expect((await t.settings()).alertContacts).toEqual({
        enabled: false,
        allowedDomains: [],
        max: 5,
      });
      expect((await t.save({ alertContacts: [CONTACT] })).status).toBe(400);
      expect((await t.save({})).status).toBe(200);
      await t.sync();
      expect(t.file()).not.toHaveProperty('alertContacts');
      expect(await t.view()).not.toHaveProperty('alertContacts');
      expect(t.logged()).toContain('alerts.contacts.writeToGit');
      await t.backend.stop();
    },
  );

  it('writes nothing of the contacts kept for Git once writeToGit is off again', async () => {
    const first = await start();
    await first.save({ alertContacts: [CONTACT] });
    await first.backend.stop();
    const t = await start({ writeToGit: false });
    await t.sync();
    expect(t.file()).not.toHaveProperty('alertContacts');
    await t.backend.stop();
  });

  it('a save in api mode takes back the leave to write to Git', async () => {
    const first = await start();
    await first.save({ alertContacts: [CONTACT] });
    await first.backend.stop();
    const api = await start({ api: true });
    expect(
      (await api.save({ alertContacts: ['other@example.com'] })).status,
    ).toBe(200);
    await api.backend.stop();
    const t = await start();
    await t.save({});
    await t.sync();
    expect(t.file()).not.toHaveProperty('alertContacts');
    await t.backend.stop();
  });

  it('writes the contacts saved with a request above the ceiling', async () => {
    const t = await start();
    await t.save({});
    const res = await t.save({
      monthlyThreshold: 9000,
      justification: 'launch',
      alertContacts: [CONTACT],
    });
    expect(res.status).toBe(202);
    await t.sync();
    expect(t.file().alertContacts).toEqual([CONTACT]);
    await t.backend.stop();
  });

  it('leaves an address out of an error that quotes it in another case', async () => {
    const t = await start({
      refusal: `rejected: ${CONTACT.toUpperCase()}`,
      writeToGit: true,
    });
    await t.save({ alertContacts: [CONTACT] });
    await t.sync();
    const { lastError } = (await t.view()).budgetSync;
    expect(lastError.toLowerCase()).not.toContain(CONTACT);
    expect(t.logged().toLowerCase()).not.toContain(CONTACT);
    await t.backend.stop();
  });

  it('says how many addresses kept from api mode a save here would replace', async () => {
    const t = await start();
    await createContactsStore(knex).setEmails(
      PROJECT,
      [CONTACT, 'b@example.com'],
      ACTOR,
      new Date(),
    );
    expect((await t.view()).apiModeContacts).toBe(2);
    await t.save({ alertContacts: ['c@example.com'] });
    expect(await t.view()).not.toHaveProperty('apiModeContacts');
    await t.backend.stop();
  });
});
