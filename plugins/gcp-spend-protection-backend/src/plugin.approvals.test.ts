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
import {
  addDays,
  billingDay,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { gcpSpendProtectionPlugin } from './plugin';
import { createCapGateStore } from './store/CapGateStore';
import { createRequestDecisions } from './store/RequestDecisions';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const REQUESTER = 'owner@example.com';
const FINOPS = 'finops@example.com';
const PROJECT = 'demo-project-001';
const OTHER = 'demo-project-002';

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
      'spend_cost_daily',
      'spend_caps',
    ]) {
      if (await knex.schema.hasTable(table)) {
        await knex(table)
          .del()
          .catch(() => {});
      }
    }
  });

  // A clock of the test: the days are billing days (US Pacific), which are not the UTC ones between 00:00 and 08:00.
  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date(`2026-06-15T${process.env.TEST_CLOCK ?? '02:00'}:00Z`),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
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

  const today = (n: number) => addDays(billingDay(new Date()), n);

  interface Options {
    admin?: boolean;
    writeHardCap?: boolean;
    mode?: 'shadow' | 'active';
    exceptions?: object;
    recipients?: string[];
  }

  async function start(email: string, options: Options = {}) {
    const tasks = new Map<string, () => Promise<void>>();
    const scheduler = mockServices.scheduler.mock();
    scheduler.scheduleTask.mockImplementation(async task => {
      tasks.set(task.id, task.fn as () => Promise<void>);
    });
    const mails: Array<{ to: string[]; subject: string; text: string }> = [];
    const down = {
      mail: false,
      mailError: undefined as string | undefined,
      mailThrows: false,
      skip: undefined as string | undefined,
      inventory: false,
    };
    const inventoryReads = { count: 0 };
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
                  listProjects: async () => {
                    inventoryReads.count++;
                    if (down.inventory) throw new Error('inventory is down');
                    return [PROJECT, OTHER].map(projectId => ({
                      projectId,
                      displayName: 'Project',
                      environment: 'dev',
                      labels: {},
                    }));
                  },
                },
              },
              notifications: {
                value: {
                  send: async (m: {
                    to: string[];
                    subject: string;
                    text: string;
                  }) => {
                    if (down.mailThrows) {
                      throw new Error(`550 refused ${m.to.join(',')}`);
                    }
                    if (down.skip) {
                      return { status: 'skipped', reason: down.skip };
                    }
                    if (down.mail) {
                      return { status: 'failed', error: down.mailError };
                    }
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
              mutationMode: 'gitops',
              currency: 'EUR',
              mode: options.mode ?? 'active',
              notifications: {
                finopsRecipients: options.recipients ?? [FINOPS],
              },
              exceptions: options.exceptions ?? {},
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
    // What a person does comes after what was done before, also on a clock that moves only when told.
    const later = () => jest.setSystemTime(Date.now() + 1000);
    const post = (path: string, body: object) => {
      later();
      return request(server).post(`${BASE}${path}`).set(AUTH).send(body);
    };
    const save = (threshold: number, extra: object = {}) => {
      later();
      return request(server)
        .put(`${BASE}/projects/${PROJECT}/policy`)
        .set(AUTH)
        .send({ monthlyThreshold: threshold, capMode: 'SOFT', ...extra });
    };
    const queue = async () => (await get('/admin/exceptions')).body.requests;
    const policy = async () =>
      (await get(`/projects/${PROJECT}`)).body.project.policy;
    const expire = () => tasks.get('spend-notify')!();
    return {
      get,
      post,
      save,
      queue,
      policy,
      mails,
      expire,
      down,
      inventoryReads,
      logger,
    };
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

  describe('a decision on your own request (owner, 2026-12-28)', () => {
    const OTHER_APPROVER = 'finops-2@example.com';
    const own = async (options: Options = {}) => {
      await pending();
      const self = await start(REQUESTER, {
        recipients: [FINOPS, REQUESTER, OTHER_APPROVER],
        ...options,
      });
      const [q] = await self.queue();
      expect(q.ownRequest).toBe(true);
      return { self, q };
    };
    const audited = async (action: string) => {
      const [row] = await knex('spend_audit_log').where({ action });
      return { actor: row.actor, details: row.details_json };
    };

    it('is taken as any other, recorded as such and told to the other approvers', async () => {
      const { self, q } = await own();
      expect((await approve(self, q)).status).toBe(200);
      expect(await self.policy()).toMatchObject({ monthlyThreshold: 900 });
      const row = await audited('threshold_request.approve');
      expect(row.actor).toBe(REQUESTER);
      expect(row.details).toMatchObject({ ownRequest: true });
      expect(self.mails).toEqual([
        expect.objectContaining({
          to: [REQUESTER, FINOPS, OTHER_APPROVER],
          subject: `Budget exception approved for ${PROJECT}`,
          text: `${REQUESTER} approved their own request on ${PROJECT}: the monthly threshold is 900 EUR.`,
        }),
      ]);
      expect((await self.get('/requests')).body.requests[0]).toMatchObject({
        ownDecision: true,
      });
    });

    it('still needs a reason to be refused', async () => {
      const { self, q } = await own();
      const url = `/admin/exceptions/${q.id}/reject`;
      expect((await self.post(url, { version: q.version })).status).toBe(400);
      expect(
        (await self.post(url, { version: q.version, reason: 'not needed' }))
          .status,
      ).toBe(200);
      expect((await audited('threshold_request.reject')).details).toMatchObject(
        {
          ownRequest: true,
        },
      );
      expect(self.mails[0].to).toEqual([REQUESTER, FINOPS, OTHER_APPROVER]);
      expect(self.mails[0].text).toBe(
        `${REQUESTER} refused their own request of 900 on ${PROJECT}.\nReason: not needed`,
      );
    });

    it('can be closed as settled, on the same terms', async () => {
      const { self, q } = await own();
      const url = `/admin/exceptions/${q.id}/settle`;
      expect(
        (await self.post(url, { version: q.version, given: false })).status,
      ).toBe(400);
      expect(
        (await self.post(url, { version: q.version, reason: 'dropped' }))
          .status,
      ).toBe(200);
      expect((await audited('threshold_request.settle')).details).toMatchObject(
        {
          ownRequest: true,
        },
      );
      expect(self.mails[0].to).toEqual([REQUESTER, FINOPS, OTHER_APPROVER]);
      expect(self.mails[0].text).toContain(
        `${REQUESTER} closed their own request of 900 EUR on ${PROJECT}`,
      );
    });

    it('tells nobody else where there is no other approver', async () => {
      const { self, q } = await own({ recipients: [REQUESTER] });
      await approve(self, q);
      expect(self.mails[0].to).toEqual([REQUESTER]);
    });

    it('tells each approver once when a hard cap also comes back', async () => {
      const owner = await start(REQUESTER, { admin: false });
      const hardCap = {
        capMode: 'HARD',
        hardCapMarginPct: 20,
        hardCapConfirmed: true,
      };
      expect((await owner.save(400, hardCap)).status).toBe(200);
      await owner.save(900, { justification: 'x' });
      const self = await start(REQUESTER);
      const [q] = await self.queue();
      await approve(self, q, { expiresOn: today(10) });
      expect(self.mails[0].to).toEqual([REQUESTER, FINOPS]);
      expect(self.mails[0].text).toContain('their own request');
      expect(self.mails[0].text).toContain('the hard cap comes back');
    });

    it('says what they asked for when they approve another amount', async () => {
      const { self, q } = await own();
      await approve(self, q, { monthlyThreshold: 700 });
      expect(self.mails[0].text).toMatch(
        /approved their own request.*700 EUR.*They asked for 900 EUR\./s,
      );
    });

    it('writes to a requester who is also an approver once', async () => {
      const owner = await start(REQUESTER, { admin: false });
      const hardCap = {
        capMode: 'HARD',
        hardCapMarginPct: 20,
        hardCapConfirmed: true,
      };
      expect((await owner.save(400, hardCap)).status).toBe(200);
      await owner.save(900, { justification: 'x' });
      const finops = await start(FINOPS, {
        recipients: [FINOPS, REQUESTER],
      });
      await approve(finops, (await finops.queue())[0], {
        expiresOn: today(10),
      });
      expect(finops.mails[0].to).toEqual([REQUESTER, FINOPS]);
    });

    it.each([
      ['approve', {}],
      ['reject', { reason: 'no' }],
      ['settle', { reason: 'no' }],
    ])(
      'does not mail the other approvers when somebody else decides: %s',
      async (decision, body) => {
        await pending();
        const finops = await start(FINOPS, {
          recipients: [FINOPS, OTHER_APPROVER],
        });
        const [q] = await finops.queue();
        const res = await finops.post(`/admin/exceptions/${q.id}/${decision}`, {
          version: q.version,
          ...body,
        });
        expect(res.status).toBe(200);
        expect(finops.mails.map(m => m.to)).toEqual([[REQUESTER]]);
      },
    );

    describe('whose mail has not left yet', () => {
      const held = async (expiresOn: string) => {
        const { self, q } = await own();
        self.down.mail = true;
        await approve(self, q, { expiresOn });
        expect(self.mails).toEqual([]);
        return self;
      };
      const EVERYONE = [REQUESTER, FINOPS, OTHER_APPROVER];

      it('still tells the other approvers when the exception ends first', async () => {
        const self = await held(today(0));
        self.down.mail = false;
        await nextDay(self);
        expect(self.mails).toHaveLength(1);
        expect(self.mails[0]).toMatchObject({
          to: EVERYONE,
          subject: `Budget exception of ${PROJECT} has ended`,
        });
        expect(self.mails[0].text).toMatch(
          /approved their own request.*was given until/s,
        );
      });

      it('still tells them when another exception replaces it first', async () => {
        const self = await held(today(5));
        const owner = await start(REQUESTER, { admin: false });
        await owner.save(1000, { justification: 'more' });
        const finops = await start(FINOPS);
        finops.down.mail = true;
        await approve(finops, (await finops.queue())[0], {
          expiresOn: today(9),
          overChange: true,
        });
        self.down.mail = false;
        await self.expire();
        const [replaced] = self.mails.filter(m =>
          m.subject.includes('replaced'),
        );
        expect(replaced.to).toEqual(EVERYONE);
        expect(replaced.text).toMatch(
          /approved their own request.*approved a later exception/s,
        );
      });

      it('writes to nobody else once it has left', async () => {
        const { self, q } = await own();
        await approve(self, q, { expiresOn: today(0) });
        self.mails.length = 0;
        await nextDay(self);
        expect(self.mails.map(m => m.to)).toEqual([[REQUESTER]]);
        expect(self.mails[0].text).not.toContain('their own request');
      });
    });

    it('is not for somebody without the permission', async () => {
      await pending();
      const owner = await start(REQUESTER, { admin: false });
      const [row] = await knex('spend_threshold_requests');
      const res = await owner.post(`/admin/exceptions/${row.id}/approve`, {
        version: row.created_at.toISOString(),
      });
      expect([res.status, res.body.error.code]).toEqual([403, 'FORBIDDEN']);
    });

    it('says of somebody else’s request that it was not their own', async () => {
      await pending();
      const finops = await start(FINOPS);
      await approve(finops, (await finops.queue())[0]);
      expect(
        (await audited('threshold_request.approve')).details,
      ).toMatchObject({ ownRequest: false });
      expect(finops.mails[0].to).toEqual([REQUESTER]);
      expect(finops.mails[0].text).toContain('approved your request');
      const owner = await start(REQUESTER, { admin: false });
      expect((await owner.get('/requests')).body.requests[0]).toMatchObject({
        ownDecision: false,
      });
    });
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

  type Server = Awaited<ReturnType<typeof start>>;

  /** A request of `amount` by the owner, approved by FinOps, with a last day `days` from now or none. */
  async function grant(
    owner: Server,
    finops: Server,
    amount: number,
    days?: number,
    extra: object = {},
  ) {
    const asked = await owner.save(amount, {
      justification: `for ${amount}`,
      ...extra,
    });
    expect(asked.status).toBe(202);
    const q = (await finops.queue()).find((r: any) => r.projectId === PROJECT);
    const res = await approve(finops, q, {
      overChange: true,
      ...(days === undefined ? {} : { expiresOn: today(days) }),
    });
    expect(res.status).toBe(200);
  }

  const saved = async (t: Server, amount: number, extra: object = {}) =>
    expect((await t.save(amount, extra)).status).toBe(200);

  /** One day passes, then the job runs. */
  async function nextDay(t: Server) {
    jest.setSystemTime(Date.now() + 86_400_000);
    await t.expire();
  }
  const threshold = async (t: Server) =>
    (await t.policy()).monthlyThreshold as number;

  describe('with exceptions that follow one another', () => {
    it('ends with what applied before the first, or what a person saved since', async () => {
      const owner = await start(REQUESTER, { admin: false });
      const finops = await start(FINOPS);
      let seed = 20261227;
      const random = (n: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
      };
      for (let run = 0; run < 14; run++) {
        for (const table of [
          'spend_request_decisions',
          'spend_threshold_requests',
          'spend_project_policies',
        ]) {
          await knex(table).del();
        }
        expect((await owner.save(400)).status).toBe(200);
        let base = 400;
        let current = 400;
        let chain: Array<{ amount: number; left: number }> = [];
        const steps: string[] = [];
        const check = async () =>
          expect({ run, steps, now: await threshold(owner) }).toEqual({
            run,
            steps,
            now: current,
          });
        const pass = async () => {
          finops.mails.length = 0;
          const before = chain.length;
          chain = chain
            .map(c => ({ ...c, left: c.left - 1 }))
            .filter(c => c.left >= 0);
          if (before > chain.length) {
            current = chain.at(-1)?.amount ?? base;
          }
          steps.push('day');
          await nextDay(finops);
          await check();
          // What the requester is told is what applies.
          const said = finops.mails
            .map(m => /threshold is (?:back to )?(\d+)/.exec(m.text)?.[1])
            .filter(Boolean)
            .map(Number);
          expect({ steps, said }).toEqual({
            steps,
            said: said.map(() => current),
          });
        };
        for (let step = 0; step < 7; step++) {
          const op = random(10);
          const amount = 600 + run * 20 + step;
          if (op < 5) {
            const left = op === 4 ? undefined : random(4);
            if (!chain.length) base = current;
            chain = left === undefined ? [] : [...chain, { amount, left }];
            current = amount;
            steps.push(`grant ${amount} ${left ?? 'for ever'}`);
            await grant(owner, finops, amount, left);
          } else if (op < 6) {
            current = 100 + step;
            chain = [];
            steps.push(`save ${current}`);
            await saved(owner, current);
          } else {
            await pass();
            continue;
          }
          await check();
        }
        while (chain.length) await pass();
        await pass();
      }
    }, 120_000);

    it('keeps the first base and tells the first requester their exception was replaced', async () => {
      const owner = await pending();
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      await approve(finops, q, { expiresOn: today(2) });
      finops.mails.length = 0;
      await grant(owner, finops, 1000, 5);
      expect(finops.mails.map(m => m.subject)).toContain(
        `Budget exception of ${PROJECT} was replaced`,
      );
      for (let i = 0; i < 3; i++) await nextDay(finops);
      expect(await threshold(finops)).toBe(1000);
      for (let i = 0; i < 3; i++) await nextDay(finops);
      expect(await threshold(finops)).toBe(400);
    });

    it('writes nothing when the end of an earlier one changes nothing', async () => {
      const owner = await pending();
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      await approve(finops, q, { expiresOn: today(0) });
      await grant(owner, finops, 1000, 9);
      await knex('spend_budget_sync').del();
      await nextDay(finops);
      expect(await threshold(finops)).toBe(1000);
      expect(await knex('spend_budget_sync')).toEqual([]);
    });

    it('holds through its last day', async () => {
      await pending();
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      await approve(finops, q, { expiresOn: today(0) });
      await finops.expire();
      expect(await threshold(finops)).toBe(900);
      await nextDay(finops);
      expect(await threshold(finops)).toBe(400);
    });

    it('says to the requester that a policy saved since stays', async () => {
      const owner = await pending();
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      await approve(finops, q, { expiresOn: today(0) });
      await owner.save(300);
      finops.mails.length = 0;
      await nextDay(finops);
      expect(finops.mails).toHaveLength(1);
      expect(finops.mails[0].text).toMatch(/saved again.*stays.*300 EUR/);
    });
  });

  describe('with a hard cap that comes back', () => {
    const spend = (netCost: number) =>
      knex('spend_cost_daily').insert({
        project_id: PROJECT,
        usage_date: today(0),
        net_cost: netCost,
      });
    const HARD = {
      capMode: 'HARD',
      hardCapMarginPct: 20,
      hardCapConfirmed: true,
    };
    /** A hard cap of 400 (stops at 480), then a soft exception of 900 until `days` from now. */
    async function lifted(days: number, options: Options = {}) {
      const owner = await start(REQUESTER, { admin: false });
      expect((await owner.save(400, HARD)).status).toBe(200);
      await spend(700);
      const finops = await start(FINOPS, options);
      expect(
        (await owner.save(900, { justification: 'a load test' })).status,
      ).toBe(202);
      const [q] = await finops.queue();
      expect(
        (await approve(finops, q, { expiresOn: today(days) })).status,
      ).toBe(200);
      return { owner, finops, q };
    }

    it('gives the approver what the decision needs', async () => {
      const owner = await start(REQUESTER, { admin: false });
      expect((await owner.save(400, HARD)).status).toBe(200);
      await spend(700);
      await owner.save(900, { justification: 'x', ...HARD });
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      expect(q).toMatchObject({
        environment: 'dev',
        environmentKnown: true,
        spendToDate: 700,
        requestedMarginPct: 20,
        currentStopsAt: 480,
        exceptions: {
          base: { monthlyThreshold: 400, capMode: 'HARD' },
          running: [],
        },
      });
    });

    it('tells FinOps and the requester in the approval mail', async () => {
      const { finops } = await lifted(10);
      const [mail] = finops.mails;
      expect(mail.to).toEqual([REQUESTER, FINOPS]);
      expect(mail.text).toContain(`On ${today(11)}`);
      expect(mail.text).toContain('reaches 480 EUR');
      expect(mail.text).toContain('Spent so far this month: 700 EUR');
      expect(mail.text).toContain('already above');
    });

    it('tells them again three days before, once', async () => {
      const { finops } = await lifted(5);
      finops.mails.length = 0;
      await finops.expire();
      expect(finops.mails).toEqual([]);
      await nextDay(finops);
      await nextDay(finops);
      await finops.expire();
      expect(finops.mails).toEqual([]);
      // The spend of the month the notice leaves in, which may be the next one.
      await knex('spend_cost_daily').del();
      await knex('spend_cost_daily').insert({
        project_id: PROJECT,
        usage_date: today(1),
        net_cost: 700,
      });
      await nextDay(finops);
      await finops.expire();
      expect(finops.mails).toHaveLength(1);
      expect(finops.mails[0].to).toEqual([REQUESTER, FINOPS]);
      expect(finops.mails[0].subject).toContain('comes back');
      expect(finops.mails[0].text).toContain('480 EUR');
      expect(finops.mails[0].text).toContain('700 EUR');
    });

    it('takes the number of days of the notice from the configuration', async () => {
      const { finops } = await lifted(5, {
        exceptions: { capReturnReminderDays: 8 },
      });
      // The end is within the notice: the approval mail was it.
      finops.mails.length = 0;
      await finops.expire();
      expect(finops.mails).toEqual([]);
      const again = await start(FINOPS, {
        exceptions: { capReturnReminderDays: 1 },
      });
      for (let i = 0; i < 4; i++) await nextDay(again);
      expect(again.mails).toEqual([]);
    });

    it('tries again a notice that could not leave', async () => {
      const { finops } = await lifted(5);
      finops.mails.length = 0;
      finops.down.mail = true;
      for (let i = 0; i < 3; i++) await nextDay(finops);
      finops.down.mail = false;
      finops.down.mailThrows = true;
      await finops.expire();
      finops.down.mailThrows = false;
      await finops.expire();
      expect(finops.mails).toHaveLength(1);
    });

    it('says already above at the very amount spent', async () => {
      const owner = await start(REQUESTER, { admin: false });
      expect((await owner.save(400, HARD)).status).toBe(200);
      await spend(480);
      await owner.save(900, { justification: 'x' });
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      await approve(finops, q, { expiresOn: today(10) });
      expect(finops.mails[0].text).toContain('already above');
    });

    it('counts the spend of the billing month only', async () => {
      const first = `${today(0).slice(0, 7)}-01`;
      await knex('spend_cost_daily').insert([
        { project_id: PROJECT, usage_date: today(-40), net_cost: 5000 },
        { project_id: PROJECT, usage_date: first, net_cost: 10 },
      ]);
      await pending();
      const finops = await start(FINOPS);
      expect((await finops.queue())[0].spendToDate).toBe(10);
    });

    it('gives no notice of an end that a later exception covers, nor of one that brings no cap', async () => {
      const { owner, finops } = await lifted(5);
      await grant(owner, finops, 1000, 20);
      finops.mails.length = 0;
      await nextDay(finops);
      await nextDay(finops);
      await nextDay(finops);
      expect(finops.mails).toEqual([]);

      await knex('spend_request_decisions').del();
      expect((await owner.save(300)).status).toBe(200);
      await grant(owner, finops, 1200, 2);
      finops.mails.length = 0;
      await finops.expire();
      expect(finops.mails).toEqual([]);
    });

    it('gives no notice when the policy was saved since', async () => {
      const { owner, finops } = await lifted(5);
      await owner.save(300);
      finops.mails.length = 0;
      for (let i = 0; i < 3; i++) await nextDay(finops);
      expect(finops.mails).toEqual([]);
    });

    it('says the cap is back when the exception ends', async () => {
      const { finops } = await lifted(0);
      finops.mails.length = 0;
      await nextDay(finops);
      expect(finops.mails[0].text).toContain('reaches 480 EUR');
    });
  });

  describe('with a hard cap that comes back whatever brings it', () => {
    const hard = {
      capMode: 'HARD',
      hardCapMarginPct: 20,
      hardCapConfirmed: true,
    };
    const stops = async (t: Server) => {
      const p = (await t.get(`/projects/${PROJECT}`)).body.project;
      return p.policy.capMode === 'HARD'
        ? Math.round(p.policy.monthlyThreshold * (100 + p.hardCapMarginPct)) /
            100
        : null;
    };

    /** One day passes; a hard cap it brings back is noted with whether a mail had told it before. */
    const dayPasses =
      (
        t: Server,
        steps: string[],
        returns: Array<{ steps: string[]; said: string; told: boolean }>,
      ) =>
      async () => {
        const before = await stops(t);
        const earlier = t.mails.map(m => m.text);
        steps.push('day');
        await nextDay(t);
        const after = await stops(t);
        if (after === null || (before !== null && after >= before)) return;
        const said = `On ${today(
          0,
        )} the hard cap comes back: the project stops when its spend of the month reaches ${after} EUR`;
        returns.push({
          steps: [...steps],
          said,
          told: earlier.some(text => text.includes(said)),
        });
      };

    it('tells it when an earlier exception takes over after a later one', async () => {
      const owner = await start(REQUESTER, { admin: false });
      expect((await owner.save(400)).status).toBe(200);
      const finops = await start(FINOPS);
      await grant(owner, finops, 1000, 20, hard);
      finops.mails.length = 0;
      await grant(owner, finops, 2000, 6);
      const approval = finops.mails.find(m => m.subject.includes('approved'))!;
      expect(approval.to).toEqual([REQUESTER, FINOPS]);
      expect(approval.text).toContain(
        `On ${today(
          7,
        )} the hard cap comes back: the project stops when its spend of the month reaches 1200 EUR`,
      );
      // The earlier one was somebody else's: they are told of its return too.
      const [first] = await knex('spend_request_decisions').orderBy(
        'request_id',
      );
      await knex('spend_request_decisions')
        .where({ request_id: first.request_id })
        .update({ mail_to: 'other@example.com' });
      finops.mails.length = 0;
      for (let i = 0; i < 3; i++) await nextDay(finops);
      expect(finops.mails).toEqual([]);
      await nextDay(finops);
      expect(finops.mails.map(m => [m.to, m.subject])).toEqual([
        [
          [REQUESTER, 'other@example.com', FINOPS],
          `Hard cap of ${PROJECT} comes back on ${today(3)}`,
        ],
      ]);
      await finops.expire();
      expect(JSON.stringify(finops.logger.warn.mock.calls)).not.toContain(
        'not sent yet',
      );
      for (let i = 0; i < 3; i++) await nextDay(finops);
      expect(await stops(finops)).toBe(1200);
    });

    it('told every return of a hard cap before its day', async () => {
      const owner = await start(REQUESTER, { admin: false });
      const finops = await start(FINOPS);
      let seed = 20261228;
      const random = (n: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
      };
      const returns: Array<{ steps: string[]; said: string; told: boolean }> =
        [];
      for (let run = 0; run < 16; run++) {
        for (const table of [
          'spend_request_decisions',
          'spend_threshold_requests',
          'spend_project_policies',
        ]) {
          await knex(table).del();
        }
        finops.mails.length = 0;
        await saved(owner, 400, random(2) ? hard : {});
        const steps: string[] = [];
        const pass = dayPasses(finops, steps, returns);
        for (let step = 0; step < 8; step++) {
          const op = random(10);
          const amount = 600 + run * 20 + step;
          if (op < 5) {
            const days = op === 4 ? undefined : random(7);
            const extra = random(2) ? hard : {};
            steps.push(
              `grant ${amount} ${days ?? 'for ever'} ${
                'capMode' in extra ? 'hard' : 'soft'
              }`,
            );
            await grant(owner, finops, amount, days, extra);
          } else if (op < 6) {
            steps.push('save');
            await saved(owner, 100 + step, random(2) ? hard : {});
          } else await pass();
        }
        for (let i = 0; i < 9; i++) await pass();
      }
      expect(returns.filter(r => !r.told)).toEqual([]);
      // The draw does bring hard caps back.
      expect(returns.length).toBeGreaterThan(5);
    }, 120_000);

    it.each(['shadow', 'log-only'])(
      'sends the notice once a gcp-core that skipped it (%s) goes live',
      async reason => {
        const owner = await start(REQUESTER, { admin: false });
        expect((await owner.save(400, hard)).status).toBe(200);
        const finops = await start(FINOPS);
        await grant(owner, finops, 900, 6);
        finops.mails.length = 0;
        finops.down.skip = reason;
        for (let i = 0; i < 5; i++) await nextDay(finops);
        expect(finops.mails).toEqual([]);
        finops.down.skip = undefined;
        await finops.expire();
        await finops.expire();
        expect(finops.mails.map(m => m.subject)).toEqual([
          `Hard cap of ${PROJECT} comes back on ${today(2)}`,
        ]);
      },
    );

    it('asks the budget to be written with what comes back', async () => {
      const owner = await pending();
      const finops = await start(FINOPS);
      const [q] = await finops.queue();
      await approve(finops, q, { expiresOn: today(0) });
      await knex('spend_budget_sync').del();
      await nextDay(finops);
      expect(await threshold(owner)).toBe(400);
      expect(await knex('spend_budget_sync')).toEqual([
        expect.objectContaining({ project_id: PROJECT, status: 'PENDING' }),
      ]);
    });
  });

  it('says in the mails that shadow mode writes nothing', async () => {
    await pending();
    const finops = await start(FINOPS, { mode: 'shadow' });
    const [q] = await finops.queue();
    await approve(finops, q);
    expect(finops.mails[0].text).toContain('shadow mode');
    await grant(await start(REQUESTER, { admin: false }), finops, 1100);
  });

  it('says who already decided', async () => {
    await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    await approve(finops, q);
    const res = await approve(finops, q);
    expect(res.body.error.message).toBe(
      `the request of ${PROJECT} is already decided: approved by ${FINOPS}`,
    );
  });

  it('limits the last day', async () => {
    await pending();
    const finops = await start(FINOPS, { exceptions: { maxDays: 30 } });
    const [q] = await finops.queue();
    expect(q.lastDayMax).toBe(today(30));
    expect((await approve(finops, q, { expiresOn: today(40) })).status).toBe(
      400,
    );
    expect((await approve(finops, q, { expiresOn: q.lastDayMax })).status).toBe(
      200,
    );
  });

  it('sends one mail and one notice whoever takes them', async () => {
    await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    finops.down.mail = true;
    await approve(finops, q, { expiresOn: today(10) });
    const decisions = createRequestDecisions(knex);
    for (const claim of [decisions.claimMail, decisions.claimReminder]) {
      expect(await claim(q.id, new Date())).toBe(true);
      expect(await claim(q.id, new Date())).toBe(false);
    }
  });

  it('takes the last day of the limit and no further', async () => {
    await pending();
    const finops = await start(FINOPS, { exceptions: { maxDays: 30 } });
    const [q] = await finops.queue();
    const next = new Date(
      new Date(`${q.lastDayMax}T00:00:00Z`).getTime() + 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    expect((await approve(finops, q, { expiresOn: next })).status).toBe(400);
  });

  it('reads the inventory once for the whole queue', async () => {
    await pending();
    await knex('spend_threshold_requests').insert({
      ...(await knex('spend_threshold_requests').first()),
      id: 4242,
      project_id: OTHER,
    });
    const finops = await start(FINOPS);
    finops.inventoryReads.count = 0;
    expect(await finops.queue()).toHaveLength(2);
    expect(finops.inventoryReads.count).toBe(1);
  });

  it('opens the queue and takes a refusal when the inventory cannot be read', async () => {
    await pending();
    const finops = await start(FINOPS);
    finops.down.inventory = true;
    const res = await finops.get('/admin/exceptions');
    expect(res.status).toBe(200);
    const [q] = res.body.requests;
    expect(q).toMatchObject({ environmentKnown: false, environment: 'dev' });
    const refused = await approve(finops, q);
    expect([refused.status, refused.body.error.code]).toEqual([
      503,
      'UPSTREAM_UNAVAILABLE',
    ]);
    expect(
      (
        await finops.post(`/admin/exceptions/${q.id}/reject`, {
          version: q.version,
          reason: 'no',
        })
      ).status,
    ).toBe(200);
  });

  it.each([
    ['answered', { mail: true, mailError: `550 no box for ${REQUESTER}` }],
    ['thrown', { mailThrows: true }],
  ])('logs no address when the provider error is %s', async (_, down) => {
    await pending();
    const finops = await start(FINOPS);
    const [q] = await finops.queue();
    Object.assign(finops.down, down);
    await approve(finops, q);
    await finops.expire();
    const logged = JSON.stringify([
      finops.logger.warn.mock.calls,
      finops.logger.error.mock.calls,
      finops.logger.info.mock.calls,
    ]);
    expect(logged).toContain('not sent yet');
    expect(logged).not.toContain('@');
  });

  describe('a request settled before FinOps could decide it (#160)', () => {
    const settle = (
      t: Server,
      q: { id: number; version: string },
      body: object = {},
    ) =>
      t.post(`/admin/exceptions/${q.id}/settle`, {
        version: q.version,
        ...body,
      });
    /** A pending request for 900 soft, then what FinOps saved by hand. */
    async function savedByHand(byHand?: number, extra: object = {}) {
      const owner = await pending();
      const finops = await start(FINOPS);
      if (byHand) await saved(finops, byHand, extra);
      const [q] = await finops.queue();
      return { owner, finops, q };
    }
    const CAPPED = {
      capMode: 'HARD',
      hardCapMarginPct: 20,
      hardCapConfirmed: true,
    };

    it.each([
      ['nothing was saved since', undefined, {}, false],
      ['the amount was saved', 900, {}, true],
      ['more was saved', 1000, {}, true],
      ['less was saved', 800, {}, false],
      ['a hard cap was saved where a soft one was asked', 900, CAPPED, false],
    ])(
      'says whether the policy gives what was asked: %s',
      async (_n, byHand, extra, given) => {
        const { q } = await savedByHand(byHand, extra);
        expect(q.givenByPolicy).toBe(given);
      },
    );

    it.each([
      ['the same margin', 900, 20, true],
      ['a wider margin', 900, 30, true],
      ['a narrower one', 900, 10, false],
    ])(
      'compares where a hard cap stops: %s',
      async (_n, byHand, margin, given) => {
        const owner = await pending({ ...CAPPED });
        const finops = await start(FINOPS);
        await saved(finops, byHand, { ...CAPPED, hardCapMarginPct: margin });
        expect((await finops.queue())[0].givenByPolicy).toBe(given);
        expect(owner).toBeDefined();
      },
    );

    it('does not say given while a hard cap is still in force', async () => {
      const { finops } = await savedByHand(900);
      await createCapGateStore(knex).put(
        PROJECT,
        {
          inForce: {
            capMode: 'HARD',
            monthlyThreshold: 400,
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
      expect((await finops.queue())[0].givenByPolicy).toBe(false);
    });

    it('does not say given what an exception gives until a day', async () => {
      const owner = await pending();
      const finops = await start(FINOPS);
      await approve(finops, (await finops.queue())[0], { expiresOn: today(5) });
      await owner.save(600, { justification: 'for good this time' });
      expect((await finops.queue())[0]).toMatchObject({
        requestedThreshold: 600,
        currentThreshold: 900,
        givenByPolicy: false,
      });
    });

    it('closes it, changes no policy, and says so to the requester', async () => {
      const { owner, finops, q } = await savedByHand(900);
      const before = await knex('spend_project_policies').first();
      await knex('spend_budget_sync').del();
      const res = await settle(finops, q, { given: true });
      expect([res.status, res.body]).toEqual([200, { outcome: 'settled' }]);
      expect(await knex('spend_project_policies').first()).toEqual(before);
      expect(await knex('spend_budget_sync')).toEqual([]);
      expect(await finops.queue()).toEqual([]);
      expect(finops.mails).toEqual([
        expect.objectContaining({
          to: [REQUESTER],
          subject: `Your budget request on ${PROJECT} is closed`,
          text: `${FINOPS} closed your request of 900 EUR on ${PROJECT}: the policy in force already gives it.`,
        }),
      ]);
      expect((await owner.get('/requests')).body.requests[0]).toMatchObject({
        status: 'SETTLED',
        decisionReason: null,
      });
      const [row] = await knex('spend_audit_log').where({
        action: 'threshold_request.settle',
      });
      expect(row.actor).toBe(FINOPS);
      const again = await approve(finops, q, { overChange: true });
      expect(again.body.error.message).toBe(
        `the request of ${PROJECT} is already decided: closed as settled by ${FINOPS}`,
      );
    });

    it('asks a reason when the policy does not give what was asked', async () => {
      const { owner, finops, q } = await savedByHand(800);
      for (const body of [{}, { given: false }, { reason: '  ' }]) {
        const res = await settle(finops, q, body);
        expect(res.status).toBe(400);
      }
      expect(await finops.queue()).toHaveLength(1);
      const res = await settle(finops, q, {
        given: false,
        reason: 'we saved 800 instead',
      });
      expect(res.body).toEqual({ outcome: 'settled' });
      expect(finops.mails).toEqual([
        expect.objectContaining({
          to: [REQUESTER],
          subject: `Your budget request on ${PROJECT} is closed`,
          text: `${FINOPS} closed your request of 900 EUR on ${PROJECT} without approving it.\nReason: we saved 800 instead`,
        }),
      ]);
      expect((await owner.get('/requests')).body.requests[0]).toMatchObject({
        status: 'SETTLED',
        decisionReason: 'we saved 800 instead',
      });
      const [row] = await knex('spend_audit_log').where({
        action: 'threshold_request.settle',
      });
      expect(row.reason).toBe('we saved 800 instead');
    });

    it('refuses a call that says neither what it read nor why', async () => {
      const { finops, q } = await savedByHand(900);
      expect((await settle(finops, q)).status).toBe(400);
      expect(await finops.queue()).toHaveLength(1);
      expect((await settle(finops, q, { given: true })).status).toBe(200);
    });

    const capped = (status: string, extra: object = {}) =>
      knex('spend_caps').insert({
        id: `cap-${status}`,
        project_id: PROJECT,
        period_key: today(0).slice(0, 7),
        cap_amount: 480,
        monthly_threshold: 400,
        margin_pct: 20,
        current_spend: 500,
        currency: 'EUR',
        provider: 'webhook',
        status,
        shadow: false,
        attempts: 1,
        created_at: new Date(),
        updated_at: new Date(),
        ...extra,
      });

    it.each([
      ['applying', {}, 'stopping'],
      ['enforced', {}, 'stopped'],
      ['unknown', {}, 'unknown'],
      ['enforced', { lift_requested_at: new Date() }, 'lift_unconfirmed'],
    ])(
      'does not say given while a cap stops the project: %s %o',
      async (status, extra, stoppedBy) => {
        const { finops } = await savedByHand(900);
        await capped(status, extra);
        const [q] = await finops.queue();
        expect(q).toMatchObject({ givenByPolicy: false, stoppedBy });
        const res = await settle(finops, q, { given: true });
        expect(res.body.error.code).toBe('POLICY_CHANGED');
      },
    );

    it.each([
      ['lifted', {}],
      ['enforced', { shadow: true }],
    ])('is not stopped by a cap %s %o', async (status, extra) => {
      const { finops } = await savedByHand(900);
      await capped(status, extra);
      expect((await finops.queue())[0]).toMatchObject({
        givenByPolicy: true,
        stoppedBy: null,
      });
    });

    it('compares with the margin the request asked, when it asked one', async () => {
      await pending({ ...CAPPED, hardCapMarginPct: 30 });
      const finops = await start(FINOPS);
      await saved(finops, 900, { ...CAPPED, hardCapMarginPct: 20 });
      expect((await finops.queue())[0].givenByPolicy).toBe(false);
    });

    it.each([
      [20, true],
      [10, false],
    ])(
      'takes the margin of the environment for a request without one: %s%% saved',
      async (margin, given) => {
        await pending({ ...CAPPED });
        await knex('spend_threshold_requests').update({
          requested_margin_pct: null,
        });
        const finops = await start(FINOPS);
        await saved(finops, 900, { ...CAPPED, hardCapMarginPct: margin });
        expect((await finops.queue())[0].givenByPolicy).toBe(given);
      },
    );

    it('closes nothing when the mail would not be the one that was said', async () => {
      const { finops, q } = await savedByHand(900);
      await saved(finops, 500);
      const res = await settle(finops, q, { given: true });
      expect([res.status, res.body.error.code]).toEqual([
        409,
        'POLICY_CHANGED',
      ]);
      expect(await finops.queue()).toHaveLength(1);
    });

    it('is refused as any decision is', async () => {
      const { owner, finops, q } = await savedByHand(900);
      const read = { given: true };
      expect((await settle(owner, q, read)).status).toBe(403);
      expect(
        (await settle(finops, { ...q, version: 'old' }, read)).body.error.code,
      ).toBe('REQUEST_CHANGED');
      expect(
        (await settle(finops, { id: q.id, version: '' }, read)).status,
      ).toBe(400);
    });

    it('says shadow mode in the mail', async () => {
      await pending();
      const finops = await start(FINOPS, { mode: 'shadow' });
      await saved(finops, 900);
      await settle(finops, (await finops.queue())[0], { given: true });
      expect(finops.mails[0].text).toContain('shadow mode');
    });
  });

  describe('what was left untested (#158)', () => {
    it('keeps the pacing settings of the project through an approval', async () => {
      const owner = await start(REQUESTER, { admin: false });
      await saved(owner, 400, { pacingEnabled: false });
      await knex('spend_project_policies').update({
        pacing_config_json: JSON.stringify({ multiplier: 2 }),
      });
      await owner.save(900, { justification: 'x' });
      const finops = await start(FINOPS);
      await approve(finops, (await finops.queue())[0]);
      expect(await knex('spend_project_policies').first()).toMatchObject({
        pacing_enabled: false,
        pacing_config_json: { multiplier: 2 },
      });
    });

    it('keeps the enforcement provider of the project through an approval', async () => {
      await pending();
      await knex('spend_project_policies').update({
        enforcement_provider: 'custom-x',
      });
      const finops = await start(FINOPS);
      await approve(finops, (await finops.queue())[0], { overChange: true });
      expect(await knex('spend_project_policies').first()).toMatchObject({
        enforcement_provider: 'custom-x',
      });
    });

    it('says the policy is gone when an exception ends on none', async () => {
      await pending();
      const finops = await start(FINOPS);
      await approve(finops, (await finops.queue())[0], { expiresOn: today(0) });
      await knex('spend_project_policies').del();
      finops.mails.length = 0;
      await nextDay(finops);
      expect(finops.mails[0].text).toContain('threshold is not set');
      expect(await knex('spend_project_policies')).toEqual([]);
    });

    it('decides only the version that was read', async () => {
      await pending();
      const row = await knex('spend_threshold_requests').first();
      const decisions = createRequestDecisions(knex);
      const decide = (createdAt: Date) =>
        decisions.decide({
          requestId: Number(row.id),
          createdAt,
          status: 'REJECTED',
          by: FINOPS,
          reason: 'r',
          at: new Date(),
        });
      expect(await decide(new Date(row.created_at.getTime() - 1))).toBe(false);
      expect(await decide(row.created_at)).toBe(true);
      expect(await decide(row.created_at)).toBe(false);
    });

    it('does not try again a mail that has nobody to reach', async () => {
      await pending();
      const finops = await start(FINOPS);
      finops.down.skip = 'no-recipient';
      await approve(finops, (await finops.queue())[0]);
      finops.down.skip = undefined;
      await finops.expire();
      expect(finops.mails).toEqual([]);
    });
  });

  describe('the mails held in shadow mode, once live', () => {
    const SHADOW = 'runs in shadow mode';
    const HARD = {
      capMode: 'HARD',
      hardCapMarginPct: 20,
      hardCapConfirmed: true,
    };
    /** The plugin in shadow mode, with a gcp-core that sends nothing yet. */
    async function inShadow() {
      const finops = await start(FINOPS, { mode: 'shadow' });
      finops.down.skip = 'shadow';
      return finops;
    }
    /** The same database, the plugin started live some days later. */
    async function live(days = 40) {
      jest.setSystemTime(Date.now() + days * 86_400_000);
      const finops = await start(FINOPS);
      await finops.expire();
      return finops;
    }
    const about = (t: { mails: Array<{ subject: string }> }, word: string) =>
      t.mails.filter(m => m.subject.includes(word)) as Array<{
        to: string[];
        subject: string;
        text: string;
      }>;
    async function approvedInShadow(extra: object = {}, body: object = {}) {
      await pending(extra);
      const shadow = await inShadow();
      const [q] = await shadow.queue();
      expect((await approve(shadow, q, body)).status).toBe(200);
      expect(shadow.mails).toEqual([]);
      return shadow;
    }

    it('says nothing of shadow mode in a mail that leaves once live', async () => {
      await approvedInShadow();
      const finops = await live();
      expect(finops.mails).toHaveLength(1);
      expect(finops.mails[0].subject).toBe(
        `Budget exception approved for ${PROJECT}`,
      );
      expect(finops.mails[0].text).toContain('900 EUR');
      expect(finops.mails[0].text).not.toContain(SHADOW);
    });

    it('says shadow mode in a mail that leaves in shadow, whenever it was written', async () => {
      await pending();
      const first = await start(FINOPS);
      first.down.mail = true;
      await approve(first, (await first.queue())[0]);
      const shadow = await start(FINOPS, { mode: 'shadow' });
      await shadow.expire();
      expect(shadow.mails[0].text).toContain(SHADOW);
    });

    it('takes out the sentence an earlier version wrote in the mail', async () => {
      await approvedInShadow();
      await knex('spend_request_decisions').update({
        mail_text: knex.raw('mail_text || ?', [
          '\nThe plugin runs in shadow mode: this is recorded in Backstage, nothing is written outside it and no cap acts.',
        ]),
        mail_written_at: null,
      });
      const finops = await live();
      expect(finops.mails[0].text).not.toContain(SHADOW);
    });

    it.each([
      ['written by this version', false],
      ['written by an earlier one', true],
    ])(
      'rewrites a mail whose policy was saved again since: %s',
      async (_n, earlier) => {
        const shadow = await approvedInShadow(HARD);
        await saved(shadow, 450);
        if (earlier) {
          await knex('spend_request_decisions').update({
            mail_written_at: null,
          });
        }
        const finops = await live();
        const [mail] = finops.mails;
        expect(finops.mails).toHaveLength(1);
        expect(mail.to).toEqual([REQUESTER]);
        expect(mail.subject).toBe(
          `Your budget request on ${PROJECT}: the policy changed since`,
        );
        expect(mail.text).toContain(
          `${FINOPS} approved your request of 900 EUR on ${PROJECT}`,
        );
        expect(mail.text).toContain('the monthly threshold is now 450 EUR');
        expect(mail.text).not.toContain('threshold is 900');
        expect(mail.text).not.toContain(SHADOW);
      },
    );

    it('names the hard cap that applies in the rewritten mail', async () => {
      const shadow = await approvedInShadow();
      await saved(shadow, 450, HARD);
      const finops = await live();
      expect(finops.mails[0].text).toContain(
        'the monthly threshold is now 450 EUR, with a hard cap that stops the project at 540 EUR.',
      );
    });

    const settle = (t: any, q: { id: number; version: string }) =>
      t.post(`/admin/exceptions/${q.id}/settle`, {
        version: q.version,
        given: true,
      });

    it.each([
      ['written by this version', false],
      ['written by an earlier one', true],
    ])(
      'does not say given what the policy no longer gives: %s',
      async (_n, earlier) => {
        await pending();
        const shadow = await inShadow();
        await saved(shadow, 900);
        await settle(shadow, (await shadow.queue())[0]);
        await saved(shadow, 300);
        if (earlier) {
          await knex('spend_request_decisions').update({
            mail_written_at: null,
          });
        }
        const finops = await live();
        expect(finops.mails).toHaveLength(1);
        expect(finops.mails[0].text).not.toContain('already gives it');
        expect(finops.mails[0].text).toContain('threshold is now 300 EUR');
      },
    );
    it('leaves a refusal as it was, whatever was saved since', async () => {
      await pending();
      const shadow = await inShadow();
      const [q] = await shadow.queue();
      await shadow.post(`/admin/exceptions/${q.id}/reject`, {
        version: q.version,
        reason: 'use the sandbox',
      });
      await saved(shadow, 300);
      const finops = await live();
      expect(finops.mails[0].text).toBe(
        `${FINOPS} refused your request of 900 on ${PROJECT}.\nReason: use the sandbox`,
      );
    });

    it('rewrites the end of an exception saved over since', async () => {
      const shadow = await approvedInShadow({}, { expiresOn: today(2) });
      for (let i = 0; i < 3; i++) await nextDay(shadow);
      await saved(shadow, 250);
      const finops = await live();
      expect(finops.mails).toHaveLength(1);
      expect(finops.mails[0].text).toContain('threshold is now 250 EUR');
      expect(finops.mails[0].text).not.toContain('back to 400');
    });

    it('keeps no old amount above the news of the end', async () => {
      await pending();
      const shadow = await start(REQUESTER, {
        mode: 'shadow',
        recipients: [FINOPS, REQUESTER],
      });
      shadow.down.skip = 'shadow';
      await approve(shadow, (await shadow.queue())[0], {
        expiresOn: today(0),
      });
      await nextDay(shadow);
      const finops = await live(1);
      const [ended] = about(finops, 'has ended');
      expect(ended.to).toEqual([REQUESTER, FINOPS]);
      expect(ended.text).toContain(
        `Not sent earlier: ${REQUESTER} approved their own request of 900 on ${PROJECT}.`,
      );
      expect(ended.text).not.toContain('900 EUR');
    });

    it('says what was approved and until when, not what was asked', async () => {
      const shadow = await approvedInShadow(
        {},
        { monthlyThreshold: 700, expiresOn: today(60) },
      );
      const until = today(60);
      await saved(shadow, 450);
      const finops = await live();
      expect(finops.mails[0].text).toContain(
        `${FINOPS} approved your request of 900 EUR on ${PROJECT} on 2026-06-14, for 700 EUR until ${until} included.`,
      );
    });

    it('says of an exception whose last day is past that it was given until then', async () => {
      const shadow = await approvedInShadow({}, { expiresOn: today(2) });
      const until = today(2);
      for (let i = 0; i < 3; i++) await nextDay(shadow);
      await saved(shadow, 250);
      const finops = await live();
      expect(finops.mails[0].text).toContain(`, until ${until}.`);
      expect(finops.mails[0].text).not.toContain('included');
    });

    it.each([
      ['none before', {}, 'Until then no hard cap is in force.'],
      [
        'one before',
        { capMode: 'HARD', hardCapMarginPct: 20, hardCapConfirmed: true },
        'Until then the hard cap in force stops the project at 480 EUR.',
      ],
    ])(
      'does not say a cap stops the project while it waits for its merge: %s',
      async (_n, before, until) => {
        const owner = await start(REQUESTER, {
          admin: false,
          writeHardCap: true,
        });
        expect((await owner.save(400, before)).status).toBe(200);
        await knex('spend_cap_gate').del();
        await owner.save(900, { justification: 'x' });
        const shadow = await start(FINOPS, {
          mode: 'shadow',
          writeHardCap: true,
        });
        shadow.down.skip = 'shadow';
        await approve(shadow, (await shadow.queue())[0]);
        await knex('spend_cap_gate').del();
        if (before.hasOwnProperty('capMode')) {
          await saved(shadow, 400, before);
          await knex('spend_cap_gate').del();
        }
        await saved(shadow, 900, {
          capMode: 'HARD',
          hardCapMarginPct: 20,
          hardCapConfirmed: true,
        });
        jest.setSystemTime(Date.now() + 86_400_000);
        const finops = await start(FINOPS, { writeHardCap: true });
        await finops.expire();
        const [mail] = finops.mails;
        expect(mail.text).toContain('the monthly threshold is now 900 EUR.');
        expect(mail.text).toContain(
          `It was saved with a hard cap that would stop the project at 1080 EUR, which waits for the merge of its change request. ${until}`,
        );
      },
    );

    it('dates the mail of an earlier version by its decision, not by what a later exception saved', async () => {
      await approvedInShadow({}, { expiresOn: today(20) });
      const [row] = await knex('spend_request_decisions');
      jest.setSystemTime(Date.now() + 86_400_000);
      const shadow = await inShadow();
      await saved(shadow, 300);
      // As a later exception left it in an earlier version: the row's date moved to that save.
      const [policy] = await knex('spend_project_policies');
      await knex('spend_request_decisions')
        .where({ request_id: row.request_id })
        .update({ saved_at: policy.updated_at, mail_written_at: null });
      const finops = await live(5);
      expect(finops.mails[0].text).toContain('threshold is now 300 EUR');
    });

    it('tells the earlier exception what applies when it takes over before its mail left', async () => {
      const owner = await start(REQUESTER, { admin: false });
      expect((await owner.save(400, HARD)).status).toBe(200);
      await owner.save(900, { justification: 'a load test' });
      const shadow = await inShadow();
      await approve(shadow, (await shadow.queue())[0], {
        expiresOn: today(20),
      });
      await owner.save(2000, { justification: 'more' });
      await approve(shadow, (await shadow.queue())[0], {
        expiresOn: today(2),
        overChange: true,
      });
      for (let i = 0; i < 3; i++) await nextDay(shadow);
      const finops = await live(1);
      const [first] = about(finops, 'policy changed since');
      expect(first.text).toContain('threshold is now 900 EUR');
      expect(first.text).toMatch(/the hard cap comes back/);
    });
  });
});
