import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedProjectAccessResolver,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  DEFAULT_GROWTH_CONFIG,
  DEFAULT_PACING_CONFIG,
  gcpSpendAdminManagePermission,
  gcpSpendProjectConfigurePermission,
  gcpSpendProjectReadPermission,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import express from 'express';
import request from 'supertest';
import type { ProjectPolicy, StoredAlert } from '../store/SpendStore';
import { createProjectsRouter, ProjectsRouterDeps } from './projectsRouter';

const now = new Date('2026-11-16T12:00:00Z'); // half of November elapsed

const projects = [
  {
    projectId: 'demo-project-001',
    displayName: 'Project A',
    environment: 'env-a',
    labels: {},
    grants: [{ principal: 'team-a@example.com', level: 'configure' as const }],
  },
  {
    projectId: 'demo-project-002',
    displayName: 'Project B',
    labels: {},
    grants: [{ principal: 'team-a@example.com', level: 'read' as const }],
  },
  {
    projectId: 'demo-project-003',
    displayName: 'Project C',
    labels: {},
    grants: [{ principal: 'team-c@example.com', level: 'admin' as const }],
  },
  {
    projectId: 'demo-project-004',
    displayName: 'Project D',
    environment: 'env-a',
    labels: {},
    grants: [{ principal: 'team-d@example.com', level: 'configure' as const }],
  },
];

const policy = (
  projectId: string,
  monthlyThreshold: number,
): ProjectPolicy => ({
  projectId,
  environment: null,
  monthlyThreshold,
  currency: 'EUR',
  capMode: 'SOFT',
  hardCapMarginPct: null,
  enforcementProvider: null,
  pacingEnabled: true,
  pacingConfig: null,
  budgetResourceName: null,
  isCapped: false,
  cappedAt: null,
  updatedBy: 'owner@example.com',
  updatedAt: now,
});

