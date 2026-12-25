/**
 * A GitOps branch that gcp-core could not delete (#119): what the person reads must say where to look. Through the
 * real GitLab provider of gcp-core (a forge faked at the HTTP level), the job, PostgreSQL 16 and the projects route.
 */
import { mockServices } from '@backstage/backend-test-utils';
import {
  createGitlabGitOpsProvider,
  createInMemoryAuditLog,
  createSimulatedProjectAccessResolver,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  DEFAULT_PACING_CONFIG,
  gcpSpendProjectReadPermission,
  readSpendProtectionConfig,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import express from 'express';
import { Knex } from 'knex';
import request from 'supertest';
import { createProjectsRouter } from '../api/projectsRouter';
import { createChannelStore } from '../store/ChannelStore';
import { createContactsStore } from '../store/ContactsStore';
import { applyMigrations } from '../store/migrations';
import { createOutboxStore } from '../store/OutboxStore';
import { createSpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { createTransactionalWrites } from '../store/transactionalWrites';
import { createSimulatedBudgetsClient } from './budgetsClient';
import { runBudgetSync } from './budgetSyncJob';
import { createSimulatedNotificationChannelsClient } from './notificationChannelsClient';

const NOW = new Date('2026-11-10T10:00:00Z');
// The longest project id Google accepts (30 characters).
const LONG = 'a-very-long-project-id-1234567';

/** The commit creates the branch, the merge request fails, and the branch can no longer be read: it is left. */
const failingForge = (repository: string) => {
  const FORGE = `/api/v4/projects/${encodeURIComponent(repository)}`;
  let committed = false;
  return createGitlabGitOpsProvider({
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
      } else if (pathname === `${FORGE}/repository/commits`) {
        committed = true;
        [status, json] = [201, { id: 'abc' }];
      } else if (pathname === `${FORGE}/merge_requests`) {
        status = 500;
      } else if (pathname.startsWith(`${FORGE}/repository/branches/`)) {
        status = committed ? 500 : 404;
      }
      const text = json === undefined ? '' : JSON.stringify(json);
      return { status, ok: status < 300, text: async () => text };
    },
  });
};

describeWithPostgres('a GitOps branch left behind (#119)', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
  });
  afterAll(async () => drop?.());

  // A run of 32 characters or more without a space or a dot is replaced by the error filter.
  const DEEP = 'platform-engineering/finops/budgets';

  it.each([
    ['project-123456', 'platform/budgets', 'platform/budgets'],
    [LONG, DEEP, 'platform-engineering / finops / budgets'],
  ])(
    'says why, and where to look for %s: on the page, in the log and in the audit row',
    async (projectId, repository, shownRepository) => {
      const store = createSpendStore(knex);
      const outbox = createOutboxStore(knex);
      const contacts = createContactsStore(knex);
      const audit = createInMemoryAuditLog();
      const logger = mockServices.logger.mock();
      const config = readSpendProtectionConfig({
        mode: 'active',
        mutationMode: 'gitops',
        currency: 'EUR',
        gitops: { repository },
      });
      if (!config.configured) throw new Error('not configured');
      await store.upsertPolicy({
        projectId,
        environment: 'env-a',
        monthlyThreshold: 500,
        currency: 'EUR',
        capMode: 'SOFT',
        hardCapMarginPct: null,
        enforcementProvider: null,
        pacingEnabled: true,
        pacingConfig: null,
        budgetResourceName: null,
        updatedBy: 'owner@example.com',
        updatedAt: NOW,
      });
      await outbox.queueBudgetSync(projectId, NOW);

      await runBudgetSync({
        store,
        outbox,
        budgets: createSimulatedBudgetsClient(),
        contacts,
        channels: createSimulatedNotificationChannelsClient(),
        channelRecords: createChannelStore(knex),
        installationUrl: 'https://portal.example.com',
        gitops: failingForge(repository),
        audit,
        config: config.config,
        coreShadowMode: false,
        simulatedClients: false,
        lookupProject: async () => ({ projectNumber: undefined }),
        logger,
        now: () => new Date(NOW.getTime() + 60_000),
      });

      const app = express().use(
        createProjectsRouter({
          logger,
          now: () => NOW,
          currency: 'EUR',
          pacing: DEFAULT_PACING_CONFIG,
          access: {
            identify: async () => ({ email: 'dev@example.com', groups: [] }),
            isAllowed: async (_req, permission) =>
              permission.name === gcpSpendProjectReadPermission.name,
          },
          projects: createSimulatedProjectAccessResolver({
            everyoneReads: false,
            projects: [
              {
                projectId,
                displayName: 'Project',
                labels: {},
                grants: [{ principal: 'dev@example.com', level: 'read' }],
              },
            ],
          }),
          store,
          outbox,
          settings: {
            shadowMode: false,
            mutationMode: 'gitops',
            enforcementProvider: 'dry-run',
          },
          environments: {},
          budgetProblems: [],
          unmatchedBudgetEntries: async () => [],
          budgetsToAdopt: async () => [],
          writes: createTransactionalWrites(knex),
        }),
      );
      const res = await request(app).get(`/v1/projects/${projectId}`);
      expect(res.status).toBe(200);

      const where = `under the prefix gcp-spend/ for project ${projectId}`;
      const whereAll = `may have left a branch in ${shownRepository}: look for it, and maybe its change request, ${where}`;
      const why = 'Cause: gitlab merge_requests.create: unavailable';
      const shown = JSON.stringify(res.body);
      expect(shown).toContain(whereAll);
      expect(shown).toContain(why);
      expect(shown).toContain('UPSTREAM_UNAVAILABLE');
      expect(shown).not.toContain('<redacted>');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(whereAll),
      );
      const [row] = audit.entries.filter(e => e.action === 'budget.sync');
      expect(JSON.stringify(row)).toContain(whereAll);
      expect(JSON.stringify(row)).toContain(why);
      expect(JSON.stringify(row)).not.toContain('<redacted>');
    },
  );
});
