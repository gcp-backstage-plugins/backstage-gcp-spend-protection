import { readSpendProtectionConfig } from './readConfig';
import { DEFAULT_GROWTH_CONFIG, DEFAULT_PACING_CONFIG } from './defaults';

// The example of spec §6.3, with placeholders.
const specExample = {
  mode: 'shadow',
  mutationMode: 'api',
  currency: 'EUR',
  billingAccountId: '<billing-account-id>',
  pubsub: {
    enabled: true,
    expectedAudience:
      'https://backstage.example.com/api/gcp-spend-protection/v1/pubsub/budget',
    expectedServiceAccount: '<service-account-email>',
  },
  billingExport: {
    enabled: true,
    bigqueryTable:
      'billing-project.billing_dataset.gcp_billing_export_v1_XXXXXX',
    location: 'EU',
    scanScheduleCron: '20 */2 * * *',
    maxBytesBilled: '1073741824',
  },
  environments: {
    'env-a': {
      defaultThreshold: 50,
      maxSelfServiceThreshold: 500,
      allowHardCap: true,
      defaultHardCapMarginPct: 20,
    },
    'env-b': {
      defaultThreshold: 1000,
      maxSelfServiceThreshold: 5000,
      allowHardCap: false,
    },
  },
  pacing: {
    enabled: true,
    mode: 'proportional',
    multiplier: 1.25,
    maxWeeklySharePct: 25,
    minCostFloor: 50,
  },
  growthDetection: {
    baselineDays: 28,
    minBaselineDays: 7,
    minCost24h: 50,
    criticalMinCost24h: 150,
    criticalGrowthFactor: 10,
    warningGrowthFactor: 3,
    minRobustZ: 3.5,
    criticalDoublingHours: 6,
  },
  enforcement: { defaultProvider: 'gcp-native-spend-cap' },
};

