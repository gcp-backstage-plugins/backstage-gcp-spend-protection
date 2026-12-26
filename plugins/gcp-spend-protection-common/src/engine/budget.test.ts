import {
  BUDGET_THRESHOLD_RULES,
  budgetDisplayName,
  budgetFileSchema,
  budgetFieldsToWrite,
  budgetReadingProblems,
  budgetPath,
  budgetIsOwnedBy,
  budgetOwnership,
  billingAccountIdOf,
  generateContractSchemas,
  buildBudget,
  projectIdFromBudgetDisplayName,
  buildBudgetFile,
  toMoney,
} from './budget';

// A synthetic 12-digit project number, built so no literal project number appears in the repository.
const PROJECT_NUMBER = String(10 ** 11 + 1);

describe('toMoney (google.type.Money: units int64 string, nanos with the sign of units)', () => {
  it.each([
    [500, { currencyCode: 'EUR', units: '500', nanos: 0 }],
    [12.34, { currencyCode: 'EUR', units: '12', nanos: 340000000 }],
    [0.1, { currencyCode: 'EUR', units: '0', nanos: 100000000 }],
    [1234567.89, { currencyCode: 'EUR', units: '1234567', nanos: 890000000 }],
  ])('%s', (amount, money) => {
    expect(toMoney(amount, 'EUR')).toEqual(money);
  });

  it('refuses a negative or non-finite amount (a budget amount is never negative)', () => {
    expect(() => toMoney(-1, 'EUR')).toThrow('amount');
    expect(() => toMoney(Number.NaN, 'EUR')).toThrow('amount');
  });
});

describe('budgetDisplayName', () => {
  it('names the project and stays within the 60 characters of the API', () => {
    expect(budgetDisplayName('demo-project-001')).toBe(
      'gcp-spend-protection demo-project-001',
    );
    expect(budgetDisplayName('p'.repeat(80)).length).toBe(60);
  });
});

describe('buildBudget', () => {
  it('scopes one project, monthly, with 50/90/100/150 % actual and 100 % forecast, and the Pub/Sub topic', () => {
    expect(
      buildBudget({
        projectId: 'demo-project-001',
        projectNumber: PROJECT_NUMBER,
        amount: 500,
        currency: 'EUR',
        topic: 'projects/demo-project-001/topics/spend-budgets',
      }),
    ).toEqual({
      displayName: 'gcp-spend-protection demo-project-001',
      budgetFilter: {
        projects: [`projects/${PROJECT_NUMBER}`],
        creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
        calendarPeriod: 'MONTH',
      },
      amount: {
        specifiedAmount: { currencyCode: 'EUR', units: '500', nanos: 0 },
      },
      thresholdRules: [
        { thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 0.9, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 1.0, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 1.5, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 1.0, spendBasis: 'FORECASTED_SPEND' },
      ],
      notificationsRule: {
        pubsubTopic: 'projects/demo-project-001/topics/spend-budgets',
        schemaVersion: '1.0',
      },
    });
  });

  it('falls back to the project id when gcp-core does not know the number, and omits an absent topic', () => {
    const b = buildBudget({
      projectId: 'demo-project-001',
      amount: 10,
      currency: 'USD',
    });
    expect(b.budgetFilter.projects).toEqual(['projects/demo-project-001']);
    expect(b.notificationsRule).toBeUndefined();
  });

  it('exposes the threshold rules once, for the budget and the budget file', () => {
    expect(BUDGET_THRESHOLD_RULES).toHaveLength(5);
  });
});

describe('budgetFieldsToWrite (#117)', () => {
  const desired = buildBudget({
    projectId: 'demo-project-001',
    amount: 500,
    currency: 'EUR',
  });
  const changed = {
    ...desired,
    displayName: 'x',
    thresholdRules: [],
    amount: { specifiedAmount: toMoney(1, 'EUR') },
    budgetFilter: {
      projects: ['projects/demo-project-001'],
      services: ['services/1'],
    },
  };

  it('writes only the amount of a budget the plugin did not create', () => {
    expect(budgetFieldsToWrite(desired, changed, { created: false })).toEqual([
      'amount',
    ]);
  });

  it('restores name and thresholds on its own, never the filter', () => {
    expect(budgetFieldsToWrite(desired, changed, { created: true })).toEqual([
      'displayName',
      'amount',
      'thresholdRules',
    ]);
    expect(budgetFieldsToWrite(desired, desired, { created: true })).toEqual(
      [],
    );
  });
});

