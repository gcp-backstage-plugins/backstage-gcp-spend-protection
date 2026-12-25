import { mockServices } from '@backstage/backend-test-utils';
import type { WorkloadStop } from '../store/WorkloadStopStore';
import { createWorkloadClients } from './workloadClients';
import { createSimulatedWorkloadApi } from './workloadSimulator';
import { createWorkloadStopProvider, notRestorable } from './workloadStop';

const PROJECT = 'demo-project-001';

function setup(options: { maxResources?: number; step?: number } = {}) {
  let clock = Date.parse('2026-06-01T00:00:00Z');
  const google = createSimulatedWorkloadApi(() => new Date(clock));
  const rows = new Map<string, WorkloadStop>();
  let asked = false;
  const provider = createWorkloadStopProvider({
    clients: createWorkloadClients(google.http),
    records: {
      open: async () => asked,
      liftAsked: async () => asked,
      askLift: async () => {
        asked = true;
      },
      list: async () => [...rows.values()].map(r => ({ ...r })),
      save: async row => {
        rows.set(row.resource, { ...row });
      },
    },
    config: () => ({
      environments: ['dev'],
      projects: [],
      excludeLabel: 'spend-cap-exempt',
      computeEngine: true,
      cloudRunRegions: [],
      maxResources: options.maxResources ?? 100,
    }),
    lookup: async () => ({ projectId: PROJECT, environment: 'dev' }),
    logger: mockServices.logger.mock(),
    // Each look at the clock takes this long.
    now: () => new Date((clock += options.step ?? 0)),
  });
  const enforce = (signal = new AbortController().signal) =>
    provider.enforceCap({
      capId: 'cap-1',
      projectId: PROJECT,
      periodKey: '2026-06',
      monthlyThreshold: 500,
      hardCapMarginPct: 20,
      capAmount: 600,
      currentSpend: 900,
      currency: 'EUR',
      triggerReason: 't',
      dryRun: false,
      signal,
    });
  const lift = (signal = new AbortController().signal) =>
    provider.liftCap(PROJECT, 'o@example.com', { capId: 'cap-1', signal });
  const running = () =>
    [...google.vms.values()].filter(v => v.status === 'RUNNING').length;
  return { google, rows, enforce, lift, running };
}

describe('the deadline of a call', () => {
  it('stops nothing once it passed', async () => {
    const { google, enforce } = setup();
    google.addVm(PROJECT, 'web');
    const abort = new AbortController();
    abort.abort();
    const result = await enforce(abort.signal);
    expect(result.status).toBe('failed');
    expect(google.calls).toEqual([]);
  });

  it('restores over several tries when there is too much for one', async () => {
    const app = setup({ step: 2_000 });
    for (let i = 0; i < 30; i++) app.google.addVm(PROJECT, `vm-${i}`);
    await app.enforce();
    const first = await app.lift();
    expect(first).toMatchObject({ status: 'failed', pending: true });
    expect(first.actions.join(' ')).toMatch(/more resource\(s\) to restore/);
    let tries = 1;
    for (; tries < 20 && (await app.lift()).status !== 'lifted'; tries++);
    expect(app.running()).toBe(30);
  });

  it('asks nothing of a lift once it passed', async () => {
    const app = setup();
    app.google.addVm(PROJECT, 'web');
    await app.enforce();
    app.google.calls.length = 0;
    const abort = new AbortController();
    abort.abort();
    expect(await app.lift(abort.signal)).toMatchObject({ pending: true });
    expect(app.google.calls).toEqual([]);
  });
});

describe('long lists', () => {
  it('follows every page', async () => {
    const vm = (name: string) => ({
      name,
      id: name,
      zone: `projects/${PROJECT}/zones/z-a`,
      status: 'RUNNING',
    });
    const clients = createWorkloadClients({
      request: (async (req: { query?: { pageToken?: string } }) =>
        req.query?.pageToken
          ? { items: { 'zones/z-a': { instances: [vm('two')] } } }
          : {
              items: { 'zones/z-a': { instances: [vm('one')] } },
              nextPageToken: 'n',
            }) as never,
    });
    expect(
      (await clients.listInstances(PROJECT)).items.map(v => v.name),
    ).toEqual(['one', 'two']);
  });

  it('refuses an endless one', async () => {
    const clients = createWorkloadClients({
      request: (async () => ({ nextPageToken: 'n' })) as never,
    });
    await expect(clients.listInstances(PROJECT)).rejects.toThrow('too long');
  });
});

describe('notRestorable', () => {
  it('names the temporary address before anything else', () => {
    expect(
      notRestorable(
        {
          id: '1',
          name: 'v',
          zone: 'z',
          status: 'RUNNING',
          disks: [{ type: 'SCRATCH' }],
          networkInterfaces: [{ accessConfigs: [{ natIP: '192.0.2.1' }] }],
        },
        new Set(),
      ),
    ).toBe('temporary public address');
  });
});