describe('readSpendProtectionConfig', () => {
  it('reports a missing section as not configured', () => {
    expect(readSpendProtectionConfig(undefined)).toEqual({ configured: false });
  });

  it('parses the spec example without issues', () => {
    const r = readSpendProtectionConfig(specExample);
    if (!r.configured) throw new Error('expected configured');
    expect(r.issues).toEqual([]);
    expect(r.config.mode).toBe('shadow');
    expect(r.config.environments['env-a']).toMatchObject({
      allowedCapModes: 'soft_or_hard',
      minSelfServiceThreshold: 0,
      maxHardCapMarginPct: 100,
    });
    expect(r.config.environments['env-b'].allowedCapModes).toBe('soft_only');
    expect(r.config.billingExport.maxBytesBilled).toBe(1073741824);
  });

  it('applies the defaults of spec §6.3 to an empty section: shadow mode, api, pacing and growth defaults', () => {
    const r = readSpendProtectionConfig({});
    if (!r.configured) throw new Error();
    expect(r.issues).toEqual([]);
    expect(r.config).toMatchObject({
      mode: 'shadow',
      mutationMode: 'api',
      pubsub: { enabled: false },
      billingExport: {
        enabled: false,
        scanScheduleCron: '20 */2 * * *',
        maxBytesBilled: 1073741824,
      },
      pacing: DEFAULT_PACING_CONFIG,
      growthDetection: { enabled: true, ...DEFAULT_GROWTH_CONFIG },
      alerts: { quietHoursToResolve: 48 },
      enforcement: { defaultProvider: 'gcp-native-spend-cap' },
      environments: {},
    });
  });

  it('reports an invalid key by path, never its value, and switches off only that section', () => {
    const r = readSpendProtectionConfig({
      ...specExample,
      pacing: { ...specExample.pacing, multiplier: 's3cr3t-value' },
    });
    if (!r.configured) throw new Error();
    expect(r.issues.map(i => i.path)).toEqual([
      'gcpSpendProtection.pacing.multiplier',
    ]);
    expect(JSON.stringify(r.issues)).not.toContain('s3cr3t-value');
    expect(r.config.pacing.enabled).toBe(false);
    expect(r.config.growthDetection.enabled).toBe(true);
  });

  it('drops an invalid environment and keeps the others', () => {
    const r = readSpendProtectionConfig({
      environments: {
        'env-a': { maxSelfServiceThreshold: -1 },
        'env-b': { maxSelfServiceThreshold: 10 },
      },
    });
    if (!r.configured) throw new Error();
    expect(Object.keys(r.config.environments)).toEqual(['env-b']);
    expect(r.issues[0].path).toBe(
      'gcpSpendProtection.environments.env-a.maxSelfServiceThreshold',
    );
  });

  it('refuses allowHardCap and allowedCapModes that contradict each other', () => {
    const r = readSpendProtectionConfig({
      environments: {
        'env-a': {
          maxSelfServiceThreshold: 100,
          allowHardCap: false,
          allowedCapModes: 'soft_or_hard',
        },
      },
    });
    if (!r.configured) throw new Error();
    expect(r.config.environments).toEqual({});
    expect(r.issues[0].path).toBe(
      'gcpSpendProtection.environments.env-a.allowedCapModes',
    );
  });

  it('refuses a minimum above the ceiling', () => {
    const r = readSpendProtectionConfig({
      environments: {
        'env-a': { minSelfServiceThreshold: 100, maxSelfServiceThreshold: 10 },
      },
    });
    if (!r.configured) throw new Error();
    expect(r.issues[0].path).toBe(
      'gcpSpendProtection.environments.env-a.minSelfServiceThreshold',
    );
  });

  it('switches pubsub off when enabled without audience or service account', () => {
    const r = readSpendProtectionConfig({ pubsub: { enabled: true } });
    if (!r.configured) throw new Error();
    expect(r.config.pubsub.enabled).toBe(false);
    expect(r.config.pubsub.verifyBudget).toBe(true);
    expect(r.issues.map(i => i.path)).toContain(
      'gcpSpendProtection.pubsub.expectedAudience',
    );
  });

  it('reads a gitops budget back before tying it (pubsub.verifyBudget) unless switched off', () => {
    const on = readSpendProtectionConfig({ pubsub: { enabled: false } });
    const off = readSpendProtectionConfig({
      pubsub: { enabled: false, verifyBudget: 'false' },
    });
    if (!on.configured || !off.configured) throw new Error();
    expect(on.config.pubsub.verifyBudget).toBe(true);
    expect(off.config.pubsub.verifyBudget).toBe(false);
    expect(off.issues).toEqual([]);
  });

  it('refuses a billing export table that is not project.dataset.table', () => {
    const r = readSpendProtectionConfig({
      billingExport: { enabled: true, bigqueryTable: 'x; DROP TABLE y' },
    });
    if (!r.configured) throw new Error();
    expect(r.config.billingExport.enabled).toBe(false);
    expect(r.issues[0].path).toBe(
      'gcpSpendProtection.billingExport.bigqueryTable',
    );
  });

  it('refuses an unknown mode, keeping shadow', () => {
    const r = readSpendProtectionConfig({ mode: 'yolo' });
    if (!r.configured) throw new Error();
    expect(r.config.mode).toBe('shadow');
    expect(r.issues[0].path).toBe('gcpSpendProtection.mode');
  });

  it('never accepts a billing-unlinking provider', () => {
    const r = readSpendProtectionConfig({
      enforcement: { defaultProvider: 'disable-billing' },
    });
    if (!r.configured) throw new Error();
    expect(r.config.enforcement.defaultProvider).toBe('dry-run');
    expect(r.issues[0].path).toBe(
      'gcpSpendProtection.enforcement.defaultProvider',
    );
  });

  it('refuses a non-object section', () => {
    const r = readSpendProtectionConfig('nope');
    if (!r.configured) throw new Error();
    expect(r.issues[0].path).toBe('gcpSpendProtection');
  });

  describe('booleans and numbers from environment variables (strings)', () => {
    it('accepts the exact strings "true"/"false" and numeric strings', () => {
      const r = readSpendProtectionConfig({
        pubsub: {
          enabled: 'true',
          expectedAudience: 'https://backstage.example.com/x',
          expectedServiceAccount: 'push@example.com',
        },
        billingExport: { enabled: 'false' },
        pacing: { enabled: 'false', multiplier: '1.5', minCostFloor: '0' },
        growthDetection: { baselineDays: '14' },
        alerts: { quietHoursToResolve: '24' },
        environments: {
          'env-a': {
            maxSelfServiceThreshold: '500',
            allowHardCap: 'true',
            defaultHardCapMarginPct: '10',
          },
        },
      });
      if (!r.configured) throw new Error();
      expect(r.issues).toEqual([]);
      expect(r.config.pubsub.enabled).toBe(true);
      expect(r.config.billingExport.enabled).toBe(false);
      expect(r.config.pacing).toMatchObject({
        enabled: false,
        multiplier: 1.5,
        minCostFloor: 0,
      });
      expect(r.config.growthDetection.baselineDays).toBe(14);
      expect(r.config.alerts.quietHoursToResolve).toBe(24);
      expect(r.config.environments['env-a']).toMatchObject({
        maxSelfServiceThreshold: 500,
        allowedCapModes: 'soft_or_hard',
        defaultHardCapMarginPct: 10,
      });
    });

    it.each([
      ['pubsub.enabled', { pubsub: { enabled: 'yes' } }],
      ['billingExport.enabled', { billingExport: { enabled: '1' } }],
      ['pacing.enabled', { pacing: { enabled: 1 } }],
      ['pacing.multiplier', { pacing: { multiplier: '1,5' } }],
      [
        'environments.env-a.allowHardCap',
        {
          environments: {
            'env-a': { maxSelfServiceThreshold: 5, allowHardCap: 'on' },
          },
        },
      ],
      [
        'environments.env-a.maxSelfServiceThreshold',
        { environments: { 'env-a': { maxSelfServiceThreshold: '' } } },
      ],
    ])(
      'reports %s with a malformed value as fatal, never as the default',
      (path, raw) => {
        const r = readSpendProtectionConfig(raw);
        if (!r.configured) throw new Error();
        expect(r.issues).toContainEqual(
          expect.objectContaining({
            path: `gcpSpendProtection.${path}`,
            fatal: true,
          }),
        );
      },
    );

    it('accepts "true"/"false" in any case and a decimal string, as gcp-core configBoolean/configNumber do', () => {
      const r = readSpendProtectionConfig({
        pubsub: { enabled: ' FALSE ' },
        pacing: { enabled: 'True', multiplier: ' 2.5 ' },
      });
      if (!r.configured) throw new Error();
      expect(r.issues).toEqual([]);
      expect(r.config.pubsub.enabled).toBe(false);
      expect(r.config.pacing).toMatchObject({ enabled: true, multiplier: 2.5 });
    });

    it('keeps a missing required number an ordinary issue: the environment is skipped, the backend starts', () => {
      const r = readSpendProtectionConfig({ environments: { 'env-a': {} } });
      if (!r.configured) throw new Error();
      expect(r.issues).toEqual([
        expect.objectContaining({
          path: 'gcpSpendProtection.environments.env-a.maxSelfServiceThreshold',
        }),
      ]);
      expect(r.issues[0].fatal).toBeFalsy();
    });

    it.each([
      ['mode', { mode: 'actve' }],
      ['mutationMode', { mutationMode: 'git' }],
      ['pacing.mode', { pacing: { mode: 'monthly' } }],
      [
        'environments.env-a.allowedCapModes',
        {
          environments: {
            'env-a': { maxSelfServiceThreshold: 5, allowedCapModes: 'hard' },
          },
        },
      ],
    ])(
      'refuses to start on an unknown %s value, never a silent default',
      (path, raw) => {
        const r = readSpendProtectionConfig(raw);
        if (!r.configured) throw new Error();
        expect(r.issues).toContainEqual(
          expect.objectContaining({
            path: `gcpSpendProtection.${path}`,
            fatal: true,
          }),
        );
      },
    );

    it('keeps an out-of-range value non-fatal: default and warning', () => {
      const r = readSpendProtectionConfig({ pacing: { multiplier: '-1' } });
      if (!r.configured) throw new Error();
      expect(r.issues).toEqual([
        expect.objectContaining({
          path: 'gcpSpendProtection.pacing.multiplier',
        }),
      ]);
      expect(r.issues[0].fatal).toBeFalsy();
    });

    it('keeps the safe defaults for the switches: shadow, no push endpoint, no scan, soft cap only', () => {
      const r = readSpendProtectionConfig({
        environments: { 'env-a': { maxSelfServiceThreshold: 5 } },
      });
      if (!r.configured) throw new Error();
      expect(r.config.mode).toBe('shadow');
      expect(r.config.pubsub.enabled).toBe(false);
      expect(r.config.billingExport.enabled).toBe(false);
      expect(r.config.environments['env-a'].allowedCapModes).toBe('soft_only');
    });
  });

  it('reads the LOT-002 sections: budget topic, budget sync, GitOps target, notifications', () => {
    const r = readSpendProtectionConfig({
      pubsub: {
        enabled: false,
        topic: 'projects/demo-project-001/topics/spend-budgets',
      },
      budgetSync: { scheduleCron: '*/5 * * * *' },
      gitops: {
        repository: 'platform/budgets',
        pathTemplate: 'budgets/{projectId}.json',
        baseBranch: 'main',
      },
      notifications: {
        finopsRecipients: ['FinOps@Example.com'],
        itsm: true,
      },
    });
    if (!r.configured) throw new Error();
    expect(r.issues).toEqual([]);
    expect(r.config.pubsub.topic).toBe(
      'projects/demo-project-001/topics/spend-budgets',
    );
    expect(r.config.budgetSync).toEqual({ scheduleCron: '*/5 * * * *' });
    expect(r.config.gitops).toEqual({
      repository: 'platform/budgets',
      pathTemplate: 'budgets/{projectId}.json',
      baseBranch: 'main',
    });
    expect(r.config.notifications).toEqual({
      finopsRecipients: ['finops@example.com'],
      itsm: true,
    });
  });

  it('defaults the LOT-002 sections: sync every 10 minutes, one budget file per project, no recipient', () => {
    const r = readSpendProtectionConfig({});
    if (!r.configured) throw new Error();
    expect(r.config.budgetSync).toEqual({ scheduleCron: '*/10 * * * *' });
    expect(r.config.gitops).toEqual({
      pathTemplate: 'gcp-spend-budgets/{projectId}.json',
    });
    expect(r.config.notifications).toEqual({
      finopsRecipients: [],
      itsm: false,
    });
    expect(r.config.pubsub.topic).toBeUndefined();
  });

  it('refuses a budget topic that is not projects/<p>/topics/<t>, and a path template without {projectId}', () => {
    const r = readSpendProtectionConfig({
      pubsub: { topic: 'spend-budgets' },
      gitops: { repository: 'a/b', pathTemplate: 'budgets.json' },
      notifications: { finopsRecipients: ['not-an-email'] },
    });
    if (!r.configured) throw new Error();
    expect(r.issues.map(i => i.path).sort()).toEqual([
      'gcpSpendProtection.gitops.pathTemplate',
      'gcpSpendProtection.notifications.finopsRecipients.0',
      'gcpSpendProtection.pubsub.topic',
    ]);
    expect(r.config.gitops.repository).toBeUndefined();
    expect(r.config.notifications.finopsRecipients).toEqual([]);
  });

  it("checks recipients with gcp-core's one e-mail format: a host without a top-level domain or a local part starting with a dot is refused", () => {
    const r = readSpendProtectionConfig({
      notifications: {
        finopsRecipients: [
          'finops@localhost',
          '.finops@example.com',
          "o'brien@example.com",
        ],
      },
    });
    if (!r.configured) throw new Error();
    expect(r.issues.map(i => i.path).sort()).toEqual([
      'gcpSpendProtection.notifications.finopsRecipients.0',
      'gcpSpendProtection.notifications.finopsRecipients.1',
    ]);
  });
});