describe('budgetReadingProblems (#117)', () => {
  const budget = (filter: Record<string, unknown>) => ({
    ...buildBudget({
      projectId: 'demo-project-001',
      amount: 500,
      currency: 'EUR',
    }),
    budgetFilter: { projects: ['projects/demo-project-001'], ...filter },
  });

  it('accepts the defaults of the API, empty lists included', () => {
    expect(budgetReadingProblems(budget({ services: [] }), 'EUR')).toEqual([]);
  });

  it('names a filter it does not know, never its value', () => {
    expect(
      budgetReadingProblems(budget({ somethingNew: ['secret'] }), 'EUR'),
    ).toEqual(['it has a filter on somethingNew']);
  });
});

describe('budget file (gitops mode)', () => {
  it('holds the same budget in a reviewable, schema-validated form', () => {
    const file = buildBudgetFile({
      projectId: 'demo-project-001',
      projectNumber: PROJECT_NUMBER,
      amount: 12.5,
      currency: 'EUR',
      topic: 'projects/demo-project-001/topics/spend-budgets',
    });
    expect(file).toEqual({
      schemaVersion: 1,
      projectId: 'demo-project-001',
      projectNumber: PROJECT_NUMBER,
      displayName: 'gcp-spend-protection demo-project-001',
      currencyCode: 'EUR',
      amount: { units: '12', nanos: 500000000 },
      thresholdRules: [
        { thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 0.9, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 1.0, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 1.5, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 1.0, spendBasis: 'FORECASTED_SPEND' },
      ],
      pubsubTopic: 'projects/demo-project-001/topics/spend-budgets',
    });
    expect(budgetFileSchema.safeParse(file).success).toBe(true);
  });

  it('rejects a file with an unknown field or a malformed project id', () => {
    const file = buildBudgetFile({
      projectId: 'demo-project-001',
      amount: 1,
      currency: 'EUR',
    });
    expect(budgetFileSchema.safeParse({ ...file, extra: 1 }).success).toBe(
      false,
    );
    expect(
      budgetFileSchema.safeParse({ ...file, projectId: '../etc' }).success,
    ).toBe(false);
  });

  it('carries the alert contacts when there are some, and none otherwise (#99)', () => {
    const target = {
      projectId: 'demo-project-001',
      amount: 1,
      currency: 'EUR',
    };
    const file = buildBudgetFile({
      ...target,
      alertContacts: ['a@example.com', 'b@example.com'],
    });
    expect(file.alertContacts).toEqual(['a@example.com', 'b@example.com']);
    expect(budgetFileSchema.safeParse(file).success).toBe(true);
    expect(buildBudgetFile(target)).not.toHaveProperty('alertContacts');
    expect(
      buildBudgetFile({ ...target, alertContacts: [] }),
    ).not.toHaveProperty('alertContacts');
  });

  it.each([
    ['none in an empty list', []],
    ['six', [1, 2, 3, 4, 5, 6].map(i => `a${i}@example.com`)],
    ['the same twice', ['a@example.com', 'a@example.com']],
    ['something that is no address', ['a']],
  ])('refuses as alert contacts %s', (_name, alertContacts) => {
    const file = buildBudgetFile({
      projectId: 'demo-project-001',
      amount: 1,
      currency: 'EUR',
    });
    expect(budgetFileSchema.safeParse({ ...file, alertContacts }).success).toBe(
      false,
    );
  });

  it('accepts the hard cap fields, optional, and nothing else of the cap (#96)', () => {
    const file = buildBudgetFile({
      projectId: 'demo-project-001',
      amount: 1,
      currency: 'EUR',
    });
    const cap = {
      capMode: 'HARD',
      hardCapMarginPct: 20,
      capEnforcement: { provider: 'none', asOf: '2026-12-26', note: 'n' },
    };
    expect(budgetFileSchema.safeParse({ ...file, ...cap }).success).toBe(true);
    for (const extra of [{ capped: true }, { capMode: 'ENFORCED' }]) {
      expect(budgetFileSchema.safeParse({ ...file, ...extra }).success).toBe(
        false,
      );
    }
  });

  it('places the file with the configured template, refusing a project id that is not one', () => {
    expect(
      budgetPath('gcp-spend-budgets/{projectId}.json', 'demo-project-001'),
    ).toBe('gcp-spend-budgets/demo-project-001.json');
    expect(() => budgetPath('b/{projectId}.json', '../x')).toThrow(
      'project id',
    );
  });
});