function setup(
  opts: {
    allowed?: string[];
    email?: string;
    groups?: string[];
    resolverDown?: boolean;
    now?: Date;
    pendingOfAnother?: boolean;
    auditDown?: boolean;
  } = {},
) {
  const allowed = new Set(opts.allowed ?? [gcpSpendProjectReadPermission.name]);
  const resolver = createSimulatedProjectAccessResolver({
    projects,
    everyoneReads: false,
  });
  const daily: Record<string, Array<{ usageDate: string; netCost: number }>> = {
    'demo-project-001': [
      { usageDate: '2026-10-31', netCost: 999 },
      { usageDate: '2026-11-01', netCost: 300 },
      { usageDate: '2026-11-15', netCost: 450 },
    ],
  };
  const alerts: Array<Partial<StoredAlert>> = [
    {
      id: 1,
      projectId: 'demo-project-001',
      status: 'OPEN',
      severity: 'WARNING',
    },
    {
      id: 2,
      projectId: 'demo-project-001',
      status: 'ACKNOWLEDGED',
      severity: 'CRITICAL',
    },
  ];
  const audit = createInMemoryAuditLog({ now: () => now });
  const saved: ProjectPolicy[] = [];
  const requests: any[] = [];
  const queued: string[] = [];
  const contacts = new Map<string, string[]>();
  const contactsOf = (projectId: string) => ({
    projectId,
    emails: contacts.get(projectId)!,
    linkedChannels: [],
    channelStates: {},
    foreignChannels: 0,
    foreignChannelIds: [],
    channelRefs: [],
    disableDefaults: false,
    defaultsOffChannels: null,
  });
  const deps: ProjectsRouterDeps = {
    // A fake transaction: writes are staged and only kept when the whole unit succeeds (audit included).
    async writes(fn) {
      const staged = {
        saved: [] as ProjectPolicy[],
        requests: [] as any[],
        queued: [] as string[],
        contacts: [] as Array<[string, string[]]>,
        audit: [] as any[],
      };
      const result = await fn({
        store: {
          async upsertPolicy(p: ProjectPolicy) {
            staged.saved.push(p);
          },
          async amountState() {},
          async getPolicy() {
            return undefined;
          },
          async createThresholdRequest(r: any) {
            if (opts.pendingOfAnother)
              return { id: 6, updated: false, conflict: true };
            staged.requests.push(r);
            return { id: 7, updated: false, conflict: false };
          },
        },
        // Only asked where a cap waits for a merge.
        decisions: undefined as never,
        capGate: {} as never,
        outbox: {
          async queueBudgetSync(projectId: string) {
            staged.queued.push(projectId);
          },
          async recordRequestNotification() {
            throw new Error('not used by the router');
          },
        },
        contacts: {
          async setEmails(projectId: string, emails: string[]) {
            staged.contacts.push([projectId, emails]);
          },
        },
        audit: {
          async append(entry: any) {
            if (opts.auditDown) throw new Error('audit table unavailable');
            staged.audit.push(entry);
          },
        },
      });
      saved.push(...staged.saved);
      requests.push(...staged.requests);
      queued.push(...staged.queued);
      for (const [id, emails] of staged.contacts) contacts.set(id, emails);
      for (const e of staged.audit) await audit.append(e);
      return result;
    },
    contacts: {
      allowedDomains: ['example.com'],
      channelProject: 'demo-project-006',
      listChannels: async () => [],
      store: {
        async get(projectId: string) {
          return contacts.has(projectId) ? contactsOf(projectId) : undefined;
        },
        async list(ids?: string[]) {
          return [...contacts.keys()]
            .filter(id => !ids || ids.includes(id))
            .map(contactsOf);
        },
      },
    },
    environments: {
      'env-a': {
        defaultThreshold: 500,
        minSelfServiceThreshold: 100,
        maxSelfServiceThreshold: 5000,
        allowedCapModes: 'soft_or_hard',
        defaultHardCapMarginPct: 10,
        maxHardCapMarginPct: 25,
      },
    },
    logger: mockServices.logger.mock(),
    now: () => opts.now ?? now,
    currency: 'EUR',
    pacing: DEFAULT_PACING_CONFIG,
    access: {
      async identify() {
        return {
          email: opts.email ?? 'dev@example.com',
          groups: opts.groups ?? ['team-a@example.com'],
        };
      },
      async isAllowed(_req, permission) {
        return allowed.has(permission.name);
      },
    },
    projects: {
      listUserProjects: async (...args) => {
        if (opts.resolverDown) throw new Error('upstream down');
        return resolver.listUserProjects(...args);
      },
      checkProjectAccess: async (...args) => {
        if (opts.resolverDown) throw new Error('upstream down');
        return resolver.checkProjectAccess(...args);
      },
    },
    store: {
      async listPolicies(ids?: string[]) {
        return [
          policy('demo-project-001', 1000),
          policy('demo-project-003', 50),
        ].filter(p => !ids || ids.includes(p.projectId));
      },
      async dailyCosts(projectId: string, from: string, to: string) {
        return (daily[projectId] ?? []).filter(
          d => d.usageDate >= from && d.usageDate <= to,
        );
      },
      async listAlerts(filter = {}) {
        return alerts.filter(
          a =>
            (!filter.projectIds || filter.projectIds.includes(a.projectId!)) &&
            (!filter.status || filter.status.includes(a.status!)),
        ) as StoredAlert[];
      },
      async getPolicy(projectId: string) {
        return projectId === 'demo-project-001'
          ? {
              ...policy('demo-project-001', 1000),
              budgetResourceName:
                'billingAccounts/<billing-account-id>/budgets/b-1',
            }
          : undefined;
      },
      async knownProjectIds() {
        return ['demo-project-001', 'demo-project-003', 'demo-project-orphan'];
      },
      async topServices(ids: string[]): Promise<
        Record<
          string,
          Array<{
            serviceId: string;
            description: string | null;
            netCost: number;
          }>
        >
      > {
        return ids.includes('demo-project-001')
          ? {
              'demo-project-001': [
                { serviceId: 'S1', description: 'Service one', netCost: 500 },
              ],
            }
          : {};
      },
      async listThresholdRequests(filter: any = {}) {
        const all = [
          {
            id: 9,
            projectId: 'demo-project-001',
            requesterEmail: 'dev@example.com',
            requestedThreshold: 9000,
            requestedCapMode: 'SOFT' as const,
            requestedMarginPct: null,
            justification: 'launch month',
            status: 'PENDING' as const,
            decidedBy: null,
            decisionReason: null,
            createdAt: now,
            decidedAt: null,
          },
          {
            id: 4,
            projectId: 'demo-project-003',
            requesterEmail: 'other@example.com',
            requestedThreshold: 70,
            requestedCapMode: 'SOFT' as const,
            requestedMarginPct: null,
            justification: 'x',
            status: 'REJECTED' as const,
            decidedBy: 'finops@example.com',
            decisionReason: 'no',
            createdAt: now,
            decidedAt: now,
          },
        ];
        return all.filter(
          r =>
            (!filter.projectIds || filter.projectIds.includes(r.projectId)) &&
            (!filter.status || filter.status.includes(r.status)) &&
            (!filter.requesterEmail ||
              filter.requesterEmail === r.requesterEmail),
        );
      },
    },
    outbox: {
      async budgetSyncStates(ids: string[]) {
        return ids.includes('demo-project-001')
          ? [
              {
                projectId: 'demo-project-001',
                status: 'AWAITING_MERGE' as const,
                requestedAt: now,
                attempts: 0,
                lastError: null,
                changeRequest: {
                  repository: 'platform/budgets',
                  id: '3',
                  url: 'https://git.example.com/platform/budgets/-/merge_requests/3',
                  branch: 'b',
                },
                changeRequestFor: now,
                syncedAt: null,
                updatedAt: now,
              },
            ]
          : [];
      },
    },
    settings: {
      shadowMode: true,
      mutationMode: 'gitops',
      enforcementProvider: 'dry-run',
    },
    budgetProblems: [],
    unmatchedBudgetEntries: async () => [],
    budgetsToAdopt: async () => [],
  };
  void DEFAULT_GROWTH_CONFIG;
  const app = express();
  app.use(createProjectsRouter(deps));
  return { app, deps, audit, saved, requests, queued, contacts };
}

