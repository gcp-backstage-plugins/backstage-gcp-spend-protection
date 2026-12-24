import {
  checkAlertContacts,
  mergeBudgetChannels,
  referencedChannelId,
} from './contacts';

const DOMAINS = ['example.com', 'team.example.org'];

describe('checkAlertContacts', () => {
  it('normalises and deduplicates accepted addresses', () => {
    expect(
      checkAlertContacts(
        [' Ana@Example.COM ', 'ana@example.com', 'b@team.example.org'],
        DOMAINS,
      ),
    ).toEqual({
      ok: true,
      addresses: ['ana@example.com', 'b@team.example.org'],
    });
  });

  it('refuses a malformed address and names its position, not its value', () => {
    expect(checkAlertContacts(['a@example.com', 'nope'], DOMAINS)).toEqual({
      ok: false,
      reason: 'invalid_address',
      index: 1,
    });
  });

  it.each([
    ['another domain', 'a@other.test'],
    ['a subdomain of an accepted domain', 'a@sub.example.com'],
    ['a domain that only ends like an accepted one', 'a@badteam.example.org'],
  ])('refuses %s', (_, address) => {
    expect(checkAlertContacts([address], DOMAINS)).toEqual({
      ok: false,
      reason: 'domain_not_accepted',
      index: 0,
    });
  });

  it('accepts nothing while no domain is configured', () => {
    expect(checkAlertContacts(['a@example.com'], [])).toMatchObject({
      ok: false,
      reason: 'domain_not_accepted',
    });
    expect(checkAlertContacts([], [])).toEqual({ ok: true, addresses: [] });
  });

  it('counts the channels the plugin did not add towards the 5 of a budget', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `u${i}@example.com`);
    expect(checkAlertContacts(many(5), DOMAINS).ok).toBe(true);
    expect(checkAlertContacts(many(6), DOMAINS)).toEqual({
      ok: false,
      reason: 'too_many',
    });
    expect(checkAlertContacts(many(3), DOMAINS, 3)).toEqual({
      ok: false,
      reason: 'too_many',
    });
    expect(checkAlertContacts([], DOMAINS, 5).ok).toBe(true);
  });
});

describe('mergeBudgetChannels', () => {
  it('compares by channel id: the budget may name the project by number', () => {
    const read = 'projects/env-b/notificationChannels/a';
    const written = 'projects/env-a/notificationChannels/a';
    expect(
      mergeBudgetChannels({
        current: [read],
        linked: [written],
        desired: [written],
      }),
    ).toEqual({
      channels: [read],
      linkedAhead: [read],
      linkedAfter: [read],
      foreign: 0,
    });
    expect(
      mergeBudgetChannels({
        current: [read],
        linked: [written],
        desired: [],
      }).channels,
    ).toEqual([]);
  });

  it('keeps the channels the plugin did not add, adds the wanted ones', () => {
    expect(
      mergeBudgetChannels({ current: ['x'], linked: [], desired: ['a'] }),
    ).toEqual({
      channels: ['x', 'a'],
      linkedAhead: ['a'],
      linkedAfter: ['a'],
      foreign: 1,
    });
  });

  it('removes only what the plugin added and no contact wants any more', () => {
    expect(
      mergeBudgetChannels({
        current: ['x', 'a', 'b'],
        linked: ['a', 'b'],
        desired: ['b'],
      }),
    ).toEqual({
      channels: ['x', 'b'],
      linkedAhead: ['a', 'b'],
      linkedAfter: ['b'],
      foreign: 1,
    });
  });

  it('never takes over a wanted channel that someone else had linked', () => {
    const first = mergeBudgetChannels({
      current: ['x'],
      linked: [],
      desired: ['x'],
    });
    expect(first).toMatchObject({ channels: ['x'], linkedAfter: [] });
    expect(
      mergeBudgetChannels({
        current: first.channels,
        linked: first.linkedAfter,
        desired: [],
      }).channels,
    ).toEqual(['x']);
  });
});

describe('referencedChannelId (#100)', () => {
  const name = 'projects/demo-project-006/notificationChannels/123';
  it('takes a channel name of the channel project, by id or number', () => {
    expect(referencedChannelId(` ${name} `, 'demo-project-006')).toBe('123');
    expect(
      referencedChannelId(
        `projects/${'4'.repeat(12)}/notificationChannels/123`,
        'demo-project-006',
      ),
    ).toBe('123');
  });
  it.each([
    'projects/demo-project-001/notificationChannels/123',
    '123',
    `${name}/x`,
    'team@example.com',
  ])('refuses %s', value => {
    expect(referencedChannelId(value, 'demo-project-006')).toBeUndefined();
  });
});
