import { errorSummary } from './errorSummary';
import { noAddress } from './noAddress';
import { quietNotifications } from './quietNotifications';

const MESSAGE = {
  to: ['a@example.com'],
  subject: 's',
  text: 't',
  topic: 'spend.request',
  severity: 'normal' as const,
};

describe('no address in what is logged', () => {
  it.each([
    'to a@example.com',
    '<a.b+c@sub.example.com>: refused',
    'to=a@example.com,b@example.com',
    'user@localhost unknown',
    'o’brien@example.com',
    "o'brien@example.com",
    '"owner"@example.com',
    '<"an owner"@example.com>',
    '/users/owner%40example.com/inbox',
    'to=owner%40sub.example.com&x=1',
  ])('removes the addresses of %s', text => {
    expect(noAddress(text)).not.toContain('@');
    expect(noAddress(text)).toContain('<address>');
  });

  it.each([
    '"owner"@example.com',
    "o'brien@example.com",
    'owner%40example.com',
    'owner%2540example.com',
    'owner%252540example.com',
    'owner%25252525252540example.com',
    'owner＠example.com',
  ])('leaves nothing of %s', address => {
    expect(noAddress(`550 ${address} refused`)).toBe('550 <address> refused');
  });

  it('leaves a percent sign that is no address', () => {
    expect(noAddress('100%40 and %40backstage/core')).toBe(
      '100%40 and %40backstage/core',
    );
  });

  it('leaves the rest of the text', () => {
    expect(noAddress('550 refused a@example.com (quota)')).toBe(
      '550 refused <address> (quota)',
    );
  });

  it('cleans what the provider answers or throws, for every mail', async () => {
    const answered = await quietNotifications({
      id: 'p',
      send: async () => ({
        status: 'failed' as const,
        error: '550 a@example.com',
      }),
    } as any).send(MESSAGE as any);
    expect(answered).toEqual({ status: 'failed', error: '550 <address>' });
    const thrown = quietNotifications({
      id: 'p',
      send: async () => {
        throw new Error('550 a@example.com');
      },
    } as any).send(MESSAGE as any);
    await expect(thrown).rejects.toThrow('550 <address>');
  });

  it('cleans an error summary', () => {
    const e = Object.assign(new Error('no box a@example.com'), {
      code: 'UPSTREAM_ERROR',
    });
    expect(errorSummary(e)).not.toContain('@');
  });
});
