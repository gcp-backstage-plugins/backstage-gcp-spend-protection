/**
 * In `mutationMode: gitops` with `gitops.writeHardCap`, a hard cap takes effect when the change request that carries it
 * is merged (owner, 2026-12-26). Through the started backend: policy route, jobs, lift, gcp-core's GitLab provider and
 * a forge faked at the HTTP level.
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
  createGitlabGitOpsProvider,
  createSimulatedBigQueryReader,
  createSimulatedProjectAccessResolver,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { gcpSpendEnforcementExtensionPoint } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { Knex } from 'knex';
import request from 'supertest';
import { createSimulatedSpendCapApi } from './enforcement/spendCapSimulator';
import { gcpSpendProtectionPlugin } from './plugin';
import { createCapGateStore } from './store/CapGateStore';
import { createTestDatabase, describeWithPostgres } from './store/testDatabase';

const BASE = '/api/gcp-spend-protection/v1';
const AUTH = { authorization: 'Bearer mock-user-token' };
const OWNER = 'owner@example.com';
const PROJECT = 'demo-project-001';
const FORGE = '/api/v4/projects/platform%2Fbudgets';
const GEMINI = 'AEFD-7695-64FA';

interface Forge {
  file: string | undefined;
  down: boolean;
  requests: Array<{
    state: 'opened' | 'merged' | 'closed';
    content: string;
    description: string;
    url: string;
  }>;
  lastContent: string;
  merge(i?: number, edited?: object): void;
  close(i?: number): void;
  reopen(i?: number): void;
  edit(change: object): void;
  fetch(
    u: string,
    init: { method: string; body?: string },
  ): Promise<{ status: number; ok: boolean; text: () => Promise<string> }>;
}

/** The budgets repository on a GitLab: the base branch's file and the merge requests. */
function createForge() {
  const forge: Forge = {
    file: undefined as string | undefined,
    down: false,
    requests: [] as Array<{
      state: 'opened' | 'merged' | 'closed';
      content: string;
      description: string;
      url: string;
    }>,
    lastContent: '',
    merge(i = forge.requests.length - 1, edited?: object) {
      const r = forge.requests[i];
      r.state = 'merged';
      forge.file = edited
        ? `${JSON.stringify({ ...JSON.parse(r.content), ...edited })}\n`
        : r.content;
    },
    close(i = forge.requests.length - 1) {
      forge.requests[i].state = 'closed';
    },
    reopen(i = forge.requests.length - 1) {
      forge.requests[i].state = 'opened';
    },
    edit(change: object) {
      forge.file = `${JSON.stringify({
        ...JSON.parse(forge.file!),
        ...change,
      })}\n`;
    },
    fetch: async (u: string, init: { method: string; body?: string }) => {
      if (forge.down) throw new Error('unreachable');
      const { pathname } = new URL(u);
      let status = 404;
      let json: unknown;
      const mr = pathname.match(/\/merge_requests\/(\d+)$/);
      if (init.method === 'GET' && pathname === FORGE) {
        [status, json] = [200, { default_branch: 'main' }];
      } else if (pathname === `${FORGE}/repository/branches/main`) {
        [status, json] = [200, { commit: { id: 'base' } }];
      } else if (
        pathname.startsWith(`${FORGE}/repository/files/`) &&
        forge.file
      ) {
        [status, json] = [
          200,
          {
            content: Buffer.from(forge.file).toString('base64'),
            encoding: 'base64',
            blob_id: 'blob',
          },
        ];
      } else if (pathname === `${FORGE}/repository/commits`) {
        forge.lastContent = JSON.parse(init.body!).actions[0].content;
        [status, json] = [201, { id: 'abc' }];
      } else if (
        pathname === `${FORGE}/merge_requests` &&
        init.method === 'POST'
      ) {
        const iid = forge.requests.length + 1;
        const url = `https://x.test/mr/${iid}`;
        forge.requests.push({
          state: 'opened',
          content: forge.lastContent,
          description: JSON.parse(init.body!).description,
          url,
        });
        [status, json] = [201, { iid, web_url: url }];
      } else if (mr) {
        [status, json] = [
          200,
          { state: forge.requests[Number(mr[1]) - 1].state },
        ];
      }
      const text = json === undefined ? '' : JSON.stringify(json);
      return { status, ok: status < 300, text: async () => text };
    },
  };
  return forge;
}

