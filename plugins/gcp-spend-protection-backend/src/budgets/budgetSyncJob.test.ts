import { mockServices } from '@backstage/backend-test-utils';
import {
  AuditAfterWriteError,
  createGitlabGitOpsProvider,
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  budgetFileSchema,
  readSpendProtectionConfig,
  SpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { Knex } from 'knex';
import { applyMigrations } from '../store/migrations';
import { createOutboxStore, OutboxStore } from '../store/OutboxStore';
import { createChannelStore } from '../store/ChannelStore';
import { createContactsStore } from '../store/ContactsStore';
import { createSpendStore, SpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { createSimulatedBudgetsClient } from './budgetsClient';
import { BUDGET_SYNC_JOB, runBudgetSync } from './budgetSyncJob';
import { createSimulatedNotificationChannelsClient } from './notificationChannelsClient';

const ACCOUNT = '000000-000000-000000';
const TOPIC = 'projects/demo-project-001/topics/spend-budgets';
const T0 = new Date('2026-11-10T10:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function config(over: Record<string, unknown> = {}): SpendProtectionConfig {
  const r = readSpendProtectionConfig({
    mode: 'active',
    currency: 'EUR',
    billingAccountId: ACCOUNT,
    pubsub: { topic: TOPIC },
    gitops: { repository: 'platform/budgets' },
    ...over,
  });
  if (!r.configured || r.issues.length) throw new Error(JSON.stringify(r));
  return r.config;
}

describeWithPostgres(`${BUDGET_SYNC_JOB} job on PostgreSQL 16`, () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let store: SpendStore;
  let outbox: OutboxStore;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
    store = createSpendStore(knex);
    outbox = createOutboxStore(knex);
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    await knex('spend_budget_sync').del();
    await knex('spend_project_policies').del();
  });

  async function savePolicy(projectId: string, threshold: number, when: Date) {
    const current = await store.getPolicy(projectId);
    await store.upsertPolicy({
      projectId,
      environment: 'env-a',
      monthlyThreshold: threshold,
      currency: 'EUR',
      capMode: 'SOFT',
      hardCapMarginPct: null,
      enforcementProvider: null,
      pacingEnabled: true,
      pacingConfig: null,
      budgetResourceName: current?.budgetResourceName ?? null,
      updatedBy: 'owner@example.com',
      updatedAt: when,
    });
    await outbox.queueBudgetSync(projectId, when);
  }

  function deps(over: Partial<Parameters<typeof runBudgetSync>[0]> = {}) {
    const budgets = createSimulatedBudgetsClient();
    const gitops = createSimulatedGitOpsProvider();
    const audit = createInMemoryAuditLog();
    return {
      budgets,
      gitops,
      audit,
      base: {
        store,
        outbox,
        budgets,
        contacts: createContactsStore(knex),
        channels: createSimulatedNotificationChannelsClient(),
        channelRecords: createChannelStore(knex),
        installationUrl: 'https://portal.example.com',
        gitops,
        audit,
        config: config(),
        coreShadowMode: false,
        simulatedClients: false,
        lookupProject: async () => ({ projectNumber: undefined }),
        logger: mockServices.logger.mock(),
        now: () => at(1),
        ...over,
      },
    };
  }

  describe('mutationMode: api', () => {
    it('creates one budget scoped to the project with the spec thresholds, and stores its resource name', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets, audit } = deps();
      const summary = await runBudgetSync(base);
      expect(summary).toMatchObject({
        status: 'succeeded',
        synced: 1,
        failed: 0,
      });
      const [budget] = [...budgets.budgets.values()];
      expect(budget.budgetFilter.projects).toEqual([
        'projects/demo-project-001',
      ]);
      expect(
        budget.thresholdRules.map(r => [r.thresholdPercent, r.spendBasis]),
      ).toEqual([
        [0.5, 'CURRENT_SPEND'],
        [0.9, 'CURRENT_SPEND'],
        [1.0, 'CURRENT_SPEND'],
        [1.5, 'CURRENT_SPEND'],
        [1.0, 'FORECASTED_SPEND'],
      ]);
      expect(budget.notificationsRule?.pubsubTopic).toBe(TOPIC);
      expect(
        (await store.getPolicy('demo-project-001'))?.budgetResourceName,
      ).toBe(budget.name);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('SYNCED');
      expect(audit.entries).toContainEqual(
        expect.objectContaining({
          action: 'budget.sync',
          target: 'demo-project-001',
          dryRun: false,
        }),
      );
    });

    it('uses the project number when gcp-core knows it', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const number = String(10 ** 11 + 7);
      const { base, budgets } = deps({
        lookupProject: async () => ({ projectNumber: number }),
      });
      await runBudgetSync(base);
      expect([...budgets.budgets.values()][0].budgetFilter.projects).toEqual([
        `projects/${number}`,
      ]);
    });

    it('patches the existing budget on a new threshold, and writes nothing when it already matches', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets } = deps();
      await runBudgetSync(base);
      await savePolicy('demo-project-001', 800, at(2));
      await runBudgetSync({ ...base, now: () => at(3) });
      expect(budgets.budgets.size).toBe(1);
      expect(
        [...budgets.budgets.values()][0].amount.specifiedAmount?.units,
      ).toBe('800');
      await outbox.queueBudgetSync('demo-project-001', at(4));
      budgets.calls.length = 0;
      await runBudgetSync({ ...base, now: () => at(5) });
      expect(budgets.calls.filter(c => c.startsWith('patch'))).toEqual([]);
    });

    it('shadow mode (plugin or gcp-core): no API call, audited as shadow_skip, state SHADOW', async () => {
      for (const variant of [
        { config: config({ mode: 'shadow' }) },
        { coreShadowMode: true },
      ]) {
        await knex('spend_budget_sync').del();
        await savePolicy('demo-project-001', 500, T0);
        const { base, budgets, audit } = deps(variant);
        await runBudgetSync(base);
        expect(budgets.calls.filter(c => /^(create|patch)/.test(c))).toEqual(
          [],
        );
        expect(audit.entries).toContainEqual(
          expect.objectContaining({
            action: 'budget.sync',
            dryRun: true,
            details: expect.objectContaining({ outcome: 'shadow_skip' }),
          }),
        );
        expect(
          (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
        ).toBe('SHADOW');
      }
    });

    it('a SHADOW row is left alone while shadow mode lasts, and synced once the plugin goes active', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const shadowDeps = deps({ config: config({ mode: 'shadow' }) });
      await runBudgetSync(shadowDeps.base);
      expect(shadowDeps.audit.entries).toHaveLength(1);
      // Shadow mode, later: the SHADOW row is not handled again (no second shadow_skip).
      await runBudgetSync({ ...shadowDeps.base, now: () => at(600) });
      expect(shadowDeps.audit.entries).toHaveLength(1);
      // Go-live: the same row is picked up without a new save.
      const { base, budgets } = deps({ now: () => at(601) });
      expect(await runBudgetSync(base)).toMatchObject({ synced: 1 });
      expect(budgets.budgets.size).toBe(1);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('SYNCED');
    });

    it('re-reads and retries once on an etag conflict', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets } = deps();
      await runBudgetSync(base);
      const name = [...budgets.budgets.keys()][0];
      await savePolicy('demo-project-001', 700, at(2));
      // Someone edits the budget between our read and our patch, once.
      const get = budgets.get.bind(budgets);
      let edits = 0;
      budgets.get = async n => {
        const b = await get(n);
        if (edits++ === 0) budgets.touch(name);
        return b;
      };
      const summary = await runBudgetSync({ ...base, now: () => at(3) });
      expect(summary).toMatchObject({ synced: 1, failed: 0 });
      expect(budgets.budgets.get(name)?.amount.specifiedAmount?.units).toBe(
        '700',
      );
    });

    it('fails the project (named in the run) after a second conflict, and retries it later', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets } = deps();
      await runBudgetSync(base);
      const name = [...budgets.budgets.keys()][0];
      await savePolicy('demo-project-001', 700, at(2));
      const get = budgets.get.bind(budgets);
      budgets.get = async n => {
        const b = await get(n);
        budgets.touch(name);
        return b;
      };
      const summary = await runBudgetSync({ ...base, now: () => at(3) });
      expect(summary).toMatchObject({
        status: 'failed',
        failed: 1,
        failedProjects: ['demo-project-001'],
      });
      const [state] = await outbox.budgetSyncStates(['demo-project-001']);
      expect(state).toMatchObject({ status: 'FAILED', attempts: 1 });
      expect(state.lastError).toContain('CONFLICT');
      const runs = await knex('spend_job_runs')
        .where({ job_name: BUDGET_SYNC_JOB })
        .orderBy('id', 'desc')
        .first();
      expect(runs.status).toBe('failed');
    });

    it('recreates a budget deleted outside the plugin, audited', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets, audit } = deps();
      await runBudgetSync(base);
      const name = [...budgets.budgets.keys()][0];
      budgets.remove(name);
      await outbox.queueBudgetSync('demo-project-001', at(2));
      await runBudgetSync({ ...base, now: () => at(3) });
      expect(budgets.budgets.size).toBe(1);
      const recreated = [...budgets.budgets.keys()][0];
      expect(recreated).not.toBe(name);
      expect(
        (await store.getPolicy('demo-project-001'))?.budgetResourceName,
      ).toBe(recreated);
      expect(audit.entries).toContainEqual(
        expect.objectContaining({
          action: 'budget.sync',
          details: expect.objectContaining({ recreated: true }),
        }),
      );
    });

    it('a budget created but not recorded (store error) is found by display name on the retry, never created twice', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets } = deps();
      let failOnce = true;
      const flakyStore = {
        ...store,
        setBudgetResource: async (
          projectId: string,
          name: string,
          expected?: string | null,
        ) => {
          if (failOnce) {
            failOnce = false;
            throw new Error('connection terminated');
          }
          return store.setBudgetResource(projectId, name, expected);
        },
      };
      const first = await runBudgetSync({ ...base, store: flakyStore });
      expect(first).toMatchObject({ failed: 1 });
      expect(budgets.budgets.size).toBe(1);
      await savePolicy('demo-project-001', 600, at(2));
      const second = await runBudgetSync({
        ...base,
        store: flakyStore,
        now: () => at(30),
      });
      expect(second).toMatchObject({ synced: 1, failed: 0 });
      expect(budgets.calls.filter(c => c.startsWith('create'))).toHaveLength(1);
      const [only] = [...budgets.budgets.values()];
      expect(only.amount.specifiedAmount?.units).toBe('600');
      expect(
        (await store.getPolicy('demo-project-001'))?.budgetResourceName,
      ).toBe(only.name);
    });

    describe("a recorded or listed budget is written only when it is the project's own", () => {
      const foreign = (
        budgets: ReturnType<typeof createSimulatedBudgetsClient>,
        name: string,
        projects: string[],
        displayName = 'gcp-spend-protection demo-project-001',
      ) => {
        budgets.budgets.set(name, {
          name,
          etag: 'e-foreign',
          displayName,
          budgetFilter: { projects },
          amount: {
            specifiedAmount: { currencyCode: 'EUR', units: '42', nanos: 0 },
          },
          thresholdRules: [],
        });
      };
      const record = async (name: string) => {
        await store.setBudgetResource('demo-project-001', name);
      };

      it.each([
        [
          'another scope on the billing account',
          `billingAccounts/${ACCOUNT}/budgets/zzz`,
          ['projects/demo-project-003'],
        ],
        [
          'a scope wider than the project',
          `billingAccounts/${ACCOUNT}/budgets/zzz`,
          ['projects/demo-project-001', 'projects/demo-project-003'],
        ],
        [
          'another billing account',
          'billingAccounts/999999-999999-999999/budgets/zzz',
          ['projects/demo-project-001'],
        ],
      ])(
        'a recorded budget of %s is never patched; the project gets its own budget, recorded',
        async (_c, name, projects) => {
          await savePolicy('demo-project-001', 500, T0);
          // The wider one also tracks the project: a second budget is the configured choice.
          const { base, budgets } = deps({
            config: config({ budgets: { allowSecond: true } }),
          });
          foreign(budgets, name, projects);
          await record(name);
          const before = JSON.stringify(budgets.budgets.get(name));
          const summary = await runBudgetSync(base);
          expect(summary).toMatchObject({ synced: 1, failed: 0 });
          expect(budgets.calls.filter(c => c === `patch ${name}`)).toEqual([]);
          // Not even read on another billing account.
          expect(budgets.calls.filter(c => c.includes('999999'))).toEqual([]);
          expect(JSON.stringify(budgets.budgets.get(name))).toBe(before);
          const own = (await store.getPolicy('demo-project-001'))
            ?.budgetResourceName;
          expect(own).not.toBe(name);
          expect(own).toMatch(new RegExp(`^billingAccounts/${ACCOUNT}/`));
          expect(budgets.budgets.get(own!)?.budgetFilter.projects).toEqual([
            'projects/demo-project-001',
          ]);
        },
      );

      it('a listed budget of the display name that tracks more than the project is never adopted nor patched', async () => {
        await savePolicy('demo-project-001', 500, T0);
        const { base, budgets } = deps();
        const name = `billingAccounts/${ACCOUNT}/budgets/shared`;
        foreign(budgets, name, [
          'projects/demo-project-001',
          'projects/demo-project-003',
        ]);
        await runBudgetSync(base);
        expect(budgets.calls.filter(c => c === `patch ${name}`)).toEqual([]);
        expect(budgets.budgets.get(name)?.amount.specifiedAmount?.units).toBe(
          '42',
        );
        expect(
          (await store.getPolicy('demo-project-001'))?.budgetResourceName,
        ).not.toBe(name);
      });

      it('a listed budget of the display name reported by project number is never adopted by name, nor written', async () => {
        await savePolicy('demo-project-001', 500, T0);
        const { base, budgets } = deps();
        const name = `billingAccounts/${ACCOUNT}/budgets/by-number`;
        foreign(budgets, name, [`projects/${10 ** 11 + 7}`]);
        // The list is scoped server-side: the simulated one matches the scope the job asks for.
        budgets.listForScope = async () => [budgets.budgets.get(name)!];
        expect(await runBudgetSync(base)).toMatchObject({ synced: 1 });
        // Only its own creation: the listed one is not written.
        expect(budgets.calls.filter(c => /^patch/.test(c))).toEqual([]);
        expect(
          (await store.getPolicy('demo-project-001'))?.budgetResourceName,
        ).not.toBe(name);
      });

      it('a budget recorded by another writer during the run is kept, and the run fails the project', async () => {
        await savePolicy('demo-project-001', 500, T0);
        const { base, budgets } = deps();
        const create = budgets.create.bind(budgets);
        budgets.create = async (a, b) => {
          await record(`billingAccounts/${ACCOUNT}/budgets/other-writer`);
          return create(a, b);
        };
        const summary = await runBudgetSync(base);
        expect(summary).toMatchObject({ failed: 1 });
        expect(
          (await store.getPolicy('demo-project-001'))?.budgetResourceName,
        ).toBe(`billingAccounts/${ACCOUNT}/budgets/other-writer`);
      });
    });

    it('fails clearly without a billing account (config or gcp-core)', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets } = deps({
        config: config({ billingAccountId: undefined }),
      });
      const summary = await runBudgetSync(base);
      expect(summary).toMatchObject({ failed: 1 });
      expect(budgets.calls).toEqual([]);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].lastError,
      ).toContain('billing account');
    });

    it('a project saved again between the read of the queue and its attempt is not written for the older save', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets } = deps();
      await runBudgetSync({
        ...base,
        outbox: {
          ...outbox,
          dueBudgetSyncs: async (...args) => {
            const due = await outbox.dueBudgetSyncs(...args);
            await outbox.queueBudgetSync('demo-project-001', at(0.5));
            return due;
          },
        },
      });
      expect(budgets.calls).toEqual([]);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0],
      ).toMatchObject({ status: 'PENDING', attempts: 0 });
    });

    it('never reads a project saved again during the run as synced', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets } = deps();
      const create = budgets.create.bind(budgets);
      budgets.create = async (a, b) => {
        await outbox.queueBudgetSync('demo-project-001', at(2));
        return create(a, b);
      };
      await runBudgetSync(base);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('PENDING');
    });
  });

  describe('an audit failure after a successful write (suite review class 3)', () => {
    const failingAudit = () => {
      const inner = createInMemoryAuditLog();
      return Object.assign(inner, {
        append: async () => {
          throw new Error('audit table unavailable');
        },
      });
    };

    it('api: the budget counts as synced and is never created twice', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, budgets } = deps({ audit: failingAudit() });
      const summary = await runBudgetSync(base);
      expect(summary).toMatchObject({ synced: 1, failed: 0, auditFailures: 1 });
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('SYNCED');
      await runBudgetSync({ ...base, now: () => at(30) });
      expect(budgets.budgets.size).toBe(1);
    });

    it('shadow mode: an audit failure is a failure (nothing was written, the shadow_skip must be recorded)', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base } = deps({
        audit: failingAudit(),
        config: config({ mode: 'shadow' }),
      });
      expect(await runBudgetSync(base)).toMatchObject({ failed: 1 });
    });

    it('gitops: the change request is kept and never opened twice', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({
        audit: failingAudit(),
        config: config({ mutationMode: 'gitops' }),
      });
      await runBudgetSync(base);
      await runBudgetSync({ ...base, now: () => at(30) });
      expect(gitops.requests).toHaveLength(1);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('AWAITING_MERGE');
    });

    it("gitops: gcp-core's own audit failing after it opened the change request keeps it, counted, never opened twice", async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({
        config: config({ mutationMode: 'gitops' }),
      });
      // gcp-core wraps every GitOps provider in its shadow boundary: when its audit log (overrides.audit) fails after
      // the write, it throws AuditAfterWriteError carrying the opened change request.
      const open = gitops.openChangeRequest.bind(gitops);
      gitops.openChangeRequest = async input => {
        throw new AuditAfterWriteError(
          'gcpcore.gitops.change_request.open',
          await open(input),
        );
      };
      expect(await runBudgetSync(base)).toMatchObject({
        failed: 0,
        auditFailures: 1,
      });
      await runBudgetSync({ ...base, now: () => at(30) });
      expect(gitops.requests).toHaveLength(1);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('AWAITING_MERGE');
    });
  });

  describe('mutationMode: gitops', () => {
    const gitopsConfig = () => config({ mutationMode: 'gitops' });

    it('opens one change request with the budget file, keeps its link, and is synced once merged', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops, audit } = deps({ config: gitopsConfig() });
      await runBudgetSync(base);
      expect(audit.entries).toContainEqual(
        expect.objectContaining({
          action: 'budget.sync',
          target: 'demo-project-001',
          dryRun: false,
          details: expect.objectContaining({
            path: 'gcp-spend-budgets/demo-project-001.json',
            outcome: 'executed',
          }),
        }),
      );
      expect(gitops.requests).toHaveLength(1);
      expect(gitops.requests[0]).toMatchObject({
        repository: 'platform/budgets',
        actorEmail: 'owner@example.com',
        // gcp-core writes an ordinary project id byte for byte in the title, commit message and description.
        projectId: 'demo-project-001',
        title: 'Budget of demo-project-001: 500 EUR',
      });
      const [state] = await outbox.budgetSyncStates(['demo-project-001']);
      expect(state.status).toBe('AWAITING_MERGE');
      expect(state.changeRequest?.url).toBeTruthy();
      const content = await (async () => {
        gitops.merge(state.changeRequest!);
        return gitops.readFile(
          'platform/budgets',
          'gcp-spend-budgets/demo-project-001.json',
        );
      })();
      expect(budgetFileSchema.parse(JSON.parse(content!))).toMatchObject({
        projectId: 'demo-project-001',
        amount: { units: '500', nanos: 0 },
        pubsubTopic: TOPIC,
      });
      await runBudgetSync({ ...base, now: () => at(12) });
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('SYNCED');
      expect(gitops.requests).toHaveLength(1);
    });

    it('an ordinary <letters>-<digits> project id is written byte for byte in the title, commit message and description', async () => {
      // A GitLab host faked at the HTTP level, so that gcp-core's own writing rules run (helpers/trustedFields).
      const P = '/api/v4/projects/platform%2Fbudgets';
      const seen: Array<{ method: string; path: string; body: any }> = [];
      const gitops = createGitlabGitOpsProvider({
        baseUrl: 'https://gitlab.example.com',
        token: 'test-token',
        shadowMode: false,
        fetch: async (u, init) => {
          const url = new URL(u);
          const body = init.body ? JSON.parse(init.body) : undefined;
          seen.push({ method: init.method, path: url.pathname, body });
          let json: unknown;
          if (init.method === 'GET' && url.pathname === P) {
            json = { default_branch: 'main' };
          } else if (url.pathname === `${P}/repository/branches/main`) {
            // gcp-core reads the files at this commit and creates the request branch from it.
            json = { commit: { id: 'base' } };
          } else if (url.pathname === `${P}/repository/commits`) {
            json = { id: 'abc' };
          } else if (url.pathname === `${P}/merge_requests`) {
            json = {
              iid: 7,
              web_url:
                'https://gitlab.example.com/platform/budgets/-/merge_requests/7',
            };
          }
          const status = json === undefined ? 404 : 201;
          const text = json === undefined ? '' : JSON.stringify(json);
          return { status, ok: status < 300, text: async () => text };
        },
      });
      await savePolicy('project-123456', 500, T0);
      const { base } = deps({ config: gitopsConfig(), gitops });
      expect(await runBudgetSync(base)).toMatchObject({ failed: 0 });
      const commit = seen.find(s => s.path === `${P}/repository/commits`)!;
      const mr = seen.find(
        s => s.method === 'POST' && s.path === `${P}/merge_requests`,
      )!;
      expect(mr.body.title).toBe('Budget of project-123456: 500 EUR');
      // The title, then the line gcp-core adds to prove that a branch is its own (HOW_TO_INTEGRATE.md).
      expect(commit.body.commit_message).toMatch(
        /^Budget of project-123456: 500 EUR\n\nGcp-Core-Request: [0-9a-f-]{36}$/,
      );
      expect(mr.body.description).toContain(
        'Monthly budget of project-123456 set to 500 EUR',
      );
      for (const text of [
        mr.body.title,
        mr.body.description,
        commit.body.commit_message,
      ]) {
        expect(text).not.toContain('\u200B');
      }
    });

    it('does not open a second change request while one is open; proposes the new amount once it is merged', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({ config: gitopsConfig() });
      await runBudgetSync(base);
      await savePolicy('demo-project-001', 900, at(2));
      await runBudgetSync({ ...base, now: () => at(3) });
      expect(gitops.requests).toHaveLength(1);
      const [waiting] = await outbox.budgetSyncStates(['demo-project-001']);
      expect(waiting.status).toBe('PENDING');
      expect(waiting.lastError).toContain('open change request');
      gitops.merge(waiting.changeRequest!);
      await runBudgetSync({ ...base, now: () => at(60) });
      expect(gitops.requests).toHaveLength(2);
      expect(JSON.stringify(gitops.requests[1])).toContain('900');
    });

    it('a GitOps provider error fails the project in the run and is retried later (never a silent wait)', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({ config: gitopsConfig() });
      gitops.openChangeRequest = async () => {
        throw new Error('connect ECONNREFUSED git.example.com');
      };
      const summary = await runBudgetSync(base);
      expect(summary).toMatchObject({
        status: 'failed',
        failed: 1,
        failedProjects: ['demo-project-001'],
      });
      const [state] = await outbox.budgetSyncStates(['demo-project-001']);
      expect(state).toMatchObject({ status: 'FAILED', attempts: 1 });
      expect(state.lastError).not.toContain('git.example.com');
    });

    it('a change request closed without merge ends in REFUSED: reported failed once, never reopened until a new save', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({ config: gitopsConfig() });
      await runBudgetSync(base);
      const [opened] = await outbox.budgetSyncStates(['demo-project-001']);
      gitops.close(opened.changeRequest!);
      const summary = await runBudgetSync({ ...base, now: () => at(12) });
      expect(summary).toMatchObject({
        status: 'failed',
        failed: 1,
        failedProjects: ['demo-project-001'],
      });
      const [refused] = await outbox.budgetSyncStates(['demo-project-001']);
      expect(refused.status).toBe('REFUSED');
      expect(refused.lastError).toContain('closed without merge');
      expect(refused.changeRequest?.url).toBe(opened.changeRequest!.url);
      for (const min of [60, 600, 6000]) {
        await runBudgetSync({ ...base, now: () => at(min) });
      }
      expect(gitops.requests).toHaveLength(1);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('REFUSED');
      await savePolicy('demo-project-001', 600, at(7000));
      await runBudgetSync({ ...base, now: () => at(7001) });
      expect(gitops.requests).toHaveLength(2);
      expect(gitops.requests[1].branch).not.toBe(gitops.requests[0].branch);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('AWAITING_MERGE');
    });

    it.each([
      ['closed without merge', 'REFUSED', 'close'],
      ['merged', 'SYNCED', 'merge'],
    ] as const)(
      "a provider error while polling the latest save's change request does not lose it: %s, it ends %s, never proposed again",
      async (_c, status, action) => {
        await savePolicy('demo-project-001', 500, T0);
        const { base, gitops } = deps({ config: gitopsConfig() });
        await runBudgetSync(base);
        const [opened] = await outbox.budgetSyncStates(['demo-project-001']);
        const getState = gitops.getChangeRequestState.bind(gitops);
        gitops.getChangeRequestState = async () => {
          throw new Error('connect ECONNREFUSED');
        };
        await runBudgetSync({ ...base, now: () => at(12) });
        expect(
          (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
        ).toBe('FAILED');
        gitops.getChangeRequestState = getState;
        gitops[action](opened.changeRequest!);
        await runBudgetSync({ ...base, now: () => at(60) });
        expect(gitops.requests).toHaveLength(1);
        expect(
          (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
        ).toBe(status);
      },
    );

    it('a row recorded before the save of its change request was kept falls back to its status', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({ config: gitopsConfig() });
      await runBudgetSync(base);
      await knex('spend_budget_sync').update({ change_request_for: null });
      const [opened] = await outbox.budgetSyncStates(['demo-project-001']);
      expect(opened).toMatchObject({
        status: 'AWAITING_MERGE',
        changeRequestFor: null,
      });
      gitops.close(opened.changeRequest!);
      await runBudgetSync({ ...base, now: () => at(12) });
      expect(gitops.requests).toHaveLength(1);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('REFUSED');
    });

    it("a provider error while polling an older save's change request: the newer save is proposed once that one is closed", async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({ config: gitopsConfig() });
      await runBudgetSync(base);
      const [opened] = await outbox.budgetSyncStates(['demo-project-001']);
      await savePolicy('demo-project-001', 900, at(2));
      const getState = gitops.getChangeRequestState.bind(gitops);
      gitops.getChangeRequestState = async () => {
        throw new Error('connect ECONNREFUSED');
      };
      await runBudgetSync({ ...base, now: () => at(3) });
      gitops.getChangeRequestState = getState;
      gitops.close(opened.changeRequest!);
      await runBudgetSync({ ...base, now: () => at(60) });
      expect(gitops.requests).toHaveLength(2);
      expect(JSON.stringify(gitops.requests[1])).toContain('900');
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('AWAITING_MERGE');
    });

    it('a change request opened but not recorded (store error): the run reports it, the next attempt uses a new branch', async () => {
      await savePolicy('demo-project-001', 500, T0);
      await savePolicy('demo-project-002', 700, T0);
      const { base, gitops } = deps({ config: gitopsConfig() });
      let failOnce = true;
      const flakyOutbox = {
        ...outbox,
        finishBudgetSync: async (
          ...args: Parameters<OutboxStore['finishBudgetSync']>
        ) => {
          if (failOnce && args[0].projectId === 'demo-project-001') {
            failOnce = false;
            throw new Error('connection terminated');
          }
          return outbox.finishBudgetSync(...args);
        },
      };
      const first = await runBudgetSync({ ...base, outbox: flakyOutbox });
      expect(first).toMatchObject({
        status: 'failed',
        failed: 1,
        failedProjects: ['demo-project-001'],
      });
      // The other project of the run is still recorded.
      expect(
        (await outbox.budgetSyncStates(['demo-project-002']))[0].status,
      ).toBe('AWAITING_MERGE');
      const second = await runBudgetSync({
        ...base,
        outbox: flakyOutbox,
        now: () => at(30),
      });
      expect(second).toMatchObject({ failed: 0 });
      const branches = gitops.requests
        .filter(r => r.title.includes('demo-project-001'))
        .map(r => r.branch);
      expect(branches).toHaveLength(2);
      expect(new Set(branches).size).toBe(2);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('AWAITING_MERGE');
    });

    it('a change request that can never be recorded is retried with a growing delay, never every run; the log names it', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({ config: gitopsConfig() });
      const logger = mockServices.logger.mock();
      const brokenOutbox = {
        ...outbox,
        finishBudgetSync: async () => {
          throw new Error('connection terminated');
        },
      };
      // Every 10 minutes for 6 hours: 36 runs.
      for (let run = 0; run < 36; run++) {
        await runBudgetSync({
          ...base,
          outbox: brokenOutbox,
          logger,
          now: () => at(1 + run * 10),
        });
      }
      // 5, 10, 20, 40, 80, 160 minutes between attempts: at most 7 requests in 6 hours, not 36.
      expect(gitops.requests.length).toBeGreaterThan(1);
      expect(gitops.requests.length).toBeLessThanOrEqual(7);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /demo-project-001 failed: result not recorded: .*\(change request \S+ stays open, unrecorded\)/,
        ),
      );
    });

    it('a store error before the attempt writes nothing for that project and fails it; the others go on', async () => {
      await savePolicy('demo-project-001', 500, T0);
      await savePolicy('demo-project-002', 700, T0);
      const { base, gitops } = deps({ config: gitopsConfig() });
      const summary = await runBudgetSync({
        ...base,
        outbox: {
          ...outbox,
          claimBudgetSync: async (due, now) => {
            if (due.projectId === 'demo-project-001') {
              throw new Error('connection terminated');
            }
            return outbox.claimBudgetSync(due, now);
          },
        },
      });
      expect(summary).toMatchObject({
        failed: 1,
        failedProjects: ['demo-project-001'],
      });
      expect(gitops.requests.map(r => r.title)).toEqual([
        expect.stringContaining('demo-project-002'),
      ]);
    });

    it('plugin shadow mode: no change request, SHADOW', async () => {
      await savePolicy('demo-project-001', 500, T0);
      const { base, gitops } = deps({
        config: config({ mutationMode: 'gitops', mode: 'shadow' }),
      });
      await runBudgetSync(base);
      expect(gitops.requests).toEqual([]);
      expect(
        (await outbox.budgetSyncStates(['demo-project-001']))[0].status,
      ).toBe('SHADOW');
    });
  });
});
