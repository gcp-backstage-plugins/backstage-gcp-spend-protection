/** Alert contacts through the really started plugin (issue #95): settings, the policy route and what readers see. */
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = ['authorization', 'Bearer mock-user-token'] as const;

describeWithPostgres('alert contacts of the plugin on PostgreSQL 16', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());

  const environments = Object.fromEntries(
    ['dev', 'staging', 'prod', 'sandbox'].map(name => [
      name,
      { maxSelfServiceThreshold: 500 },
    ]),
  );

  async function start(
    config: Record<string, unknown> = {},
    denied: string[] = [],
  ) {
    const logger = mockServices.logger.mock();
    const { server } = await startTestBackend({
      features: [
        gcpSpendProtectionPlugin,
        logger.factory,
        mockServices.database.factory({ knex }),
        mockServices.rootConfig.factory({
          data: {
            gcpSpendProtection: {
              currency: 'EUR',
              environments,
              alerts: {
                contacts: {
                  channelProject: 'demo-project-001',
                  allowedDomains: ['example.com'],
                },
              },
              ...config,
            },
          },
        }),
        catalogServiceMock.factory({
          entities: [
            {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'mock', namespace: 'default' },
              spec: { profile: { email: 'dev@example.com' }, memberOf: [] },
            },
          ],
        }),
        mockServices.permissions.mock({
          authorize: async requests =>
            requests.map(r => ({
              result: denied.includes(r.permission.name)
                ? AuthorizeResult.DENY
                : AuthorizeResult.ALLOW,
            })),
        }).factory,
      ],
    });
    return { server, logger };
  }

  async function aProject(server: any) {
    const res = await request(server)
      .get(`${BASE}/projects`)
      .set(...AUTH);
    return res.body.projects[0].projectId as string;
  }
  const put = (server: any, projectId: string, body: object) =>
    request(server)
      .put(`${BASE}/projects/${projectId}/policy`)
      .set(...AUTH)
      .send({ monthlyThreshold: 100, capMode: 'SOFT', ...body });
  const contactsOf = async (server: any, projectId: string) =>
    (
      await request(server)
        .get(`${BASE}/projects/${projectId}`)
        .set(...AUTH)
    ).body.project.alertContacts;

  beforeEach(async () => {
    if (!(await knex.schema.hasTable('spend_alert_contacts'))) return;
    await knex('spend_alert_contacts').del();
    await knex('spend_project_policies').del();
    await knex('spend_threshold_requests').del();
  });

  it('tells the form whether contacts are offered, and in which domains', async () => {
    const { server } = await start();
    const res = await request(server)
      .get(`${BASE}/settings`)
      .set(...AUTH);
    expect(res.body.alertContacts).toEqual({
      enabled: true,
      allowedDomains: ['example.com'],
      max: 5,
    });
  });

  it.each([
    ['no accepted domain', { alerts: { contacts: { allowedDomains: [] } } }],
    ['no configuration', { alerts: {} }],
    ['mutationMode gitops', { mutationMode: 'gitops' }],
  ])('offers and accepts no contact with %s', async (_, config) => {
    const { server } = await start(config);
    const settings = await request(server)
      .get(`${BASE}/settings`)
      .set(...AUTH);
    expect(settings.body.alertContacts).toEqual({
      enabled: false,
      allowedDomains: [],
      max: 5,
    });
    const id = await aProject(server);
    const res = await put(server, id, { alertContacts: ['a@example.com'] });
    expect(res.status).toBe(400);
    expect(res.body.error.details).toMatchObject({ field: 'alertContacts' });
    expect(await knex('spend_project_policies')).toEqual([]);
    // The policy alone is saved as before.
    expect((await put(server, id, {})).status).toBe(200);
  });

  it('saves normalised addresses with the policy, audits who did without the address, and logs none', async () => {
    const { server, logger } = await start();
    const id = await aProject(server);
    const res = await put(server, id, {
      alertContacts: [' Ana@Example.com', 'ana@example.com'],
    });
    expect(res.status).toBe(200);
    expect(await contactsOf(server, id)).toEqual([
      { email: 'ana@example.com', state: null },
    ]);
    const [row] = await knex('spend_audit_log')
      .where({ action: 'policy.update' })
      .orderBy('id', 'desc');
    expect(row.actor).toBe('dev@example.com');
    expect(JSON.stringify(row)).not.toContain('ana@');
    expect(JSON.stringify(row)).toContain('alertContacts');
    expect(
      JSON.stringify([
        logger.info.mock.calls,
        logger.warn.mock.calls,
        logger.error.mock.calls,
      ]),
    ).not.toContain('ana@');
    // Omitted: unchanged.
    await put(server, id, {});
    expect(await contactsOf(server, id)).toHaveLength(1);
    await put(server, id, { alertContacts: [] });
    expect(await contactsOf(server, id)).toEqual([]);
  });

  it.each([
    ['an address of another domain', ['a@other.test'], 'domain_not_accepted'],
    ['a malformed address', ['nope'], 'invalid_address'],
    [
      'a sixth address',
      [1, 2, 3, 4, 5, 6].map(i => `u${i}@example.com`),
      'too_many',
    ],
  ])('refuses %s with 400 and writes nothing', async (_, list, reason) => {
    const { server } = await start();
    const id = await aProject(server);
    const res = await put(server, id, { alertContacts: list });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_REQUEST',
      details: { field: 'alertContacts', reason },
    });
    expect(await knex('spend_project_policies')).toEqual([]);
  });

  it('counts the channels of the budget the plugin did not add', async () => {
    const { server } = await start();
    const id = await aProject(server);
    await put(server, id, { alertContacts: [] });
    await knex('spend_alert_contacts')
      .insert({
        project_id: id,
        emails: '[]',
        foreign_channels: 4,
        updated_by: 'dev@example.com',
        updated_at: new Date(),
      })
      .onConflict('project_id')
      .merge(['foreign_channels']);
    const res = await put(server, id, {
      alertContacts: ['a@example.com', 'b@example.com'],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details.reason).toBe('too_many');
  });

  it('gives no address to a caller who may not configure, on any route', async () => {
    const writer = await start();
    const id = await aProject(writer.server);
    await put(writer.server, id, { alertContacts: ['ana@example.com'] });
    const reader = await start({}, ['gcp.spend.project.configure']);
    const get = (path: string) =>
      request(reader.server)
        .get(`${BASE}${path}`)
        .set(...AUTH);
    const answers = [
      await get('/projects'),
      await get(`/projects/${id}`),
      await get('/settings'),
      await get('/requests'),
      await put(reader.server, id, { alertContacts: ['bob@example.com'] }),
    ];
    expect(answers.map(a => a.status)).toEqual([200, 200, 200, 200, 403]);
    expect(JSON.stringify(answers.map(a => a.body))).not.toContain('ana@');
    expect(answers[1].body.project).not.toHaveProperty('alertContacts');
  });
});