describe('alerts.contacts (issue #95)', () => {
  const read = (contacts: unknown) => {
    const r = readSpendProtectionConfig({ alerts: { contacts } });
    if (!r.configured) throw new Error('not configured');
    return r;
  };

  it('reads the channel project and lowercases the accepted domains', () => {
    const r = read({
      channelProject: 'demo-project-001',
      allowedDomains: ['Example.COM'],
    });
    expect(r.issues).toEqual([]);
    expect(r.config.alerts.contacts).toEqual({
      channelProject: 'demo-project-001',
      allowedDomains: ['example.com'],
    });
  });

  it.each([
    ['a domain written as an address', { allowedDomains: ['@example.com'] }],
    ['a wildcard', { allowedDomains: ['*.example.com'] }],
    ['a project that is not an id', { channelProject: 'Not A Project' }],
  ])('keeps the contacts off and reports %s', (_, contacts) => {
    const r = read(contacts);
    expect(r.config.alerts.contacts).toBeUndefined();
    expect(r.issues.map(i => i.path)).toEqual([
      expect.stringContaining('gcpSpendProtection.alerts.contacts'),
    ]);
  });
});

describe('gcpSpendProtection.budgets (#117)', () => {
  const read = (budgets: unknown) => {
    const r = readSpendProtectionConfig({ budgets });
    if (!r.configured) throw new Error('not configured');
    return r;
  };
  const budget = 'billingAccounts/000000-000000-000000/budgets/b';

  it.each<[string, unknown, string]>([
    ['a mistyped key', { adpot: [] }, 'adpot'],
    [
      'a mistyped key in an entry',
      { adopt: [{ projectId: 'demo-project-001', budget, budjet: 'x' }] },
      'budjet',
    ],
    ['a bad entry', { adopt: [{ projectId: 'x', budget }] }, 'adopt.0'],
    ['a bad allowSecond', { allowSecond: 'sometimes' }, 'allowSecond'],
  ])('%s is a problem that names it, not a fatal error', (_, raw, word) => {
    const { config, issues } = read(raw);
    expect(issues.some(i => i.fatal)).toBe(false);
    expect(config.budgets.problems.join(' ')).toContain(word);
  });

  it('reads allowSecond per project or for all, off by default', () => {
    expect(read(undefined).config.budgets).toEqual({
      adopt: [],
      allowSecond: false,
      problems: [],
    });
    expect(read({ allowSecond: 'true' }).config.budgets.allowSecond).toBe(true);
    expect(
      read({ allowSecond: ['demo-project-001'] }).config.budgets.allowSecond,
    ).toEqual(['demo-project-001']);
  });

  it('tells a mistyped section name', () => {
    const r = readSpendProtectionConfig({ budget: { adopt: [] } });
    if (!r.configured) throw new Error('not configured');
    expect(r.issues.map(i => i.path)).toContain('gcpSpendProtection.budget');
  });
});