describe('generateContractSchemas', () => {
  it('emits the budget file JSON Schema (draft 2020-12), closed to unknown fields, deterministic', () => {
    const files = generateContractSchemas();
    expect(Object.keys(files)).toEqual(['budget-file.schema.json']);
    const schema = JSON.parse(files['budget-file.schema.json']);
    expect(schema).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: expect.stringContaining('/schemas/v1/budget-file.schema.json'),
      type: 'object',
      additionalProperties: false,
    });
    expect(schema.required).toEqual(
      expect.arrayContaining(['schemaVersion', 'projectId', 'amount']),
    );
    expect(schema.properties.schemaVersion.const).toBe(1);
    expect(schema.properties.alertContacts).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 5,
      uniqueItems: true,
    });
    expect(schema.required).not.toContain('alertContacts');
    expect(generateContractSchemas()).toEqual(files);
  });
});

describe('projectIdFromBudgetDisplayName (inverse of budgetDisplayName)', () => {
  it('reads the project id back from the display name the plugin writes', () => {
    expect(
      projectIdFromBudgetDisplayName(budgetDisplayName('demo-project-001')),
    ).toBe('demo-project-001');
    const longest = `a${'b'.repeat(28)}c`;
    expect(projectIdFromBudgetDisplayName(budgetDisplayName(longest))).toBe(
      longest,
    );
  });

  it.each([
    undefined,
    '',
    'demo-project-001',
    'spend-protection demo-project-001',
    'gcp-spend-protection ',
    'gcp-spend-protection Demo-Project',
    'gcp-spend-protection demo-project-001 extra',
    'gcp-spend-protection ../etc',
  ])('ignores %p (not a name this plugin writes)', name => {
    expect(projectIdFromBudgetDisplayName(name)).toBeUndefined();
  });
});

