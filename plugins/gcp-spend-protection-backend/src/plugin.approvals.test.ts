/**
 * Exception requests decided by FinOps (#21), through the started backend: the queue, approve with an amount and an
 * expiry, reject with a reason, never one's own request, and the same save as any other policy change.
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
  createSimulatedGitOpsProvider,
  createSimulatedProjectAccessResolver,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import request from 'supertest';
import { gcpSpendProtectionPlugin } from './plugin';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const REQUESTER = 'owner@example.com';
const FINOPS = 'finops@example.com';
const PROJECT = 'demo-project-001';

describeWithPostgres('exception requests decided by FinOps', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    for (const table of [
      'spend_cap_gate',
      'spend_budget_sync',
      'spend_request_decisions',
      'spend_threshold_requests',
      'spend_project_policies',
      'spend_audit_log',
    ]) {
      if (await knex.schema.hasTable(table)) {
        await knex(table)
          .del()
          .catch(() => {});
      }
    }
  });

  const today = (n: number) =>
    new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

  interface Options {
    admin?: boolean;
    writeHardCap?: boolean;
  }

  async function start(email: string, options: Options = {}) {
    const tasks = new Map<string, () => Promise<void>>();
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const mails: Array<{ to: string[]; subject: string; text: string }> = [];
    const down = { mail: false };
    const logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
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
              gitops: { value: createSimulatedGitOpsProvider() },
              projects: {
                value: createSimulatedProjectAccessResolver({
                  everyoneReads: false,
                  projects: [
                    {
                      projectId: PROJECT,
                      displayName: 'Project',
                      environment: 'dev',
                      labels: {},
                      grants: [{ principal: REQUESTER, level: 'configure' }],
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
                      environment: 'dev',
                      labels: {},
                    },
                  ],
                },
              },
              notifications: {
                value: {
                  send: async (m: {
                    to: string[];
                    subject: string;
                    text: string;
                  }) => {
                    if (down.mail) return { status: 'failed' };
                    mails.push(m);
                    return { status: 'sent' };
                  },
                },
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
              mode: 'active',
              mutationMode: 'gitops',
              currency: 'EUR',
              gitops: {
                repository: 'platform/budgets',
                writeHardCap: options.writeHardCap ?? false,
              },
              environments: {
                dev: {
                  maxSelfServiceThreshold: 500,
                  allowedCapModes: 'soft_or_hard',
                },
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
              spec: { profile: { email }, memberOf: [] },
            },
          ],
        }),
        mockServices.permissions.mock({
          authorize: async list =>
            list.map(r => ({
              result:
                options.admin === false &&
                r.permission.name === 'gcp.spend.admin.manage'
                  ? AuthorizeResult.DENY
                  : AuthorizeResult.ALLOW,
            })) as any,
        }).factory,
      ],
    });
    const get = (path: string) =>
      request(server).get(`${BASE}${path}`).set(AUTH);
    const post = (path: string, body: object) =>
      request(server).post(`${BASE}${path}`).set(AUTH).send(body);
    const save = (threshold: number, extra: object = {}) =>
      request(server)
        .put(`${BASE}/projects/${PROJECT}/policy`)
        .set(AUTH)
        .send({ monthlyThreshold: threshold, capMode: 'SOFT', ...extra });
    const queue = async () => (await get('/admin/exceptions')).body.requests;
    const policy = async () =>
      (await get(`/projects/${PROJECT}`)).body.project.policy;
    const expire = () => tasks.get('spend-notify')!();
    return { get, post, save, queue, policy, mails, expire, down };
  }

  /** A current policy of 400 and a pending request for 900, by the requester. */
  async function pending(extra: object = {}) {
    const owner = await start(REQUESTER, { admin: false });
    expect((await owner.save(400)).status).toBe(200);
    const res = await owner.save(900, {
      justification: 'a load test next week',
      ...extra,
    });
    expect(res.status).toBe(202);
    return owner;
  }

  const approve = (
    t: Awaited<ReturnType<typeof start>>,
    q: { id: number; version: string },
    body: object = {},
  ) =>
    t.post(`/admin/exceptions/${q.id}/approve`, {
      version: q.version,
      ...body,
    });
  const audit = async () =>
    (await knex('spend_audit_log').orderBy('id')).map(r => String(r.action));

  it('lists what waits, with what the approver needs', async () => {
    await pending();
    const finops = await start(FINOPS);
    expect(await finops.queue()).toEqual([
      expect.objectContaining({
        projectId: PROJECT,
        requesterEmail: REQUESTER,
        requestedThreshold: 900,
        currentThreshold: 400,
        ceiling: 500,
        currency: 'EUR',
        justification: 'a load test next week',
        ownRequest: false,
        changedSince: false,
      }),
    ]);
  });

  it('gives the ticket of the request', async () => {
    await pending();
    await knex('spend_threshold_requests').update({
      itsm_ticket_key: 'FIN-1',
      itsm_ticket_url: 'https://x.test/FIN-1',
    });
    const finops = await start(FINOPS);
    expect((await finops.queue())[0]).toMatchObject({
      ticketKey: 'FIN-1',
      ticketUrl: 'https://x.test/FIN-1',
    });
  });

  it('is for FinOps only', async () => {
    await pending();
    const owner = await start(REQUESTER, { admin: false });
    expect((await owner.get('/admin/exceptions')).status).toBe(403);
    expect(
      (await owner.post('/admin/exceptions/1/approve', { version: 'v' }))
        .status,
    ).toBe(403);
    expect(
      (
        await owner.post('/admin/exceptions/1/reject', {
          version: 'v',
          reason: 'r',
        })
      ).status,
    ).toBe(403);
  });

  it('approves: the policy is saved as any change, audited, and the requester told', async () => {
    await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    await knex('spend_budget_sync').del();
    expect((await approve(finops, q)).status).toBe(200);
    expect(await finops.policy()).toMatchObject({ monthlyThreshold: 900 });
    expect((await knex('spend_budget_sync').first()).status).toBe('PENDING');
    expect(await audit()).toContain('threshold_request.approve');
    expect(finops.mails).toEqual([
      expect.objectContaining({ to: [REQUESTER] }),
    ]);
    expect(finops.mails[0].text).toContain('900 EUR');
    expect(await finops.queue()).toEqual([]);
  });

  it('approves another amount than asked, and says it', async () => {
    await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    await approve(finops, q, { monthlyThreshold: 700 });
    expect(await finops.policy()).toMatchObject({ monthlyThreshold: 700 });
    expect(finops.mails[0].text).toMatch(/700 EUR.*900 EUR/s);
  });

  it('never lets somebody decide their own request', async () => {
    await pending();
    const self = await start(REQUESTER);
    const [q] = await self.queue();
    expect(q.ownRequest).toBe(true);
    const res = await approve(self, q);
    expect([res.status, res.body.error.code]).toEqual([403, 'OWN_REQUEST']);
    expect(
      (
        await self.post(`/admin/exceptions/${q.id}/reject`, {
          version: q.version,
          reason: 'no',
        })
      ).status,
    ).toBe(403);
    expect(await self.policy()).toMatchObject({ monthlyThreshold: 400 });
  });

  it('rejects only with a reason, which the requester gets', async () => {
    const owner = await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    const url = `/admin/exceptions/${q.id}/reject`;
    expect((await finops.post(url, { version: q.version })).status).toBe(400);
    expect(
      (await finops.post(url, { version: q.version, reason: '  ' })).status,
    ).toBe(400);
    expect(
      (
        await finops.post(url, {
          version: q.version,
          reason: 'use the sandbox',
        })
      ).status,
    ).toBe(200);
    expect(finops.mails[0].text).toContain('use the sandbox');
    expect(await finops.policy()).toMatchObject({ monthlyThreshold: 400 });
    expect((await owner.get('/requests')).body.requests[0]).toMatchObject({
      status: 'REJECTED',
      decisionReason: 'use the sandbox',
    });
    expect(await audit()).toContain('threshold_request.reject');
  });

  it('gives the second of two approvers the decision of the first', async () => {
    await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    const answers = await Promise.all([
      approve(finops, q),
      finops.post(`/admin/exceptions/${q.id}/reject`, {
        version: q.version,
        reason: 'no',
      }),
    ]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    expect(finops.mails).toHaveLength(1);
  });

  it('does not decide on a request its requester changed meanwhile', async () => {
    const owner = await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    await owner.save(2000, { justification: 'more' });
    const res = await approve(finops, q);
    expect([res.status, res.body.error.code]).toEqual([409, 'REQUEST_CHANGED']);
  });

  it('warns that the policy changed since the request, and approves over it only if asked', async () => {
    const owner = await pending();
    await owner.save(450);
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    expect(q).toMatchObject({ changedSince: true, currentThreshold: 450 });
    const res = await approve(finops, q);
    expect([res.status, res.body.error.code]).toEqual([409, 'POLICY_CHANGED']);
    expect((await approve(finops, q, { overChange: true })).status).toBe(200);
  });

  it('waits for the merge like any saved hard cap', async () => {
    await pending({
      capMode: 'HARD',
      hardCapMarginPct: 20,
      hardCapConfirmed: true,
    });
    const finops = await start(FINOPS, { writeHardCap: true });
    const [q] = await finops.queue();
    const res = await approve(finops, q);
    expect(res.body).toMatchObject({ waitsForMerge: true });
    expect(
      (await finops.get(`/projects/${PROJECT}`)).body.project,
    ).toMatchObject({ capChange: { state: 'waiting' } });
  });

  it('answers for a request already decided, or unknown', async () => {
    await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    await approve(finops, q);
    const again = await approve(finops, q);
    expect([again.status, again.body.error.code]).toEqual([
      409,
      'ALREADY_DECIDED',
    ]);
    expect((await approve(finops, { id: 999999, version: 'v' })).status).toBe(
      404,
    );
  });

  it('refuses an approval the environment does not allow, and leaves the request waiting', async () => {
    await pending();
    await knex('spend_threshold_requests').update({
      requested_cap_mode: 'HARD',
      requested_margin_pct: 9999,
    });
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    const res = await approve(finops, q);
    expect([res.status, res.body.error.code]).toEqual([422, 'POLICY_REJECTED']);
    expect(await finops.queue()).toHaveLength(1);
  });

  it('goes back to the ceiling, soft, when there was no policy before', async () => {
    const owner = await start(REQUESTER, { admin: false });
    await owner.save(900, { justification: 'a new project' });
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    await approve(finops, q, { expiresOn: today(10) });
    await knex('spend_request_decisions').update({ expires_on: today(-2) });
    await finops.expire();
    expect(await finops.policy()).toMatchObject({
      monthlyThreshold: 500,
      capMode: 'SOFT',
    });
  });

  it('sends again a mail that could not leave', async () => {
    await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    finops.down.mail = true;
    expect((await approve(finops, q)).status).toBe(200);
    expect(finops.mails).toEqual([]);
    finops.down.mail = false;
    await finops.expire();
    await finops.expire();
    expect(finops.mails).toHaveLength(1);
  });

  describe('with an expiry', () => {
    const inDays = today;

    it('refuses a date that is past or not a date', async () => {
      await pending();
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      for (const expiresOn of [inDays(-2), 'soon', '2026-13-40']) {
        expect((await approve(finops, q, { expiresOn })).status).toBe(400);
      }
    });

    const approved = async () => {
      const owner = await pending();
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      await approve(finops, q, { expiresOn: inDays(10) });
      finops.mails.length = 0;
      return { owner, finops };
    };
    const past = () =>
      knex('spend_request_decisions').update({ expires_on: inDays(-2) });

    it('goes back to what was before once it is past, once, and says it', async () => {
      const { finops } = await approved();
      await finops.expire();
      expect(await finops.policy()).toMatchObject({ monthlyThreshold: 900 });
      await past();
      await finops.expire();
      await finops.expire();
      expect(await finops.policy()).toMatchObject({ monthlyThreshold: 400 });
      expect(
        (await audit()).filter(a => a === 'threshold_request.expire'),
      ).toHaveLength(1);
      expect(finops.mails.filter(m => m.to[0] === REQUESTER)).toHaveLength(1);
    });

    it('leaves alone a policy saved again since', async () => {
      const { owner, finops } = await approved();
      await owner.save(300);
      await past();
      await finops.expire();
      expect(await finops.policy()).toMatchObject({ monthlyThreshold: 300 });
    });
  });
});
