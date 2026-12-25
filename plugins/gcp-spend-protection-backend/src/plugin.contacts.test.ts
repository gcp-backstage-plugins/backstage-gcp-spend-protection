/** Alert contacts through the really started plugin (issue #95): settings, the policy route and what readers see. */
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';
import type { NotificationChannel } from './budgets/notificationChannelsClient';

/** The channels the plugin's simulated Monitoring holds: set before a request. */
const mockChannels = new Map<string, NotificationChannel>();
jest.mock('./budgets/notificationChannelsClient', () => {
  const actual = jest.requireActual('./budgets/notificationChannelsClient');
  return {
    ...actual,
    createSimulatedNotificationChannelsClient: () => ({
      ...actual.createSimulatedNotificationChannelsClient(),
      listEmail: async () =>
        [...mockChannels.values()].filter(c => c.type === 'email'),
    }),
  };
});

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
    email = 'dev@example.com',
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
              spec: { profile: { email }, memberOf: [] },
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

  describe('existing channels and default billing recipients (#100)', () => {
    const channel = (id: string, over: Partial<NotificationChannel> = {}) => {
      const name = `projects/demo-project-001/notificationChannels/${id}`;
      mockChannels.set(name, {
        name,
        type: 'email',
        labels: { email_address: `${id}@example.com` },
        enabled: true,
        ...over,
      });
      return name;
    };
    const OWNER = ['gcp.spend.admin.manage'];
    const projectOf = async (server: any, projectId: string) =>
      (
        await request(server)
          .get(`${BASE}/projects/${projectId}`)
          .set(...AUTH)
      ).body.project;
    /** A project the caller may configure without being FinOps. */
    const ownedProject = async (server: any) =>
      (
        await request(server)
          .get(`${BASE}/projects`)
          .set(...AUTH)
      ).body.projects.find((p: any) => p.accessLevel !== 'read')
        .projectId as string;
    /** Configure access to the payments projects in the simulated resolver, and not FinOps. */
    const startOwner = () => start({}, OWNER, 'team-payments@example.com');
    beforeEach(() => mockChannels.clear());

    it('lets the project owner refer to a channel, shown by name and never by address', async () => {
      const { server, logger } = await startOwner();
      const id = await ownedProject(server);
      const team = channel('team');
      const res = await put(server, id, {
        // The project may be named by number: the channel is found by its id.
        alertChannels: [`projects/${'1'.repeat(12)}/notificationChannels/team`],
      });
      expect(res.status).toBe(200);
      const project = await projectOf(server, id);
      expect(project.alertChannels).toEqual([{ name: team, state: null }]);
      expect(JSON.stringify([project, res.body])).not.toContain('team@');
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('team@');
    });

    it.each([
      [
        'an unknown channel',
        () => 'projects/demo-project-001/notificationChannels/none',
        'unusable_channel',
      ],
      [
        'a channel of another project',
        () => 'projects/demo-project-002/notificationChannels/team',
        'unusable_channel',
      ],
      [
        'a value that is not a channel name',
        () => 'team@example.com',
        'unusable_channel',
      ],
      [
        'a channel that is not e-mail',
        () => channel('sms', { type: 'sms' }),
        'unusable_channel',
      ],
      [
        'a channel the plugin created',
        () =>
          channel('own', {
            userLabels: { managed_by: 'gcp-spend-protection' },
          }),
        'unusable_channel',
      ],
      [
        'a channel to an address of another domain',
        () => channel('out', { labels: { email_address: 'x@other.test' } }),
        'unusable_channel',
      ],
    ])('refuses %s with 400 and writes nothing', async (_, make, reason) => {
      const { server } = await start();
      const id = await aProject(server);
      channel('team');
      const res = await put(server, id, { alertChannels: [make()] });
      expect(res.status).toBe(400);
      expect(res.body.error).toEqual({
        code: 'INVALID_REQUEST',
        message:
          'alertChannels: channel 1 cannot be used: give the name of an e-mail channel of the channel project that may be linked',
        details: { field: 'alertChannels', reason, index: 0 },
      });
      expect(await knex('spend_project_policies')).toEqual([]);
      expect(await knex('spend_alert_contacts')).toEqual([]);
    });

    it('counts channels and addresses together towards the five of a budget', async () => {
      const { server } = await start();
      const id = await aProject(server);
      const res = await put(server, id, {
        alertContacts: [1, 2, 3, 4].map(i => `u${i}@example.com`),
        alertChannels: [channel('a'), channel('b')],
      });
      expect(res.status).toBe(400);
      expect(res.body.error.details.reason).toBe('too_many');
    });

    it('counts once a channel already on the budget that is then referred to', async () => {
      const { server } = await start();
      const id = await aProject(server);
      channel('team');
      await put(server, id, { alertContacts: [] });
      await knex('spend_alert_contacts')
        .insert({
          project_id: id,
          emails: '[]',
          foreign_channels: 1,
          foreign_channel_ids: JSON.stringify(['team']),
          updated_by: 'dev@example.com',
          updated_at: new Date(),
        })
        .onConflict('project_id')
        .merge(['foreign_channels', 'foreign_channel_ids']);
      const res = await put(server, id, {
        alertContacts: [1, 2, 3, 4].map(i => `u${i}@example.com`),
        alertChannels: ['projects/demo-project-001/notificationChannels/team'],
      });
      expect(res.status).toBe(200);
    });

    it('lets whoever may set the project disable and re-enable the default recipients, audited (question 8)', async () => {
      const owner = await startOwner();
      const id = await ownedProject(owner.server);
      const audited = async () =>
        (
          await knex('spend_audit_log')
            .where('action', 'like', 'alerts.default_recipients.%')
            .orderBy('id')
        ).map(r => r.action);
      const before = (await audited()).length;
      const res = await put(owner.server, id, {
        alertContacts: ['ana@example.com'],
        disableDefaultRecipients: true,
      });
      expect(res.status).toBe(200);
      // FinOps sees it in the list.
      const admin = await start();
      expect(await projectOf(admin.server, id)).toMatchObject({
        disableDefaultRecipients: true,
      });
      expect(
        (await put(owner.server, id, { disableDefaultRecipients: false }))
          .status,
      ).toBe(200);
      expect((await audited()).slice(before)).toEqual([
        'alerts.default_recipients.disable',
        'alerts.default_recipients.enable',
      ]);
    });

    it('audits the switch also when it comes with a request above the ceiling', async () => {
      const owner = await startOwner();
      const id = await ownedProject(owner.server);
      const count = async () =>
        (
          await knex('spend_audit_log').where({
            action: 'alerts.default_recipients.disable',
          })
        ).length;
      const before = await count();
      const res = await put(owner.server, id, {
        monthlyThreshold: 5000,
        justification: 'launch',
        alertContacts: ['ana@example.com'],
        disableDefaultRecipients: true,
      });
      expect(res.status).toBe(202);
      expect(await count()).toBe(before + 1);
    });

    it('shows FinOps that the default e-mails are off, also without the configure permission (question 8)', async () => {
      const owner = await startOwner();
      const id = await ownedProject(owner.server);
      await put(owner.server, id, {
        alertContacts: ['ana@example.com'],
        disableDefaultRecipients: true,
      });
      const finops = await start({}, ['gcp.spend.project.configure']);
      const seen = await projectOf(finops.server, id);
      expect(seen).toMatchObject({ disableDefaultRecipients: true });
      expect(seen).not.toHaveProperty('alertContacts');
      expect(JSON.stringify(seen)).not.toContain('ana@');
    });

    it('does not show the switch to somebody who is neither FinOps nor may configure', async () => {
      const owner = await startOwner();
      const id = await ownedProject(owner.server);
      await put(owner.server, id, {
        alertContacts: ['ana@example.com'],
        disableDefaultRecipients: true,
      });
      const reader = await start({}, [
        'gcp.spend.project.configure',
        'gcp.spend.admin.manage',
      ]);
      const seen = await projectOf(reader.server, id);
      expect(seen).not.toHaveProperty('disableDefaultRecipients');
      expect(seen).not.toHaveProperty('defaultRecipientsDisabled');
    });

    it.each([
      ['no recipient', () => ({}), 'no_recipient'],
      [
        'only a disabled channel',
        () => ({ alertChannels: [channel('off', { enabled: false })] }),
        'no_working_recipient',
      ],
    ])('refuses to disable the defaults with %s', async (_, body, reason) => {
      const { server } = await start();
      const id = await aProject(server);
      const res = await put(server, id, {
        ...body(),
        disableDefaultRecipients: true,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.details).toMatchObject({
        field: 'disableDefaultRecipients',
        reason,
      });
      expect(await knex('spend_project_policies')).toEqual([]);
    });

    it('re-enables the defaults when the owner removes the last recipient', async () => {
      const owner = await startOwner();
      const id = await ownedProject(owner.server);
      const admin = await start();
      await put(admin.server, id, {
        alertContacts: ['ana@example.com'],
        disableDefaultRecipients: true,
      });
      expect((await put(owner.server, id, { alertContacts: [] })).status).toBe(
        200,
      );
      expect(await projectOf(owner.server, id)).toMatchObject({
        disableDefaultRecipients: false,
      });
    });

    it('accepts neither where contacts are not offered', async () => {
      const { server } = await start({ mutationMode: 'gitops' });
      const id = await aProject(server);
      for (const body of [
        { alertChannels: [channel('team')] },
        { disableDefaultRecipients: true },
      ]) {
        const res = await put(server, id, body);
        expect(res.status).toBe(400);
        expect(res.body.error.details.reason).toBe('not_offered');
      }
    });
  });
});
