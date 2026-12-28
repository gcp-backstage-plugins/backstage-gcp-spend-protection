import { mockServices } from '@backstage/backend-test-utils';
import type { WorkloadStop } from '../store/WorkloadStopStore';
import { createWorkloadClients } from './workloadClients';
import { createSimulatedWorkloadApi } from './workloadSimulator';
import { createWorkloadStopProvider, notRestorable } from './workloadStop';

const PROJECT = 'demo-project-001';

function setup(
  options: {
    maxResources?: number;
    step?: number;
    regions?: boolean;
    liftAsked?: () => boolean;
  } = {},
) {
  let clock = Date.parse('2026-06-01T00:00:00Z');
  const google = createSimulatedWorkloadApi(() => new Date(clock));
  const rows = new Map<string, WorkloadStop>();
  let asked = false;
  const provider = createWorkloadStopProvider({
    clients: createWorkloadClients(google.http),
    records: {
      open: async () => asked,
      liftAsked: async () => options.liftAsked?.() ?? asked,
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
      cloudRunRegions: options.regions ? ['europe-west1'] : [],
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
  const lift = (
    signal = new AbortController().signal,
    askedByPerson?: boolean,
  ) =>
    provider.liftCap(PROJECT, 'o@example.com', {
      capId: 'cap-1',
      signal,
      askedByPerson,
    });
  const running = () =>
    [...google.vms.values()].filter(v => v.status === 'RUNNING').length;
  const pass = (ms: number) => {
    clock += ms;
  };
  return { google, rows, enforce, lift, running, pass };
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
    expect(first).toMatchObject({ status: 'failed', retryAfterSeconds: 60 });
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
    expect(await app.lift(abort.signal)).toMatchObject({
      retryAfterSeconds: 60,
    });
    expect(app.google.calls).toEqual([]);
  });
});