interface Options {
  mode?: string;
  writeHardCap?: boolean;
  mutationMode?: 'api' | 'gitops';
  provider?: 'custom-test' | 'dry-run' | 'gcp-native-spend-cap';
  net?: number;
  gone?: boolean;
  /** The provider cannot restore: the lift stays unconfirmed. */
  liftFails?: boolean;
}

describeWithPostgres(
  'a hard cap waits for the merge (gitops, writeHardCap)',
  () => {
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
        'spend_native_caps',
        'spend_caps',
        'spend_project_policies',
        'spend_enforcement_log',
        'spend_audit_log',
        'spend_state',
      ]) {
        if (await knex.schema.hasTable(table)) {
          await knex(table)
            .del()
            .catch(() => {});
        }
      }
    });

    async function start(
      forge = createForge(),
      options: Options = {},
      google = createSimulatedSpendCapApi(),
    ) {
      const now: Options = { ...options };
      const tasks = new Map<string, () => Promise<void>>();
      const scheduler = mockServices.scheduler.mock();
      scheduler.scheduleTask.mockImplementation(async task => {
        tasks.set(task.id, task.fn as () => Promise<void>);
      });
      const logger = mockServices.logger.mock();
      logger.child.mockReturnValue(logger);
      const mails: Array<{ subject: string; text: string }> = [];
      const caps: number[] = [];
      const lifts: string[] = [];
      google.numbers.set(PROJECT, String(10 ** 11 + 1));
      const bigQuery = createSimulatedBigQueryReader([
        { match: /gross_cost/, rows: () => [] },
        {
          match: /month_to_date_net_cost/,
          rows: () => [
            {
              project_id: PROJECT,
              month_to_date_net_cost: now.net ?? 0,
              currency: 'EUR',
            },
          ],
        },
        {
          match: /MAX\(export_time\)/,
          rows: () => [{ export_time: new Date().toISOString() }],
        },
      ]);
      const provider = now.provider ?? 'custom-test';
      const { server } = await startTestBackend({
        features: [
          gcpSpendProtectionPlugin,
          logger.factory,
          scheduler.factory,
          createBackendModule({
            pluginId: 'gcp-spend-protection',
            moduleId: 'test-provider',
            register(env) {
              env.registerInit({
                deps: { enforcement: gcpSpendEnforcementExtensionPoint },
                async init({ enforcement }) {
                  enforcement.addProvider({
                    id: 'custom-test',
                    reversible: true,
                    enforceCap: async ctx => {
                      caps.push(ctx.capAmount);
                      return { status: 'enforced', actions: [] };
                    },
                    liftCap: async projectId => {
                      lifts.push(projectId);
                      return {
                        status: now.liftFails ? 'failed' : 'lifted',
                        actions: [],
                      };
                    },
                  });
                },
              });
            },
          }),
          createServiceFactory({
            service: gcpCoreServiceRef,
            deps: { config: coreServices.rootConfig },
            factory({ config }) {
              const core = createGcpCoreService({ config, logger });
              return Object.create(core, {
                gitops: {
                  value: createGitlabGitOpsProvider({
                    baseUrl: 'https://gitlab.example.com',
                    token: 'test-token',
                    shadowMode: false,
                    sleep: async () => {},
                    fetch: forge.fetch,
                  }),
                },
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
                        projectId: now.gone ? 'demo-project-009' : PROJECT,
                        displayName: 'Project',
                        environment: 'dev',
                        labels: {},
                        projectNumber: String(10 ** 11 + 1),
                        billingAccountId: '000000-000000-000000',
                      },
                    ],
                  },
                },
                clients: { value: { ...core.clients, bigQuery } },
                http: { value: google.http },
                notifications: {
                  value: {
                    send: async (m: { subject: string; text: string }) => {
                      mails.push(m);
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
          mockServices.database.factory({ knex }),
          mockServices.rootConfig.factory({
            data: {
              gcpSpendProtection: {
                mode: now.mode ?? 'active',
                mutationMode: now.mutationMode ?? 'gitops',
                currency: 'EUR',
                billingAccountId: '000000-000000-000000',
                notifications: { finopsRecipients: ['finops@example.com'] },
                gitops: {
                  repository: 'platform/budgets',
                  writeHardCap: now.writeHardCap ?? true,
                },
                billingExport: {
                  enabled: true,
                  bigqueryTable: 'demo-billing-project.billing.export_v1',
                },
                environments: {
                  dev: {
                    maxSelfServiceThreshold: 5000,
                    allowedCapModes: 'soft_or_hard',
                  },
                },
                enforcement: {
                  defaultProvider: provider,
                  nativeSpendCap: {
                    services: [GEMINI],
                    environments: ['dev'],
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
                spec: { profile: { email: OWNER }, memberOf: [] },
              },
            ],
          }),
          mockServices.permissions.mock({
            authorize: async list =>
              list.map(() => ({ result: AuthorizeResult.ALLOW })) as any,
          }).factory,
        ],
      });
      /** The budget-sync job, past the delay before a request is looked at again. */
      const sync = async () => {
        await knex('spend_budget_sync').update({
          next_attempt_at: new Date(0),
        });
        await tasks.get('budget-sync')!();
      };
      const enforce = async () => {
        await knex('spend_caps').update({ next_attempt_at: null });
        await tasks.get('enforce-caps')!();
      };
      const save = async (
        capMode: 'HARD' | 'SOFT' = 'HARD',
        monthlyThreshold = 500,
        hardCapMarginPct = 20,
      ) => {
        const res = await request(server)
          .put(`${BASE}/projects/${PROJECT}/policy`)
          .set(AUTH)
          .send({
            monthlyThreshold,
            capMode,
            ...(capMode === 'HARD'
              ? { hardCapMarginPct, hardCapConfirmed: true }
              : {}),
          });
        expect(res.status).toBe(200);
        return res.body;
      };
      const view = async () =>
        (await request(server).get(`${BASE}/projects/${PROJECT}`).set(AUTH))
          .body.project;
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
      const settings = async () =>
        (await request(server).get(`${BASE}/settings`).set(AUTH)).body;
      const audited = async () =>
        (await knex('spend_audit_log').orderBy('id')).map(r =>
          String(r.action),
        );
      return {
        forge,
        google,
        now,
        sync,
        enforce,
        save,
        view,
        lift,
        restore,
        settings,
        audited,
        mails,
        caps,
        lifts,
      };
    }

    /** A hard cap of 600 EUR saved, proposed and merged. */
    async function inForce(options: Options = {}) {
      const t = await start(createForge(), options);
      await t.save();
      await t.sync();
      t.forge.merge();
      await t.sync();
      return t;
    }

    it('enforces nothing until the request is merged, and says what it waits for', async () => {
      const t = await start(createForge(), { net: 900 });
      const saved = await t.save();
      expect(saved.waitsForMerge).toBe(true);
      await t.sync();
      await t.enforce();
      expect(t.caps).toEqual([]);
      const url = t.forge.requests[0].url;
      const waiting = await t.view();
      expect(waiting.hardCap).toEqual({
        enforced: false,
        reason: 'waits_for_merge',
      });
      expect(waiting.capChange).toEqual({
        state: 'waiting',
        changeRequestUrl: url,
        inForce: { capMode: 'SOFT', capAmount: null },
      });
      expect(t.forge.requests[0].description).toContain(
        'takes effect when this change request is merged',
      );
      t.forge.merge();
      await t.sync();
      await t.enforce();
      expect(t.caps).toEqual([600]);
      const done = await t.view();
      expect(done.capChange).toBeUndefined();
      expect(done.hardCap).toEqual({ enforced: true });
      expect(await t.audited()).toContain('cap.change.applied');
    });

    it.each([
      ['raised', ['HARD', 1000, 20], 600],
      ['lowered', ['HARD', 300, 20], 600],
      ['given another margin', ['HARD', 500, 50], 600],
    ] as const)(
      'keeps the previous cap while one %s waits',
      async (_n, change, previous) => {
        const t = await inForce();
        await t.save(...(change as ['HARD', number, number]));
        await t.sync();
        const view = await t.view();
        expect(view.capChange).toMatchObject({
          state: 'waiting',
          inForce: { capMode: 'HARD', capAmount: previous },
        });
        t.now.net = 100_000;
        await t.enforce();
        expect(t.caps).toEqual([previous]);
        expect(t.mails.at(-1)!.text).toContain(
          `waits for the merge of ${t.forge.requests[1].url}`,
        );
      },
    );

    it('keeps a hard cap turned soft until the merge', async () => {
      const t = await inForce();
      await t.save('SOFT');
      await t.sync();
      expect((await t.view()).capChange).toMatchObject({
        state: 'waiting',
        inForce: { capMode: 'HARD', capAmount: 600 },
      });
      t.now.net = 700;
      await t.enforce();
      expect(t.caps).toEqual([600]);
      await t.lift();
      t.forge.merge();
      await t.sync();
      expect((await t.view()).capChange).toBeUndefined();
      t.now.net = 100_000;
      await t.enforce();
      expect(t.caps).toEqual([600]);
    });

    it('changes nothing when the request is closed without a merge, and tells', async () => {
      const t = await inForce();
      await t.save('HARD', 1000);
      await t.sync();
      t.forge.close();
      await t.sync();
      const url = t.forge.requests[1].url;
      expect((await t.view()).capChange).toMatchObject({
        state: 'refused',
        changeRequestUrl: url,
        inForce: { capMode: 'HARD', capAmount: 600 },
      });
      expect(
        t.mails.filter(m => m.text.includes(url) && /closed/.test(m.text)),
      ).toHaveLength(1);
      expect(await t.audited()).toContain('cap.change.refused');
      await t.sync();
      t.now.net = 700;
      await t.enforce();
      expect(t.caps).toEqual([600]);
    });

    it('applies the merged values in turn when saved again while a request is open', async () => {
      const t = await start();
      await t.save('HARD', 500);
      await t.sync();
      await t.save('HARD', 1000);
      await t.sync();
      expect(t.forge.requests).toHaveLength(1);
      const waiting = await t.view();
      expect(waiting.capChange).toMatchObject({
        state: 'waiting',
        inForce: { capMode: 'SOFT' },
        openRequest: {
          url: t.forge.requests[0].url,
          carries: { capMode: 'HARD', capAmount: 600 },
          onMerge: 'applies',
        },
      });
      expect(waiting.capChange.changeRequestUrl).toBeUndefined();
      t.forge.merge(0);
      await t.sync();
      expect(t.forge.requests).toHaveLength(2);
      expect((await t.view()).capChange).toMatchObject({
        changeRequestUrl: t.forge.requests[1].url,
        inForce: { capMode: 'HARD', capAmount: 600 },
      });
      t.forge.merge(1);
      await t.sync();
      expect((await t.view()).capChange).toBeUndefined();
      t.now.net = 100_000;
      await t.enforce();
      expect(t.caps).toEqual([1200]);
    });

    it('is in force at once when the file already holds it', async () => {
      const t = await inForce();
      await t.save();
      await t.sync();
      expect(t.forge.requests).toHaveLength(1);
      expect((await t.view()).capChange).toBeUndefined();
      await knex('spend_cap_gate').del();
      await knex('spend_project_policies').update({ cap_mode: 'SOFT' });
      await t.save();
      await t.sync();
      expect(t.forge.requests).toHaveLength(1);
      expect((await t.view()).capChange).toBeUndefined();
    });

    it('waits while the Git host is down, through a restart, seen by every replica', async () => {
      const t = await start();
      await t.save();
      await t.sync();
      t.forge.merge();
      t.forge.down = true;
      await t.sync();
      expect((await t.view()).capChange).toMatchObject({ state: 'waiting' });
      const restarted = await start(t.forge, { net: 900 });
      const replica = await start(t.forge, { net: 900 });
      await restarted.enforce();
      expect(restarted.caps).toEqual([]);
      t.forge.down = false;
      await restarted.sync();
      await replica.sync();
      await replica.enforce();
      expect(replica.caps).toEqual([600]);
      expect((await restarted.view()).capChange).toBeUndefined();
      expect(
        (await restarted.audited()).filter(a => a === 'cap.change.applied'),
      ).toHaveLength(1);
    });

    it.each([
      ['another margin', { hardCapMarginPct: 90 }],
      ['another amount', { amount: { units: '9999', nanos: 0 } }],
      ['no cap', { capMode: undefined, hardCapMarginPct: undefined }],
    ])(
      'never applies a merged file that holds %s: the cap before stays, and it is said',
      async (_n, edited) => {
        const t = await inForce();
        await t.save('HARD', 1000);
        await t.sync();
        t.forge.merge(1, edited);
        await t.sync();
        expect((await t.view()).capChange).toMatchObject({
          state: 'differs',
          inForce: { capMode: 'HARD', capAmount: 600 },
        });
        expect(t.mails.filter(m => /differs/.test(m.text))).toHaveLength(1);
        t.now.net = 100_000;
        await t.enforce();
        expect(t.caps).toEqual([600]);
      },
    );

    it('says a later hand edit, keeps the cap, and applies the file once it holds the saved values', async () => {
      const t = await inForce();
      t.forge.edit({ hardCapMarginPct: 90 });
      const later = () => knex('spend_cap_gate').update({ checked_at: null });
      await later();
      await t.sync();
      await later();
      await t.sync();
      expect((await t.view()).capChange).toMatchObject({
        state: 'differs',
        inForce: { capMode: 'HARD', capAmount: 600 },
      });
      expect(t.mails.filter(m => /differs/.test(m.text))).toHaveLength(1);
      t.forge.edit({ hardCapMarginPct: 20 });
      await later();
      await t.sync();
      expect((await t.view()).capChange).toBeUndefined();
    });

    it('lifts at once, without a merge, and the lift holds', async () => {
      const t = await inForce({ net: 900 });
      await t.enforce();
      await t.save('HARD', 1000);
      expect((await t.lift()).status).toBe(200);
      expect(t.lifts).toEqual([PROJECT]);
      await t.enforce();
      expect(t.caps).toEqual([600]);
    });

    it('arms the Google cap only after the merge', async () => {
      const google = createSimulatedSpendCapApi();
      const t = await start(
        createForge(),
        { provider: 'gcp-native-spend-cap' },
        google,
      );
      await t.save();
      await t.sync();
      await t.enforce();
      expect(google.budgets.size).toBe(0);
      t.forge.merge();
      await t.sync();
      await t.enforce();
      expect(google.budgets.size).toBe(1);
    });

    it('records a dry run of the saved cap in shadow mode, and waits for a merge when live', async () => {
      const shadow = await start(createForge(), { mode: 'shadow', net: 900 });
      await shadow.save();
      await shadow.sync();
      await shadow.enforce();
      expect(shadow.forge.requests).toEqual([]);
      expect((await knex('spend_caps')).map(c => c.status)).toEqual([
        'dry_run',
      ]);
      const live = await start(shadow.forge, { net: 900 });
      await live.enforce();
      expect(live.caps).toEqual([]);
    });

    it('keeps in force at the switch the caps saved before it, and none after it is off', async () => {
      const off = await start(createForge(), { writeHardCap: false, net: 900 });
      await off.save();
      await off.enforce();
      expect(off.caps).toEqual([600]);
      const on = await start(off.forge, { net: 100_000 });
      expect((await on.view()).capChange).toBeUndefined();
      expect((await on.view()).hardCap).toEqual({ enforced: true });
      await on.save('HARD', 1000);
      expect((await on.view()).capChange).toMatchObject({
        inForce: { capAmount: 600 },
      });
      const offAgain = await start(off.forge, { writeHardCap: false });
      expect((await offAgain.view()).capChange).toBeUndefined();
      expect(await knex('spend_cap_gate')).toEqual([]);
    });

    it.each([
      ['the switch off', { writeHardCap: false }],
      ['api mode', { mutationMode: 'api' as const }],
    ])(
      'applies a saved cap at once with %s, and says so',
      async (_n, options) => {
        const t = await start(createForge(), { ...options, net: 900 });
        const saved = await t.save();
        expect(saved.waitsForMerge).toBeUndefined();
        await t.enforce();
        expect(t.caps).toEqual([600]);
        expect((await t.settings()).capAppliesOn).toBe('save');
        expect((await t.view()).capChange).toBeUndefined();
      },
    );

    it('says in the settings that a cap waits for the merge', async () => {
      const t = await start();
      expect((await t.settings()).capAppliesOn).toBe('merge');
    });

    it('never waits for a soft budget, nor for the same values saved again', async () => {
      const t = await start();
      expect((await t.save('SOFT', 500)).waitsForMerge).toBeUndefined();
      expect((await t.save('SOFT', 900)).waitsForMerge).toBeUndefined();
      expect((await t.view()).capChange).toBeUndefined();
      const hard = await inForce();
      expect((await hard.save()).waitsForMerge).toBeUndefined();
      expect((await hard.view()).capChange).toBeUndefined();
    });

    it('keeps the cap when the merged file still holds one that was turned off', async () => {
      const t = await inForce();
      await t.save('SOFT');
      await t.sync();
      t.forge.merge(1, { capMode: 'HARD', hardCapMarginPct: 20 });
      await t.sync();
      expect((await t.view()).capChange).toMatchObject({
        state: 'differs',
        inForce: { capMode: 'HARD', capAmount: 600 },
      });
    });

    it('tells the saved cap in shadow mode, whatever waits for live', async () => {
      const t = await inForce();
      await t.save('SOFT');
      const shadow = await start(t.forge, { mode: 'shadow' });
      expect((await shadow.view()).hardCap).toBeUndefined();
    });

    describe('an open request that carries something else than the saved policy', () => {
      it.each([
        ['turned soft', ['SOFT', 500, 20]],
        ['saved back to the cap in force', ['HARD', 500, 20]],
      ] as const)(
        'is shown, applies nothing once the newer save is %s, and is told',
        async (_n, back) => {
          const t = await inForce();
          await t.save('HARD', 1000);
          await t.sync();
          await t.save(...(back as unknown as ['HARD', number, number]));
          const url = t.forge.requests[1].url;
          expect((await t.view()).capChange.openRequest).toEqual({
            url,
            carries: { capMode: 'HARD', capAmount: 1200 },
            onMerge: 'nothing',
          });
          t.forge.merge(1);
          await t.sync();
          t.now.net = 100_000;
          await t.enforce();
          expect(t.caps).toEqual([600]);
          expect(await t.audited()).toContain('cap.change.cancelled');
          expect(
            t.mails.filter(m => m.text.includes(url) && /nothing/.test(m.text)),
          ).toHaveLength(1);
        },
      );

      it('applies nothing of a first cap turned soft before its merge', async () => {
        const t = await start(createForge(), { net: 900 });
        await t.save();
        await t.sync();
        await t.save('SOFT');
        expect((await t.view()).capChange).toMatchObject({
          state: 'open_request',
          openRequest: { onMerge: 'nothing' },
        });
        t.forge.merge();
        await t.sync();
        await t.enforce();
        expect(t.caps).toEqual([]);
      });
    });

    it('audits and mails every change of the cap in force', async () => {
      const t = await inForce();
      expect(
        (await t.audited()).filter(a => a === 'cap.change.applied'),
      ).toHaveLength(1);
      expect(t.mails.filter(m => /is now in force/.test(m.text))).toHaveLength(
        1,
      );
    });

    describe('a request that may still be merged is read again', () => {
      const refused = async () => {
        const t = await inForce();
        await t.save('HARD', 1000);
        await t.sync();
        t.forge.close();
        await t.sync();
        return t;
      };

      it('says it was refused, on the page and on the next cap mail', async () => {
        const t = await refused();
        expect((await t.view()).capChange.state).toBe('refused');
        t.now.net = 100_000;
        await t.enforce();
        expect(t.mails.at(-1)!.text).toContain('was closed without a merge');
        expect(t.mails.at(-1)!.text).not.toContain('waits for the merge');
      });

      it('a first cap refused reads refused, not waiting', async () => {
        const t = await start();
        await t.save();
        await t.sync();
        t.forge.close();
        await t.sync();
        expect((await t.view()).hardCap).toEqual({
          enforced: false,
          reason: 'merge_refused',
        });
      });

      it('applies one merged after it was closed', async () => {
        const t = await refused();
        t.forge.merge(1);
        await t.sync();
        expect((await t.view()).capChange).toBeUndefined();
        t.now.net = 100_000;
        await t.enforce();
        expect(t.caps).toEqual([1200]);
      });

      it('shows one reopened as waiting, and applies it once merged', async () => {
        const t = await refused();
        t.forge.reopen(1);
        await t.sync();
        expect((await t.view()).capChange).toMatchObject({
          state: 'waiting',
          changeRequestUrl: t.forge.requests[1].url,
        });
        t.forge.merge(1);
        await t.sync();
        expect((await t.view()).capChange).toBeUndefined();
      });

      it('reads a reopened request that removes a cap, so that it stops capping', async () => {
        const t = await inForce();
        await t.save('SOFT');
        await t.sync();
        t.forge.close();
        await t.sync();
        t.forge.reopen(1);
        t.forge.merge(1);
        await t.sync();
        t.now.net = 100_000;
        await t.enforce();
        expect(t.caps).toEqual([]);
      });

      it('does not apply one merged after a newer save was merged', async () => {
        const t = await refused();
        await t.save('HARD', 700);
        await t.sync();
        t.forge.merge(2);
        await t.sync();
        t.forge.requests[1].state = 'merged';
        await t.sync();
        t.now.net = 100_000;
        await t.enforce();
        expect(t.caps).toEqual([840]);
        // Superseded: it applies nothing, and nothing is left to say of the project.
        expect((await t.view()).capChange).toBeUndefined();
        expect(await t.audited()).toContain('cap.change.cancelled');
      });

      it('applies nothing of a request proposed before a merged one, reopened and merged after it (review 5)', async () => {
        const t = await refused();
        await t.save('HARD', 700);
        await t.sync();
        t.forge.reopen(1);
        await t.sync();
        t.forge.merge(2);
        await t.sync();
        t.forge.merge(1);
        await t.sync();
        t.now.net = 100_000;
        await t.enforce();
        expect(t.caps).toEqual([840]);
        expect((await t.view()).capChange?.state).not.toBe('waiting');
        const url = t.forge.requests[1].url;
        expect(
          t.mails.filter(
            m => m.text.includes(url) && /applies nothing/.test(m.text),
          ).length,
        ).toBeGreaterThan(0);
      });

      it('waits again once a refused cap is saved again', async () => {
        const t = await refused();
        await t.save('HARD', 1000);
        expect((await t.view()).capChange.state).toBe('waiting');
        await t.sync();
        expect((await t.view()).capChange).toMatchObject({
          state: 'waiting',
          changeRequestUrl: t.forge.requests[2].url,
        });
      });

      it('waits for a reopened request although a later one with the same values was refused', async () => {
        const t = await refused();
        await t.save('HARD', 1000);
        await t.sync();
        t.forge.close(2);
        await t.sync();
        expect((await t.view()).capChange.state).toBe('refused');
        t.forge.reopen(1);
        await t.sync();
        expect((await t.view()).capChange).toMatchObject({
          state: 'waiting',
          changeRequestUrl: t.forge.requests[1].url,
        });
      });

      it('does not read as refused a cap whose refused request was superseded', async () => {
        const t = await refused();
        await t.save('HARD', 700);
        await t.sync();
        t.forge.merge(2);
        await t.sync();
        await t.save('HARD', 1000);
        expect((await t.view()).capChange.state).toBe('waiting');
      });

      it('says no wait in shadow mode, where nothing is proposed', async () => {
        const t = await inForce();
        const shadow = await start(t.forge, { mode: 'shadow' });
        await shadow.save('HARD', 1000);
        await shadow.sync();
        expect((await shadow.view()).capChange).toBeUndefined();
      });

      it('applies a first cap once the file is set back to the saved values', async () => {
        const t = await start(createForge(), { net: 900 });
        await t.save();
        await t.sync();
        t.forge.merge(0, { hardCapMarginPct: 90 });
        await t.sync();
        expect((await t.view()).capChange.state).toBe('differs');
        t.forge.edit({ hardCapMarginPct: 20 });
        await t.sync();
        expect((await t.view()).capChange).toBeUndefined();
        await t.enforce();
        expect(t.caps).toEqual([600]);
      });
    });

    describe.each([
      ['the switch is turned off', { writeHardCap: false }],
      ['the plugin moves to api mode', { mutationMode: 'api' as const }],
    ])('when %s', (_n, off) => {
      it('keeps the cap before a refused one until the next save, and audits both', async () => {
        const t = await inForce();
        await t.save('HARD', 1000);
        await t.sync();
        t.forge.close();
        await t.sync();
        const then = await start(t.forge, { ...off, net: 100_000 });
        expect((await then.view()).capChange).toMatchObject({
          state: 'refused',
          inForce: { capAmount: 600 },
        });
        await then.enforce();
        expect(then.caps).toEqual([600]);
        expect(await then.audited()).toContain('cap.change.kept');
        // Said once, not at every start.
        const again = await start(t.forge, { ...off, net: 100_000 });
        expect(
          (await again.audited()).filter(a => a === 'cap.change.kept'),
        ).toHaveLength(1);
        await then.save('HARD', 1000);
        expect((await then.view()).capChange).toBeUndefined();
        expect(
          (await then.audited()).filter(a => a === 'cap.change.applied'),
        ).toHaveLength(2);
      });

      it('applies a cap that waited, logged and audited', async () => {
        const t = await inForce();
        await t.save('HARD', 1000);
        const then = await start(t.forge, { ...off, net: 100_000 });
        await then.enforce();
        expect(then.caps).toEqual([1200]);
        expect(
          (await then.audited()).filter(a => a === 'cap.change.applied'),
        ).toHaveLength(2);
      });
    });

    it('lifting a Google cap holds what is in force, not what waits', async () => {
      const google = createSimulatedSpendCapApi();
      const t = await start(
        createForge(),
        { provider: 'gcp-native-spend-cap' },
        google,
      );
      await t.save();
      await t.sync();
      t.forge.merge();
      await t.sync();
      await t.enforce();
      google.spend(PROJECT, GEMINI, 700);
      await t.enforce();
      await t.save('HARD', 1000);
      expect((await t.lift()).status).toBe(200);
      const [cap] = await knex('spend_caps');
      expect(Number(cap.held_up_to)).toBe(600);
      // The lift held 600 only: the merged raise arms Google's cap again.
      await t.sync();
      t.forge.merge();
      await t.sync();
      await t.enforce();
      const [armed] = await knex('spend_native_caps');
      expect(armed.state).toBe('armed');
      expect(
        ([...google.budgets.values()][0] as any).amount.specifiedAmount.units,
      ).toBe('1200');
    });

    it('restores a Google cap changed by hand to what is in force, not to what waits', async () => {
      const google = createSimulatedSpendCapApi();
      const t = await start(
        createForge(),
        { provider: 'gcp-native-spend-cap' },
        google,
      );
      await t.save();
      await t.sync();
      t.forge.merge();
      await t.sync();
      await t.enforce();
      const budget = () => [...google.budgets.values()][0] as any;
      budget().amount.specifiedAmount.units = '50';
      await t.enforce();
      await t.save('HARD', 1000);
      expect((await t.restore()).status).toBeLessThan(300);
      expect(budget().amount.specifiedAmount.units).toBe('600');
    });

    it('applies a cancelled request again once its values are saved again', async () => {
      const t = await inForce();
      await t.save('HARD', 1000);
      await t.sync();
      await t.save('SOFT');
      await t.save('HARD', 1000);
      expect((await t.view()).capChange.changeRequestUrl).toBe(
        t.forge.requests[1].url,
      );
      t.forge.merge(1);
      await t.sync();
      expect((await t.view()).capChange).toBeUndefined();
      expect(await t.audited()).not.toContain('cap.change.cancelled');
    });

    it('says nothing of a merged file while a request is open', async () => {
      const t = await inForce();
      await t.save('HARD', 1000);
      await t.sync();
      t.forge.edit({ hardCapMarginPct: 90 });
      await knex('spend_cap_gate').update({ checked_at: null });
      await t.sync();
      expect(t.mails.filter(m => /differs/.test(m.text))).toEqual([]);
    });

    it('applies no newly merged cap while the lift of the last one is not confirmed (#148)', async () => {
      const t = await inForce({ net: 900, liftFails: true });
      await t.enforce();
      await t.lift();
      await t.save('HARD', 700);
      await t.sync();
      t.forge.merge();
      await t.sync();
      await t.enforce();
      expect(t.caps).toEqual([600]);
      expect((await t.view()).cap.status).toBe('lift_unconfirmed');
    });

    it('saves a policy only once the merge being recorded is done', async () => {
      const t = await start();
      await t.save('SOFT');
      let saved = false;
      let release = () => {};
      const held = new Promise<void>(r => {
        release = r;
      });
      let locked = () => {};
      const taken = new Promise<void>(r => {
        locked = r;
      });
      const holder = knex.transaction(async trx => {
        await createCapGateStore(trx).lock(PROJECT);
        locked();
        await held;
      });
      await taken;
      const writing = t.save().then(() => {
        saved = true;
      });
      await new Promise(r => setTimeout(r, 300));
      expect(saved).toBe(false);
      release();
      await Promise.all([holder, writing]);
    });

    it('caps nothing for a project removed from the inventory', async () => {
      const t = await inForce();
      t.now.gone = true;
      t.now.net = 900;
      await t.enforce();
      expect(t.caps).toEqual([]);
    });
  },
);
