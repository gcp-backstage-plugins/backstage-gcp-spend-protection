import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createGoogleNotificationChannelsClient } from './notificationChannelsClient';

describe('Cloud Monitoring notification channels client', () => {
  const setup = (answers: unknown[]) => {
    const requests: any[] = [];
    const http = {
      async request<T>(req: any): Promise<T> {
        requests.push(req);
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next as T;
      },
    };
    return {
      requests,
      client: createGoogleNotificationChannelsClient({ http }),
    };
  };
  const BASE = 'https://monitoring.googleapis.com/v3/projects/demo-project-001';

  it('lists every page of e-mail channels without putting an address in the URL', async () => {
    const { client, requests } = setup([
      { notificationChannels: [{ type: 'email' }], nextPageToken: 't' },
      { notificationChannels: [{ type: 'email' }] },
    ]);
    expect(await client.listEmail('demo-project-001')).toHaveLength(2);
    expect(requests.map(r => [r.method, r.url, r.query])).toEqual([
      [
        'GET',
        `${BASE}/notificationChannels`,
        { filter: 'type="email"', pageSize: 500, pageToken: undefined },
      ],
      [
        'GET',
        `${BASE}/notificationChannels`,
        { filter: 'type="email"', pageSize: 500, pageToken: 't' },
      ],
    ]);
  });

  it('creates in the project and deletes without force; a channel already gone is fine', async () => {
    const { client, requests } = setup([
      { name: 'projects/demo-project-001/notificationChannels/1' },
      new GcpCoreError('NOT_FOUND', 'gone'),
    ]);
    await client.create('demo-project-001', { type: 'email' });
    await client.delete('projects/demo-project-001/notificationChannels/1');
    expect(requests.map(r => [r.method, r.url, r.query])).toEqual([
      ['POST', `${BASE}/notificationChannels`, undefined],
      ['DELETE', `${BASE}/notificationChannels/1`, undefined],
    ]);
  });

  it('refuses a name that is not a channel', async () => {
    const { client, requests } = setup([]);
    await expect(
      client.delete('projects/demo-project-001/alertPolicies/1'),
    ).rejects.toThrow('not a notification channel name');
    expect(requests).toEqual([]);
  });
});