describe('a mistake in enforcement', () => {
  const webhook = {
    url: 'https://soar.example.com/hooks/cap',
    allowedHosts: ['soar.example.com'],
    signingSecret: 'x'.repeat(32),
  };
  const read = (enforcement: object) => {
    const r = readSpendProtectionConfig({
      enforcement: { defaultProvider: 'webhook', webhook, ...enforcement },
    });
    if (!r.configured) throw new Error('not configured');
    return r;
  };

  it('says nothing when there is none', () => {
    expect(read({}).config.enforcement.problems).toBeUndefined();
  });

  it.each([
    ['maxCapsPerRun', { maxCapsPerRun: 0 }],
    ['maxCapsPerRun', { maxCapsPerRun: 'five' }],
    ['maxExportAgeHours', { maxExportAgeHours: 0 }],
    ['scheduleCron', { scheduleCron: 5 }],
    ['defaultProvider', { defaultProvider: 'unlink' }],
    ['maxCapPerRun', { maxCapPerRun: 3 }],
    ['webhook.signingSecret', { webhook: { ...webhook, signingSecret: 'x' } }],
    [
      'webhook.timeoutSeconds',
      { webhook: { ...webhook, timeoutSeconds: 600 } },
    ],
  ])(
    'names %s, stops nothing at start and keeps the webhook readable',
    (key, over) => {
      const r = read(over);
      expect(r.issues.filter(i => i.fatal)).toEqual([]);
      expect(r.config.enforcement.problems).toEqual([
        `gcpSpendProtection.enforcement.${key}`,
      ]);
      expect(r.config.enforcement.webhook).toMatchObject({
        url: webhook.url,
        allowedHosts: webhook.allowedHosts,
        signingSecret: expect.any(String),
      });
      expect(JSON.stringify(r.issues)).not.toContain('xxxx');
    },
  );
});

