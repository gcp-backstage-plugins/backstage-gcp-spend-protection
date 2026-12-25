import { nativeSpendCapSchema } from '../config/nativeSpendCap';
import { budgetDisplayName } from './budget';
import {
  budgetAmountIs,
  buildSpendCapBudget,
  isSpendCapOf,
  providerScope,
  spendCapDisplayName,
} from './nativeSpendCap';

const GEMINI = 'AEFD-7695-64FA';
const budget = () =>
  buildSpendCapBudget({
    displayName: 'n',
    projectId: 'demo-project-001',
    serviceId: GEMINI,
    amount: 600.5,
    currency: 'EUR',
  });

describe('buildSpendCapBudget', () => {
  it('holds exactly what the API accepts of a spend cap budget', () => {
    expect(budget()).toEqual({
      displayName: 'n',
      budgetFilter: {
        projects: ['projects/demo-project-001'],
        services: [`services/${GEMINI}`],
        creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
        calendarPeriod: 'MONTH',
      },
      amount: {
        specifiedAmount: {
          currencyCode: 'EUR',
          units: '600',
          nanos: 500000000,
        },
      },
      thresholdRules: [0.5, 0.8, 1].map(thresholdPercent => ({
        thresholdPercent,
        spendBasis: 'CURRENT_SPEND',
      })),
      notificationsRule: { enableProjectLevelRecipients: true },
      spendCap: { inputState: 'CONFIGURED' },
    });
    expect(budgetAmountIs(budget(), 600.5)).toBe(true);
    expect(budgetAmountIs(budget(), 600)).toBe(false);
  });

  it('is never named as a threshold budget, and fits 60 characters', () => {
    const name = spendCapDisplayName('abcdef0123', GEMINI, 'p'.repeat(30));
    expect(name.length).toBeLessThanOrEqual(60);
    expect(name.endsWith('p'.repeat(30))).toBe(true);
    expect(name).not.toBe(budgetDisplayName('p'.repeat(30)));
  });
});

describe('isSpendCapOf', () => {
  const target = {
    projectId: 'demo-project-001',
    projectNumber: String(10 ** 11 + 1),
    serviceId: GEMINI,
  };
  it('accepts the id or the number, one project, one service', () => {
    expect(isSpendCapOf(budget(), target)).toBe(true);
    const numbered = budget();
    numbered.budgetFilter.projects = [`projects/${String(10 ** 11 + 1)}`];
    expect(isSpendCapOf(numbered, target)).toBe(true);
  });
  it.each([
    ['no spend cap', { spendCap: undefined }],
    [
      'two projects',
      {
        budgetFilter: {
          ...budget().budgetFilter,
          projects: ['projects/demo-project-001', 'projects/other'],
        },
      },
    ],
    [
      'another service',
      {
        budgetFilter: {
          ...budget().budgetFilter,
          services: ['services/152E-C115-5142'],
        },
      },
    ],
  ])('refuses %s', (_n, change) => {
    expect(isSpendCapOf({ ...budget(), ...change }, target)).toBe(false);
  });
});

describe('providerScope', () => {
  const config = {
    environments: ['dev'],
    projects: ['demo-project-002'],
    excludeLabel: 'spend-cap-exempt',
  };
  it.each([
    ['an allowed environment', { projectId: 'a', environment: 'dev' }, 'in'],
    ['a listed project', { projectId: 'demo-project-002' }, 'in'],
    ['neither', { projectId: 'a', environment: 'prod' }, 'out'],
    [
      'a listed project with the exclusion label',
      { projectId: 'demo-project-002', labels: { 'spend-cap-exempt': 'false' } },
      'out',
    ],
    ['a project the inventory does not give', undefined, 'unknown'],
  ])('%s', (_n, project, scope) => {
    expect(providerScope(config, project).scope).toBe(scope);
  });

  it('allows nothing without an allow-list', () => {
    const empty = nativeSpendCapSchema.parse({ services: [GEMINI] })!;
    expect(
      providerScope(empty, { projectId: 'a', environment: 'dev' }).scope,
    ).toBe('out');
    expect(
      nativeSpendCapSchema.safeParse({ services: ['other'] }).success,
    ).toBe(false);
  });
});