describe('a lift and the operations', () => {
  it('leaves nothing for a later enforce of the same cap', async () => {
    const { google, rows, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    await lift();
    const asked = jest.spyOn(google.http, 'request');
    expect((await enforce()).error).toMatch(/lift of this cap was asked/);
    // Not even listed.
    expect(asked).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
    expect(google.calls).toEqual([]);
  });

  it('waits for a stop operation even while the VM still reads as running', async () => {
    const { google, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    google.slow.stop = true;
    await enforce();
    [...google.vms.values()][0].status = 'RUNNING';
    expect(await lift()).toMatchObject({ retryAfterSeconds: 60 });
  });

  it('does not start a VM whose stop operation failed', async () => {
    const { google, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    google.slow.stop = true;
    await enforce();
    google.slow.stopError = 'INTERNAL_ERROR';
    google.finish();
    // Stopped later by somebody else.
    [...google.vms.values()][0].status = 'TERMINATED';
    google.calls.length = 0;
    const result = await lift();
    expect(result).toMatchObject({
      status: 'failed',
      retryAfterSeconds: 300,
    });
    expect(result.report).toContain('web stays off');
    expect(google.calls).toEqual([]);
  });

  it('asks a start once while its operation is under way', async () => {
    const { google, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    await enforce();
    google.slow.start = true;
    await lift();
    await lift();
    await lift();
    expect(
      google.calls.filter(c => c.startsWith('instances.start')),
    ).toHaveLength(1);
  });

  it('says a scaling changed by hand is left, not running again', async () => {
    const { google, rows, enforce, lift } = setup({ regions: true });
    google.addService(PROJECT, 'api');
    await enforce();
    [...google.services.values()][0].scaling = {
      scalingMode: 'MANUAL',
      manualInstanceCount: 3,
    };
    const result = await lift();
    expect(result.actions.join(' ')).toContain('api: left as it is');
    expect([...rows.values()][0].state).toBe('left');
  });

  it('does not say restored a scaling that does not read back', async () => {
    const { google, enforce, lift } = setup({ regions: true });
    google.addService(PROJECT, 'api');
    await enforce();
    google.fail('services.patch', { noEffect: true });
    expect(await lift()).toMatchObject({
      status: 'failed',
      retryAfterSeconds: 60,
    });
  });

  it('does not stop again a VM started by hand before the retry', async () => {
    const { google, enforce } = setup();
    google.addVm(PROJECT, 'web');
    google.addVm(PROJECT, 'batch');
    google.fail('instances.stop', { code: 'FORBIDDEN', resource: 'web' });
    await enforce();
    const batch = [...google.vms.values()].find(v => v.name === 'batch')!;
    batch.status = 'RUNNING';
    batch.lastStartTimestamp = '2026-06-01T00:00:00.000Z';
    google.calls.length = 0;
    await enforce();
    expect(google.calls).toHaveLength(1);
    expect(google.calls[0]).toContain('web');
  });

  it('does not wait for a stop that Google refused', async () => {
    const { google, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    google.fail('instances.stop', { code: 'FORBIDDEN' });
    await enforce();
    expect((await lift()).status).toBe('lifted');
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
    const request = jest.fn(async () => ({ nextPageToken: 'n' }));
    const clients = createWorkloadClients({ request: request as never });
    await expect(clients.listInstances(PROJECT)).rejects.toThrow('too long');
    expect(request).toHaveBeenCalledTimes(20);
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

describe('what the reviewers found untested', () => {
  const vm = (scheduling: object) => ({
    id: '1',
    name: 'v',
    zone: 'z',
    status: 'RUNNING',
    machineType: 'zones/z/machineTypes/e2-small',
    disks: [{ type: 'PERSISTENT' }],
    scheduling,
  });
  it.each([
    [{ terminationTime: '2027-01-01T00:00:00Z' }],
    [{ maxRunDuration: { seconds: '1' } }],
    [{ instanceTerminationAction: 'DELETE' }],
  ])('reads each run time limit: %j', scheduling => {
    expect(notRestorable(vm(scheduling), new Set())).toBe('run time limit');
  });

  it('does not stop again what it left to somebody', async () => {
    const { google, rows, enforce } = setup();
    google.addVm(PROJECT, 'web');
    await enforce();
    const [row] = rows.values();
    rows.set(row.resource, { ...row, state: 'left' });
    [...google.vms.values()][0].status = 'RUNNING';
    google.calls.length = 0;
    await enforce();
    expect(google.calls).toEqual([]);
  });

  it('does not scale down again a service scaled up by hand', async () => {
    const { google, rows, enforce } = setup({ regions: true });
    google.addService(PROJECT, 'api');
    await enforce();
    [...google.services.values()][0].scaling = { scalingMode: 'AUTOMATIC' };
    google.calls.length = 0;
    await enforce();
    expect(google.calls).toEqual([]);
    expect([...rows.values()][0].state).toBe('left');
  });

  it('stops nothing more once a lift is asked between two stops', async () => {
    let asked = false;
    const { google, enforce } = setup({ liftAsked: () => asked });
    google.addVm(PROJECT, 'a');
    google.addVm(PROJECT, 'b');
    const stop = google.http.request.bind(google.http);
    google.http.request = async (req: any) => {
      const answer = await stop(req);
      if (req.operation === 'instances.stop') asked = true;
      return answer as never;
    };
    const result = await enforce();
    expect(result.error).toContain('lift of this cap was asked');
    expect(google.calls).toHaveLength(1);
  });

  it('says a VM running again after a proven stop is restored', async () => {
    const { google, rows, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    await enforce();
    [...google.vms.values()][0].status = 'RUNNING';
    google.calls.length = 0;
    const result = await lift();
    expect(result.status).toBe('lifted');
    expect(google.calls).toEqual([]);
    expect([...rows.values()][0].state).toBe('restored');
  });

  it('waits for a VM still starting at the lift, without saying it stays off', async () => {
    const { google, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    await enforce();
    [...google.vms.values()][0].status = 'STAGING';
    const result = await lift();
    expect(result).toMatchObject({ retryAfterSeconds: 60 });
    expect(result.report).toBeUndefined();
  });

  it('leaves to a person what a newer version saved', async () => {
    const { google, rows, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    await enforce();
    const [row] = rows.values();
    rows.set(row.resource, { ...row, before: { v: 2 } as never });
    google.calls.length = 0;
    const result = await lift();
    expect(result.error).toContain('saved by a newer version');
    expect(result.retryAfterSeconds).toBeUndefined();
    expect(google.calls).toEqual([]);
  });

  it('says a deleted VM no longer exists', async () => {
    const { google, rows, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    await enforce();
    google.vms.clear();
    const result = await lift();
    expect(result.status).toBe('lifted');
    expect(result.actions.join(' ')).toContain('it no longer exists');
    expect([...rows.values()][0].state).toBe('left');
  });
});

describe('the remainders of the lift button (#156)', () => {
  it('says running again what an earlier, unrecorded try had started', async () => {
    const { google, enforce, lift } = setup();
    google.addVm(PROJECT, 'web');
    await enforce();
    google.fail('instances.start', { code: 'FORBIDDEN' });
    expect((await lift()).report).toContain('web could not be started');
    // The backend stops after the machine is started and before the lift is recorded: the answer is lost.
    await lift(undefined, true);
    const asked = await lift();
    expect(asked.status).toBe('lifted');
    expect(asked.report).toContain('running again: web');
    expect(asked.report).not.toContain('could not be started');
  });

  it('tries at once when a person asks, and waits otherwise', async () => {
    const { google, enforce, lift, running } = setup();
    google.addVm(PROJECT, 'web');
    await enforce();
    google.fail('instances.start', { code: 'FORBIDDEN' });
    await lift();
    await lift();
    expect(running()).toBe(0);
    expect((await lift(undefined, true)).status).toBe('lifted');
    expect(running()).toBe(1);
  });

  it.each(['vm', 'service'] as const)(
    'keeps naming a %s left as it is that was recreated',
    async kind => {
      const { google, rows, enforce, lift } = setup({ regions: true });
      if (kind === 'vm') google.addVm(PROJECT, 'web');
      else google.addService(PROJECT, 'api');
      await enforce();
      const [name, row] = [...rows][0];
      rows.set(name, { ...row, state: 'left', restoreError: 'FORBIDDEN' });
      if (kind === 'vm') {
        const vm = [...google.vms.values()][0];
        vm.id = 'another';
        vm.status = 'RUNNING';
      } else {
        const service = [...google.services.values()][0];
        service.uid = 'another';
        service.scaling = { scalingMode: 'AUTOMATIC' };
      }
      await lift();
      expect([...rows.values()][0].state).toBe('left');
    },
  );

  it.each(['vm', 'service'] as const)(
    'keeps naming a %s left as it is that still does not run',
    async kind => {
      const { google, rows, enforce, lift } = setup({ regions: true });
      if (kind === 'vm') google.addVm(PROJECT, 'web');
      else google.addService(PROJECT, 'api');
      await enforce();
      const [name, row] = [...rows][0];
      rows.set(name, { ...row, state: 'left', restoreError: 'FORBIDDEN' });
      await lift();
      expect([...rows.values()][0].state).toBe('left');
    },
  );
});

describe('what a person asks of a start that fails (#157)', () => {
  const failing = async () => {
    const app = setup();
    app.google.addVm(PROJECT, 'web');
    await app.enforce();
    app.google.fail('instances.start', { code: 'FORBIDDEN' });
    await app.lift();
    const row = () => [...app.rows.values()][0];
    return { ...app, row };
  };
  const starts = (app: { google: { calls: string[] } }) =>
    app.google.calls.filter(c => c.startsWith('instances.start')).length;

  it('does not delay the automatic tries', async () => {
    const app = await failing();
    const { startFailures, startAfter } = app.row();
    for (let i = 0; i < 4; i++) {
      app.google.fail('instances.start', { code: 'FORBIDDEN' });
      app.pass(1000);
      await app.lift(undefined, true);
    }
    expect(starts(app)).toBe(5);
    expect(app.row()).toMatchObject({ startFailures, startAfter });
    app.pass(startAfter!.getTime() - Date.parse('2026-06-01T00:00:00Z'));
    expect((await app.lift()).status).toBe('lifted');
  });

  it('tries once after the 7 days, when a person asks', async () => {
    const app = await failing();
    app.pass(8 * 86_400_000);
    await app.lift();
    expect(starts(app)).toBe(1);
    app.google.fail('instances.start', { code: 'FORBIDDEN' });
    await app.lift(undefined, true);
    expect(starts(app)).toBe(2);
    await app.lift();
    expect(starts(app)).toBe(2);
    await app.lift(undefined, true);
    expect(app.running()).toBe(1);
  });

  it('tries at once over a failure the job has not read yet', async () => {
    const app = setup();
    app.google.addVm(PROJECT, 'web');
    await app.enforce();
    app.google.slow.start = true;
    await app.lift();
    app.google.slow.startError = 'ZONE_RESOURCE_POOL_EXHAUSTED';
    app.google.finish();
    app.google.slow.start = false;
    app.google.slow.startError = '';
    expect((await app.lift(undefined, true)).status).toBe('lifted');
  });
});
