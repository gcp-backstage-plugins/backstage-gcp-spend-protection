import type { GcpSpendApi } from '../api/GcpSpendClient';
import type { ProjectSpend, SpendSettings } from '../api/types';

export const settings: SpendSettings = {
  shadowMode: false,
  mutationMode: 'api',
  currency: 'EUR',
  enforcementProvider: 'gcp-native-spend-cap',
  environments: {
    dev: {
      defaultThreshold: 100,
      minSelfServiceThreshold: 10,
      maxSelfServiceThreshold: 500,
      allowedCapModes: 'soft_or_hard',
      defaultHardCapMarginPct: 10,
      maxHardCapMarginPct: 50,
    },
    prod: {
      defaultThreshold: 1000,
      minSelfServiceThreshold: 100,
      maxSelfServiceThreshold: 5000,
      allowedCapModes: 'soft_only',
      defaultHardCapMarginPct: 0,
      maxHardCapMarginPct: 0,
    },
  },
};

export function project(over: Partial<ProjectSpend> = {}): ProjectSpend {
  return {
    projectId: 'demo-project-001',
    displayName: 'Demo A',
    environment: 'dev',
    accessLevel: 'configure',
    policy: {
      monthlyThreshold: 200,
      currency: 'EUR',
      capMode: 'SOFT',
      pacingEnabled: true,
      isCapped: false,
    },
    monthToDateNetCost: 50,
    pacing: {
      indicator: 'ON_TRACK',
      alert: false,
      spendRatio: 0.25,
      elapsedRatio: 0.3,
    },
    openAlerts: 0,
    alertLevel: null,
    effectiveThreshold: 200,
    thresholdIsDefault: false,
    hardCapMarginPct: null,
    dailySpend: [
      { date: '2026-11-01', netCost: 1 },
      { date: '2026-11-02', netCost: 2 },
    ],
    topServices: [
      { serviceId: 'SIM-SERVICE-A', description: 'Service A', netCost: 30 },
      { serviceId: 'SIM-SERVICE-B', description: 'Service B', netCost: 15 },
    ],
    budgetSync: null,
    pendingRequest: null,
    ...over,
  };
}

export function fakeApi(
  over: Partial<GcpSpendApi> = {},
): jest.Mocked<GcpSpendApi> {
  return {
    listProjects: jest.fn(async () => ({
      periodKey: '2026-12',
      projects: [project()],
    })),
    getSettings: jest.fn(async () => settings),
    restoreCapAmount: jest.fn(async () => ({})),
    liftCap: jest.fn(async () => ({ cap: { status: 'lifted' as const } })),
    capPreview: jest.fn(async () => ({ preview: null })),
    listMyRequests: jest.fn(async () => []),
    listExceptions: jest.fn(async () => []),
    approveException: jest.fn(async () => ({ waitsForMerge: false })),
    rejectException: jest.fn(async () => ({})),
    settleException: jest.fn(async () => ({ mailed: false })),
    restoreBudgetAmount: jest.fn(async () => {}),
    updatePolicy: jest.fn(async () => ({
      outcome: 'applied' as const,
      budgetSync: 'PENDING',
    })),
    ...over,
  } as jest.Mocked<GcpSpendApi>;
}