describe('budgetIsOwnedBy (a budget the plugin may write for a project)', () => {
  const ACCOUNT = '000000-000000-000000';
  const owner = {
    billingAccountId: ACCOUNT,
    projectId: 'demo-project-001',
    projectNumber: PROJECT_NUMBER,
  };
  const budget = (name: string, projects: string[]) => ({
    ...buildBudget({
      projectId: 'demo-project-001',
      amount: 1,
      currency: 'EUR',
    }),
    name,
    budgetFilter: { projects },
  });
  const mine = `billingAccounts/${ACCOUNT}/budgets/b-1`;

  it.each([
    ['the project id', ['projects/demo-project-001']],
    ['the project number', [`projects/${PROJECT_NUMBER}`]],
  ])('accepts a budget of the account scoped to %s only', (_c, projects) => {
    expect(budgetIsOwnedBy(budget(mine, projects), owner)).toBe(true);
  });

  it.each([
    [
      'another billing account',
      'billingAccounts/111111-111111-111111/budgets/b-1',
      ['projects/demo-project-001'],
    ],
    [
      'an account whose id only starts the same',
      `billingAccounts/${ACCOUNT}0/budgets/b-1`,
      ['projects/demo-project-001'],
    ],
    ['another project', mine, ['projects/demo-project-003']],
    [
      'this project and another one',
      mine,
      ['projects/demo-project-001', 'projects/demo-project-003'],
    ],
    ['no project (the whole account)', mine, []],
    [
      'a malformed name',
      `billingAccounts/${ACCOUNT}/budgets/../b-1`,
      ['projects/demo-project-001'],
    ],
  ])('refuses %s', (_c, name, projects) => {
    expect(budgetIsOwnedBy(budget(name, projects), owner)).toBe(false);
  });

  it('refuses a budget without a name or a filter', () => {
    const { name: _n, ...unnamed } = budget(mine, [
      'projects/demo-project-001',
    ]);
    expect(budgetIsOwnedBy(unnamed as any, owner)).toBe(false);
    expect(
      budgetIsOwnedBy(
        { ...budget(mine, []), budgetFilter: undefined } as any,
        owner,
      ),
    ).toBe(false);
  });

  it('without a project number, accepts any single project only when the scoped list vouched for it', () => {
    const numbered = budget(mine, [`projects/${PROJECT_NUMBER}`]);
    const noNumber = {
      billingAccountId: ACCOUNT,
      projectId: 'demo-project-001',
    };
    expect(budgetIsOwnedBy(numbered, noNumber)).toBe(false);
    expect(budgetIsOwnedBy(numbered, noNumber, { scopeListed: true })).toBe(
      true,
    );
    // The list vouches for the project, never for the account or for a budget of several projects.
    expect(
      budgetIsOwnedBy(
        budget(mine, [
          `projects/${PROJECT_NUMBER}`,
          'projects/demo-project-003',
        ]),
        noNumber,
        { scopeListed: true },
      ),
    ).toBe(false);
    expect(
      budgetIsOwnedBy(
        budget('billingAccounts/111111-111111-111111/budgets/b-1', [
          `projects/${PROJECT_NUMBER}`,
        ]),
        noNumber,
        { scopeListed: true },
      ),
    ).toBe(false);
  });
});

describe('billingAccountIdOf', () => {
  it.each([
    ['000000-000000-000000', '000000-000000-000000'],
    ['billingAccounts/000000-000000-000000', '000000-000000-000000'],
    [
      'billingAccounts/000000-000000-000000/budgets/b-1',
      '000000-000000-000000',
    ],
  ])('reads the account id of %s', (value, id) => {
    expect(billingAccountIdOf(value)).toBe(id);
  });

  it.each([[undefined], [''], ['x/../y'], ['billingAccounts/'], ['0000 0000']])(
    'refuses %s',
    value => {
      expect(billingAccountIdOf(value)).toBeUndefined();
    },
  );
});

describe('budgetOwnership: without the project number, a filter by number is unknown, never "no"', () => {
  const account = '000000-000000-000000';
  const owner = { billingAccountId: account, projectId: 'demo-project-001' };
  const number = '123456789012';
  const other = '210987654321';
  const of = (...projects: string[]) =>
    ({
      name: `billingAccounts/${account}/budgets/b`,
      budgetFilter: { projects },
    } as any);

  it.each<[string, string[], string]>([
    ['the project id', ['projects/demo-project-001'], 'yes'],
    ['a project number', [`projects/${number}`], 'unknown'],
    ['another project id', ['projects/demo-project-002'], 'no'],
    ['two projects', [`projects/${number}`, `projects/${other}`], 'no'],
    ['no project', [], 'no'],
  ])('%s', (_, projects, expected) => {
    expect(budgetOwnership(of(...projects), owner)).toBe(expected);
  });

  it('is certain once the number is known', () => {
    const numbered = { ...owner, projectNumber: number };
    expect(budgetOwnership(of(`projects/${other}`), numbered)).toBe('no');
    expect(budgetOwnership(of(`projects/${number}`), numbered)).toBe('yes');
  });
});

describe('the reference Terraform of the budget files (#96)', () => {
  it('builds no cap from the file: the plugin alone enforces', () => {
    const module = require('node:fs').readFileSync(
      require('node:path').resolve(
        __dirname,
        '../../../../templates/terraform/budgets.tf',
      ),
      'utf8',
    ) as string;
    const code = module
      .split('\n')
      .filter(line => !line.trim().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(/capMode|hardCap|capEnforcement|spend_cap/);
    expect(code.match(/resource "google_billing_budget"/g)).toHaveLength(1);
  });
});