describe('alerts.contacts.writeToGit', () => {
  const contacts = (writeToGit?: unknown) => {
    const r = readSpendProtectionConfig({
      mutationMode: 'gitops',
      alerts: {
        contacts: { allowedDomains: ['example.com'], writeToGit },
      },
    });
    if (!r.configured) throw new Error('not configured');
    return r;
  };
  it('is off unless set', () => {
    expect(contacts().config.alerts.contacts?.writeToGit).toBeUndefined();
    expect(contacts('true').config.alerts.contacts?.writeToGit).toBe(true);
  });
  it('is a strict switch', () => {
    expect(contacts('yes').issues).toMatchObject([
      { path: 'gcpSpendProtection.alerts.contacts.writeToGit', fatal: true },
    ]);
  });
});

describe('exceptions', () => {
  const read = (exceptions?: object) => {
    const r = readSpendProtectionConfig({ exceptions });
    if (!r.configured) throw new Error('expected configured');
    return r;
  };

  it('notifies three days before and takes a year by default', () => {
    expect(read().config.exceptions).toEqual({
      capReturnReminderDays: 3,
      maxDays: 366,
    });
    expect(read().issues).toEqual([]);
  });

  it('reads both, also as strings', () => {
    expect(
      read({ capReturnReminderDays: '0', maxDays: 30 }).config.exceptions,
    ).toEqual({ capReturnReminderDays: 0, maxDays: 30 });
  });

  it.each([{ capReturnReminderDays: -1 }, { maxDays: 0 }, { maxDays: 'soon' }])(
    'reports %j and keeps the defaults',
    value => {
      const r = read(value);
      expect(r.issues.map(i => i.path)).toEqual([
        `gcpSpendProtection.exceptions.${Object.keys(value)[0]}`,
      ]);
      expect(r.config.exceptions.maxDays).toBe(366);
    },
  );
});