const CONFIGURE = [
  gcpSpendProjectReadPermission.name,
  gcpSpendProjectConfigurePermission.name,
];

describe('GET /v1/projects', () => {
  it.each([
    ['2026-12-01T07:59:00Z', '2026-11', '2026-11-29'],
    ['2026-12-01T08:00:00Z', '2026-12', '2026-11-30'],
  ])(
    "at %s shows Google's month and its complete days",
    async (at, month, lastDay) => {
      const { app } = setup({ now: new Date(at) });
      const res = await request(app).get('/v1/projects');
      expect(res.body.periodKey).toBe(month);
      expect(res.body.projects[0].dailySpend[29].date).toBe(lastDay);
    },
  );

  it('lists exactly the projects gcp-core grants to the caller, enriched', async () => {
    const { app } = setup();
    const res = await request(app).get('/v1/projects');
    expect(res.status).toBe(200);
    expect(res.body.periodKey).toBe('2026-11');
    expect(res.body.projects.map((p: any) => p.projectId)).toEqual([
      'demo-project-001',
      'demo-project-002',
    ]);
    const a = res.body.projects[0];
    expect(a).toMatchObject({
      displayName: 'Project A',
      environment: 'env-a',
      accessLevel: 'configure',
      monthToDateNetCost: 750,
      openAlerts: 2,
      policy: { monthlyThreshold: 1000, capMode: 'SOFT', currency: 'EUR' },
    });
    expect(a.dailySpend).toHaveLength(30);
    expect(a.dailySpend[0]).toEqual({ date: '2026-10-17', netCost: 0 });
    expect(a.dailySpend.find((d: any) => d.date === '2026-11-01')).toEqual({
      date: '2026-11-01',
      netCost: 300,
    });
    expect(a.dailySpend[29].date).toBe('2026-11-15');
    expect(a.topServices).toEqual([
      { serviceId: 'S1', description: 'Service one', netCost: 500 },
    ]);
    expect(a.alertLevel).toBe('CRITICAL');
    expect(a.thresholdIsDefault).toBe(false);
    expect(a.budgetSync).toEqual({
      status: 'AWAITING_MERGE',
      lastError: null,
      changeRequestUrl:
        'https://git.example.com/platform/budgets/-/merge_requests/3',
    });
    expect(a.pendingRequest).toMatchObject({ id: 9, requestedThreshold: 9000 });
    // 75 % of the threshold spent at 50 % of the month: ahead of the straight line.
    expect(a.pacing.indicator).not.toBe('ON_TRACK');
    const b = res.body.projects[1];
    expect(b).toMatchObject({
      accessLevel: 'read',
      monthToDateNetCost: 0,
      openAlerts: 0,
      policy: null,
      pacing: null,
      alertLevel: null,
      topServices: [],
      budgetSync: null,
      pendingRequest: null,
      effectiveThreshold: null,
    });
  });

  it('shows the environment default for a project without a policy, marked as default', async () => {
    const { app } = setup({ groups: ['team-d@example.com'] });
    const res = await request(app).get('/v1/projects');
    expect(res.body.projects[0]).toMatchObject({
      projectId: 'demo-project-004',
      policy: null,
      effectiveThreshold: 500,
      thresholdIsDefault: true,
    });
  });

  it('lists every known project to an admin', async () => {
    const { app } = setup({
      allowed: [
        gcpSpendProjectReadPermission.name,
        gcpSpendAdminManagePermission.name,
      ],
    });
    const res = await request(app).get('/v1/projects');
    expect(res.status).toBe(200);
    expect(res.body.projects.map((p: any) => p.projectId)).toEqual([
      'demo-project-001',
      'demo-project-002',
      'demo-project-003',
      'demo-project-orphan',
    ]);
    expect(
      res.body.projects.find((p: any) => p.projectId === 'demo-project-orphan'),
    ).toMatchObject({
      accessLevel: 'admin',
      displayName: 'demo-project-orphan',
    });
  });

  it('refuses a caller without gcp.spend.project.read with 403', async () => {
    const { app } = setup({ allowed: [] });
    const res = await request(app).get('/v1/projects');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('answers 503 when the gcp-core resolver fails, never an empty list', async () => {
    const { app } = setup({ resolverDown: true });
    const res = await request(app).get('/v1/projects');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(res.body.projects).toBeUndefined();
  });
});

describe('GET /v1/projects/:projectId', () => {
  it('returns a project in scope', async () => {
    const { app } = setup();
    const res = await request(app).get('/v1/projects/demo-project-001');
    expect(res.status).toBe(200);
    expect(res.body.project).toMatchObject({
      projectId: 'demo-project-001',
      openAlerts: 2,
    });
  });

  it('answers 404 for a project outside the scope (no existence leak)', async () => {
    const { app } = setup();
    const outside = await request(app).get('/v1/projects/demo-project-003');
    const missing = await request(app).get('/v1/projects/demo-project-404');
    expect(outside.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(outside.body).toEqual(missing.body);
  });

  it('answers 403 without the read permission and 503 when the resolver fails', async () => {
    expect(
      (
        await request(setup({ allowed: [] }).app).get(
          '/v1/projects/demo-project-001',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await request(setup({ resolverDown: true }).app).get(
          '/v1/projects/demo-project-001',
        )
      ).status,
    ).toBe(503);
  });
});

describe('PUT /v1/projects/:projectId/policy', () => {
  const put = (app: express.Express, projectId: string, body: object) =>
    request(app).put(`/v1/projects/${projectId}/policy`).send(body);

  it('applies a change within policy, keeps the budget link, queues the budget sync and audits it', async () => {
    const { app, saved, audit, requests, queued } = setup({
      allowed: CONFIGURE,
    });
    const res = await put(app, 'demo-project-001', {
      monthlyThreshold: 800,
      capMode: 'SOFT',
      pacingEnabled: false,
    });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('applied');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      projectId: 'demo-project-001',
      environment: 'env-a',
      monthlyThreshold: 800,
      capMode: 'SOFT',
      hardCapMarginPct: null,
      pacingEnabled: false,
      budgetResourceName: 'billingAccounts/<billing-account-id>/budgets/b-1',
      updatedBy: 'dev@example.com',
      updatedAt: now,
    });
    expect(requests).toHaveLength(0);
    expect(queued).toEqual(['demo-project-001']);
    expect(res.body.budgetSync).toBe('PENDING');
    expect(audit.entries).toEqual([
      expect.objectContaining({
        actor: 'dev@example.com',
        action: 'policy.update',
        target: 'demo-project-001',
        dryRun: false,
      }),
    ]);
  });

  it('turns a threshold above the ceiling into an exception request, policy unchanged (202)', async () => {
    const { app, saved, requests, audit } = setup({ allowed: CONFIGURE });
    const res = await put(app, 'demo-project-001', {
      monthlyThreshold: 9000,
      capMode: 'SOFT',
      justification: 'launch month',
    });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      outcome: 'exception_requested',
      requestId: 7,
      ceiling: 5000,
    });
    expect(saved).toHaveLength(0);
    expect(requests[0]).toMatchObject({
      projectId: 'demo-project-001',
      requesterEmail: 'dev@example.com',
      requestedThreshold: 9000,
      requestedCapMode: 'SOFT',
      justification: 'launch month',
    });
    expect(audit.entries[0].action).toBe('threshold_request.create');
  });

  it.each([
    [{ monthlyThreshold: 9000, capMode: 'SOFT' }, 'justification_required'],
    [{ monthlyThreshold: 800, capMode: 'HARD' }, 'confirmation_required'],
    [{ monthlyThreshold: 50, capMode: 'SOFT' }, 'below_minimum'],
    [
      {
        monthlyThreshold: 800,
        capMode: 'HARD',
        hardCapConfirmed: true,
        hardCapMarginPct: 40,
      },
      'invalid_margin',
    ],
  ])('refuses %j with 422 and the guardrail code %s', async (body, reason) => {
    const { app, saved } = setup({ allowed: CONFIGURE });
    const res = await put(app, 'demo-project-001', body);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({
      code: 'POLICY_REJECTED',
      details: { reason },
    });
    expect(saved).toHaveLength(0);
  });

  it("answers 409 when another user's exception request is pending, and audits nothing", async () => {
    const { app, audit } = setup({
      allowed: CONFIGURE,
      pendingOfAnother: true,
    });
    const res = await put(app, 'demo-project-001', {
      monthlyThreshold: 9000,
      capMode: 'SOFT',
      justification: 'launch month',
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'REQUEST_PENDING',
      details: { requestId: 6 },
    });
    expect(audit.entries).toHaveLength(0);
  });

  it('sets the configured currency on a first policy', async () => {
    const { app, saved } = setup({
      allowed: CONFIGURE,
      groups: ['team-d@example.com'],
    });
    const res = await put(app, 'demo-project-004', {
      monthlyThreshold: 800,
      capMode: 'SOFT',
    });
    expect(res.status).toBe(200);
    expect(saved[0]).toMatchObject({
      projectId: 'demo-project-004',
      currency: 'EUR',
    });
  });

  it.each([
    [{ monthlyThreshold: 800, capMode: 'SOFT' }],
    [{ monthlyThreshold: 9000, capMode: 'SOFT', justification: 'launch' }],
  ])(
    'keeps nothing when the audit cannot be written (one transaction): %j',
    async body => {
      const { app, saved, requests, queued } = setup({
        allowed: CONFIGURE,
        auditDown: true,
      });
      const res = await put(app, 'demo-project-001', body);
      expect(res.status).toBe(500);
      expect(saved).toEqual([]);
      expect(requests).toEqual([]);
      expect(queued).toEqual([]);
    },
  );

  it('answers 400 on an invalid body', async () => {
    const { app } = setup({ allowed: CONFIGURE });
    const res = await put(app, 'demo-project-001', {
      monthlyThreshold: 'a lot',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('answers 403 without the configure permission or with read-only access, 404 out of scope', async () => {
    const body = { monthlyThreshold: 800, capMode: 'SOFT' };
    expect((await put(setup().app, 'demo-project-001', body)).status).toBe(403);
    const { app, saved } = setup({ allowed: CONFIGURE });
    expect((await put(app, 'demo-project-002', body)).status).toBe(403);
    expect((await put(app, 'demo-project-003', body)).status).toBe(404);
    expect(saved).toHaveLength(0);
  });
});

describe('GET /v1/settings', () => {
  it('gives the UI what it needs to guide a change: shadow mode, currency, environment ceilings', async () => {
    const { app } = setup();
    const res = await request(app).get('/v1/settings');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      shadowMode: true,
      mutationMode: 'gitops',
      currency: 'EUR',
      enforcementProvider: 'dry-run',
      canManage: false,
      alertContacts: {
        enabled: true,
        allowedDomains: ['example.com'],
        max: 5,
      },
      environments: {
        'env-a': {
          defaultThreshold: 500,
          minSelfServiceThreshold: 100,
          maxSelfServiceThreshold: 5000,
          allowedCapModes: 'soft_or_hard',
          defaultHardCapMarginPct: 10,
          maxHardCapMarginPct: 25,
        },
      },
    });
  });

  it('refuses a caller without the read permission', async () => {
    const { app } = setup({ allowed: [] });
    expect((await request(app).get('/v1/settings')).status).toBe(403);
  });

  it('tells the UI whether the caller holds gcp.spend.admin.manage (FinOps), the permission the backend decides on', async () => {
    const { app } = setup({
      allowed: [
        gcpSpendProjectReadPermission.name,
        gcpSpendAdminManagePermission.name,
      ],
    });
    expect((await request(app).get('/v1/settings')).body.canManage).toBe(true);
  });
});

describe('GET /v1/requests', () => {
  it("lists only the caller's own exception requests, newest first", async () => {
    const { app } = setup();
    const res = await request(app).get('/v1/requests');
    expect(res.status).toBe(200);
    expect(res.body.requests).toEqual([
      expect.objectContaining({
        id: 9,
        projectId: 'demo-project-001',
        status: 'PENDING',
        requestedThreshold: 9000,
      }),
    ]);
  });

  it('refuses a caller without the read permission', async () => {
    const { app } = setup({ allowed: [] });
    expect((await request(app).get('/v1/requests')).status).toBe(403);
  });
});

describe('alert contacts', () => {
  const body = {
    monthlyThreshold: 9000,
    capMode: 'SOFT',
    justification: 'launch month',
    alertContacts: ['ana@example.com'],
  };

  it('keeps the contacts typed with a change that becomes an exception request, and queues the sync', async () => {
    const { app, contacts, queued, audit } = setup({ allowed: CONFIGURE });
    const res = await request(app)
      .put('/v1/projects/demo-project-001/policy')
      .send(body);
    expect(res.status).toBe(202);
    expect(contacts.get('demo-project-001')).toEqual(['ana@example.com']);
    expect(queued).toEqual(['demo-project-001']);
    const [entry] = (await audit.list()).items;
    expect(entry.details).toMatchObject({
      alertContacts: { before: 0, after: 1 },
    });
    expect(JSON.stringify(entry)).not.toContain('ana@');
  });

  it('writes no contact when the request of someone else is pending (409)', async () => {
    const { app, contacts } = setup({
      allowed: CONFIGURE,
      pendingOfAnother: true,
    });
    const res = await request(app)
      .put('/v1/projects/demo-project-001/policy')
      .send(body);
    expect(res.status).toBe(409);
    expect(contacts.size).toBe(0);
  });

  const READ = [gcpSpendProjectReadPermission.name];
  const ADMIN = [...READ, gcpSpendAdminManagePermission.name];
  it.each([
    ['the read permission only', READ, []],
    ['the configure permission', CONFIGURE, ['demo-project-001']],
    ['the admin permission without configure', ADMIN, []],
    [
      'the admin and configure permissions',
      [...CONFIGURE, gcpSpendAdminManagePermission.name],
      ['demo-project-001', 'demo-project-002'],
    ],
  ])(
    'shows the addresses, with %s, only where the policy may be saved',
    async (_, allowed, shown) => {
      const { app, contacts } = setup({ allowed });
      contacts.set('demo-project-001', ['ana@example.com']);
      contacts.set('demo-project-002', ['bob@example.com']);
      const list = await request(app).get('/v1/projects');
      expect(
        list.body.projects
          .filter((p: any) => p.alertContacts?.length)
          .map((p: any) => p.projectId),
      ).toEqual(shown);
      for (const id of ['demo-project-001', 'demo-project-002']) {
        const detail = await request(app).get(`/v1/projects/${id}`);
        expect(!!detail.body.project?.alertContacts).toBe(shown.includes(id));
      }
    },
  );
});
