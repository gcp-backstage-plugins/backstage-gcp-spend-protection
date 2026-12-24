import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { buildBudget } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import {
  createGoogleBudgetsClient,
  createSimulatedBudgetsClient,
} from './budgetsClient';

const BASE = 'https://billingbudgets.googleapis.com/v1';
const ACCOUNT = '000000-000000-000000';
const desired = buildBudget({
  projectId: 'demo-project-001',
  amount: 500,
  currency: 'EUR',
  topic: 'projects/demo-project-001/topics/spend-budgets',
});

function recordingHttp(respond: (req: any) => unknown) {
  const calls: any[] = [];
  const http: GcpHttpClient = {
    request: async <T>(req: any) => {
      calls.push(req);
      return respond(req) as T;
    },
  };
  return { http, calls };
}

describe('createGoogleBudgetsClient (shapes from the Budget API v1 REST reference)', () => {
  it('creates under billingAccounts/<id> with the budget as body', async () => {
    const { http, calls } = recordingHttp(req => ({
      ...req.body,
      name: `billingAccounts/${ACCOUNT}/budgets/b1`,
      etag: 'e1',
    }));
    const created = await createGoogleBudgetsClient({ http }).create(
      ACCOUNT,
      desired,
    );
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `${BASE}/billingAccounts/${ACCOUNT}/budgets`,
      body: desired,
      target: 'billingbudgets',
      operation: 'budgets.create',
      origin: 'JOB',
    });
    expect(created.name).toBe(`billingAccounts/${ACCOUNT}/budgets/b1`);
  });

  it('patches by name with the etag and the update mask of the call, never without one', async () => {
    const { http, calls } = recordingHttp(req => req.body);
    const name = `billingAccounts/${ACCOUNT}/budgets/b1`;
    const client = createGoogleBudgetsClient({ http });
    await client.patch({ name, etag: 'e1', amount: desired.amount }, [
      'amount',
      'notificationsRule',
    ]);
    await expect(client.patch({ name }, [])).rejects.toThrow('no field');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      url: `${BASE}/${name}`,
      query: { updateMask: 'amount,notificationsRule' },
      operation: 'budgets.patch',
    });
    expect(calls[0].body.etag).toBe('e1');
  });

  it('reads a budget, and answers undefined when it was deleted (404 → NOT_FOUND)', async () => {
    const name = `billingAccounts/${ACCOUNT}/budgets/b1`;
    const { http } = recordingHttp(() => {
      throw new GcpCoreError('NOT_FOUND', 'not found');
    });
    expect(await createGoogleBudgetsClient({ http }).get(name)).toBeUndefined();
  });

  it('lists every budget of a project scope, whatever its name', async () => {
    const { http, calls } = recordingHttp(req =>
      req.query.pageToken
        ? { budgets: [{ ...desired, name: 'b' }] }
        : {
            budgets: [{ ...desired, displayName: 'someone else', name: 'a' }],
            nextPageToken: 'p2',
          },
    );
    const listed = await createGoogleBudgetsClient({ http }).listForScope(
      ACCOUNT,
      'projects/demo-project-001',
    );
    expect(listed.map(b => b.name)).toEqual(['a', 'b']);
    expect(calls[0].query).toMatchObject({
      scope: 'projects/demo-project-001',
    });
  });

  it('lists every budget of the scope with the display name, across pages (#41: is the replacing budget still there?)', async () => {
    const other = { ...desired, displayName: 'someone else', name: 'n0' };
    const first = { ...desired, name: `billingAccounts/${ACCOUNT}/budgets/b1` };
    const second = {
      ...desired,
      name: `billingAccounts/${ACCOUNT}/budgets/b2`,
    };
    const { http, calls } = recordingHttp(req =>
      req.query.pageToken
        ? { budgets: [second] }
        : { budgets: [other, first], nextPageToken: 'p2' },
    );
    const listed = await createGoogleBudgetsClient({ http }).listByDisplayName(
      ACCOUNT,
      desired.displayName,
      'projects/demo-project-001',
    );
    expect(listed.map(b => b.name)).toEqual([first.name, second.name]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: `${BASE}/billingAccounts/${ACCOUNT}/budgets`,
      query: { scope: 'projects/demo-project-001', pageSize: 100 },
      operation: 'budgets.list',
    });
    expect(calls[1].query.pageToken).toBe('p2');
  });

  it('answers undefined when no budget of the scope has the display name', async () => {
    const { http } = recordingHttp(() => ({}));
    expect(
      await createGoogleBudgetsClient({ http }).listByDisplayName(
        ACCOUNT,
        desired.displayName,
        'projects/demo-project-001',
      ),
    ).toEqual([]);
  });

  it('refuses a resource name that is not billingAccounts/<id>/budgets/<id>', async () => {
    const { http, calls } = recordingHttp(() => ({}));
    await expect(
      createGoogleBudgetsClient({ http }).get('billingAccounts/x/../y'),
    ).rejects.toThrow('budget resource name');
    expect(calls).toHaveLength(0);
  });
});

describe('createSimulatedBudgetsClient', () => {
  it('creates, reads, patches with etag checks, and can lose a budget or change it behind our back', async () => {
    const sim = createSimulatedBudgetsClient();
    const created = await sim.create(ACCOUNT, desired);
    expect(created.name).toMatch(/^billingAccounts\/.+\/budgets\/sim-1$/);
    const read = (await sim.get(created.name!))!;
    sim.touch(created.name!);
    await expect(
      sim.patch({ ...read, name: created.name!, displayName: 'x' }, [
        'displayName',
      ]),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(
      (
        await sim.listByDisplayName(
          ACCOUNT,
          desired.displayName,
          'projects/demo-project-001',
        )
      )[0].name,
    ).toBe(created.name);
    expect(
      await sim.listByDisplayName(
        '111111-111111-111111',
        desired.displayName,
        'projects/demo-project-001',
      ),
    ).toEqual([]);
    const twin = await sim.create(ACCOUNT, desired);
    expect(
      (
        await sim.listByDisplayName(
          ACCOUNT,
          desired.displayName,
          'projects/demo-project-001',
        )
      ).map(b => b.name),
    ).toEqual([created.name, twin.name]);
    sim.remove(created.name!);
    expect(await sim.get(created.name!)).toBeUndefined();
  });
});
