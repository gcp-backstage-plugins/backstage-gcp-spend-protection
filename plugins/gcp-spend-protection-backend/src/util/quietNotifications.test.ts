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
  ])('removes the addresses of %s', text => {
    expect(noAddress(text)).not.toContain('@');
    expect(noAddress(text)).toContain('<address>');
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
