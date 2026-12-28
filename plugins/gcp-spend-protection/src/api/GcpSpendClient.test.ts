import { GcpSpendApiError, GcpSpendClient } from './GcpSpendClient';

function client(respond: (url: string, init?: RequestInit) => Response) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const c = new GcpSpendClient({
    discoveryApi: {
      getBaseUrl: async (id: string) =>
        `https://backstage.example.com/api/${id}`,
    },
    fetchApi: {
      fetch: async (url: any, init?: any) => {
        calls.push({ url: String(url), init });
        return respond(String(url), init);
      },
    },
  });
  return { c, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('GcpSpendClient', () => {
  it('reads the projects, the settings and my requests under /v1', async () => {
    const bodies: Record<string, unknown> = {
      projects: { periodKey: '2026-11', projects: [] },
      settings: { shadowMode: true },
      requests: { requests: [] },
    };
    const { c, calls } = client(url =>
      json(200, bodies[url.split('/').pop()!]),
    );
    expect(await c.listProjects()).toEqual({
      periodKey: '2026-11',
      projects: [],
    });
    expect(await c.getSettings()).toEqual({ shadowMode: true });
    expect(await c.listMyRequests()).toEqual([]);
    expect(calls.map(x => x.url)).toEqual([
      'https://backstage.example.com/api/gcp-spend-protection/v1/projects',
      'https://backstage.example.com/api/gcp-spend-protection/v1/settings',
      'https://backstage.example.com/api/gcp-spend-protection/v1/requests',
    ]);
  });

  it('PUTs a policy as JSON to the encoded project path', async () => {
    const { c, calls } = client(() => json(200, { outcome: 'applied' }));
    await c.updatePolicy('demo-project-001', {
      monthlyThreshold: 800,
      capMode: 'SOFT',
    });
    expect(calls[0].url).toBe(
      'https://backstage.example.com/api/gcp-spend-protection/v1/projects/demo-project-001/policy',
    );
    expect(calls[0].init).toMatchObject({
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
    });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      monthlyThreshold: 800,
      capMode: 'SOFT',
    });
  });

  it('turns the error envelope into a typed error with status, code and details', async () => {
    const { c } = client(() =>
      json(422, {
        error: {
          code: 'POLICY_REJECTED',
          message: 'refused',
          details: { reason: 'above_ceiling' },
        },
      }),
    );
    const err = await c
      .updatePolicy('demo-project-001', {
        monthlyThreshold: 1,
        capMode: 'SOFT',
      })
      .catch(e => e);
    expect(err).toBeInstanceOf(GcpSpendApiError);
    expect(err).toMatchObject({
      status: 422,
      code: 'POLICY_REJECTED',
      details: { reason: 'above_ceiling' },
    });
  });

  it('reports a non-JSON failure by its status', async () => {
    const { c } = client(() => new Response('bad gateway', { status: 503 }));
    await expect(c.listProjects()).rejects.toMatchObject({
      status: 503,
      code: 'HTTP_503',
    });
  });

  it('says that every body it sends is JSON: without it the backend reads none (#149)', async () => {
    const { c, calls } = client(() => json(200, { requests: [] }));
    await c.updatePolicy('p', { monthlyThreshold: 1, capMode: 'SOFT' });
    await c.liftCap('p', { reason: 'r' });
    await c.restoreBudgetAmount('p');
    await c.restoreCapAmount('p');
    const bodies = calls.filter(call => call.init?.body);
    expect(bodies).toHaveLength(2);
    for (const { init } of bodies) {
      expect(new Headers(init!.headers).get('content-type')).toBe(
        'application/json',
      );
    }
  });
});
