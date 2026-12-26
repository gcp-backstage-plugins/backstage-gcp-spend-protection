/**
 * The `webhook` provider over real HTTPS: a local server with a certificate made for the test. Only the tests that
 * exercise the transport let it reach this machine; the address rule is tested with the real one.
 */
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWebhookProvider, isPublicAddress } from './webhookProvider';

const SECRET = 'unit-test-signing-key-0123456789abcdef';
const HOST = 'hooks.example.test';

const ctx = {
  capId: 'cap-1',
  projectId: 'demo-project-001',
  periodKey: '2026-11',
  monthlyThreshold: 100,
  hardCapMarginPct: 20,
  capAmount: 120,
  currentSpend: 130,
  currency: 'EUR',
  triggerReason: 'billing export',
  dryRun: false,
  signal: new AbortController().signal,
};

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '64:ff9b::a9fe:a9fe',
    '2002:7f00:1::1',
    '2001::1',
    '2001:db8::1',
    'not-an-address',
  ])('refuses %s', address => expect(isPublicAddress(address)).toBe(false));

  it.each(['8.8.8.8', '93.184.215.14', '2606:4700:4700::1111'])(
    'accepts %s',
    address => expect(isPublicAddress(address)).toBe(true),
  );
});

describe('webhook provider', () => {
  let dir: string;
  let server: https.Server;
  let port: number;
  let ca: string;
  let requests: Array<{ headers: Record<string, any>; body: string }>;
  let answer: (res: import('node:http').ServerResponse) => void;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'spend-webhook-'));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        `/CN=${HOST}`,
        '-addext',
        `subjectAltName=DNS:${HOST}`,
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
      ],
      { cwd: dir, stdio: 'ignore' },
    );
    ca = readFileSync(path.join(dir, 'cert.pem'), 'utf8');
    server = https.createServer(
      { key: readFileSync(path.join(dir, 'key.pem')), cert: ca },
      (req, res) => {
        let body = '';
        req.on('data', c => {
          body += c;
        });
        req.on('end', () => {
          requests.push({ headers: req.headers, body });
          answer(res);
        });
      },
    );
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    requests = [];
    answer = res => res.writeHead(200).end();
  });

  const resolveHere = async () => [{ address: '127.0.0.1', family: 4 }];
  const provider = (
    over: Partial<Parameters<typeof createWebhookProvider>[0]> = {},
  ) =>
    createWebhookProvider({
      url: `https://${HOST}:${port}/spend-cap`,
      allowedHosts: [HOST],
      signingSecret: SECRET,
      timeoutSeconds: 2,
      resolve: resolveHere,
      isAllowedAddress: () => true,
      ca,
      now: () => new Date('2026-11-16T12:00:00Z'),
      ...over,
    });

  it('posts a signed request and keeps the state the receiver answers', async () => {
    answer = res =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ actions: ['stopped 2'], state: { vms: ['a'] } }));
    const p = provider({ bearerToken: 'test-bearer' });
    await expect(p.enforceCap(ctx)).resolves.toEqual({
      status: 'enforced',
      actions: ['stopped 2'],
      preState: { vms: ['a'] },
    });
    const [{ headers, body }] = requests;
    expect(JSON.parse(body)).toMatchObject({
      version: 1,
      action: 'enforce',
      capId: 'cap-1',
      projectId: 'demo-project-001',
      currentSpend: 130,
      capAmount: 120,
    });
    const timestamp = headers['x-spend-timestamp'];
    expect(headers['x-spend-signature']).toBe(
      // test: SECRET is the made-up key of this file
      // nosemgrep: javascript.lang.security.audit.hardcoded-hmac-key.hardcoded-hmac-key
      `sha256=${createHmac('sha256', SECRET)
        .update(`${timestamp}.${body}`)
        .digest('hex')}`,
    );
    expect(headers['idempotency-key']).toBe('cap-1:enforce');
    expect(headers.authorization).toBe('Bearer test-bearer');
    expect(body).not.toContain(SECRET);
  });

  it('sends the stored state back on lift', async () => {
    await expect(
      provider().liftCap('demo-project-001', 'admin@example.com', {
        capId: 'cap-1',
        preState: { vms: ['a'] },
        signal: ctx.signal,
      }),
    ).resolves.toEqual({ status: 'lifted', actions: [] });
    expect(JSON.parse(requests[0].body)).toEqual({
      version: 1,
      action: 'lift',
      capId: 'cap-1',
      projectId: 'demo-project-001',
      actor: 'admin@example.com',
      state: { vms: ['a'] },
    });
    expect(requests[0].headers['idempotency-key']).toBe('cap-1:lift');
  });

  it.each([
    [202, false],
    [500, false],
    [409, false],
    [429, false],
    [302, false],
    [400, true],
    [403, true],
    [404, true],
  ])('reads %s as not enforced (nothing applied: %s)', async (status, sure) => {
    answer = res =>
      res.writeHead(status, { location: 'https://127.0.0.1/' }).end('nope');
    const result = await provider().enforceCap(ctx);
    expect(result).toMatchObject({
      status: 'failed',
      nothingApplied: sure,
      error: `webhook answered ${status}`,
    });
    // A redirect is never followed.
    expect(requests).toHaveLength(1);
  });

  it('gives up after its timeout, not knowing what the receiver did', async () => {
    answer = () => {};
    const result = await provider({ timeoutSeconds: 0.2 }).enforceCap(ctx);
    expect(result).toMatchObject({
      status: 'failed',
      nothingApplied: false,
      error: 'webhook did not answer in time',
    });
  });

  it('gives up when the plugin signals its deadline, not knowing what the receiver did', async () => {
    answer = () => {};
    const abort = new AbortController();
    const call = provider({ timeoutSeconds: 30 }).enforceCap({
      ...ctx,
      signal: abort.signal,
    });
    while (!requests.length) await new Promise(r => setTimeout(r, 10));
    abort.abort();
    await expect(call).resolves.toMatchObject({
      status: 'failed',
      nothingApplied: false,
    });
  });

  it('reads at most 64 KiB of an answer, and not at all when it is larger', async () => {
    answer = res => res.writeHead(200).end('x'.repeat(70_000));
    const result = await provider().enforceCap(ctx);
    expect(result).toMatchObject({
      status: 'failed',
      nothingApplied: false,
      error: 'webhook answer is too large',
    });
  });

  it('accepts a 2xx answer that is not JSON, keeping no state', async () => {
    answer = res => res.writeHead(200).end('OK');
    await expect(provider().enforceCap(ctx)).resolves.toEqual({
      status: 'enforced',
      actions: [],
    });
  });

  it('never connects to an internal address, whatever the name resolves to', async () => {
    const result = await provider({
      isAllowedAddress: undefined,
      resolve: async () => [
        { address: '93.184.215.14', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    }).enforceCap(ctx);
    expect(result).toMatchObject({
      status: 'failed',
      nothingApplied: true,
      error: 'webhook host resolves to an address that is not public',
    });
    expect(requests).toHaveLength(0);
  });

  it.each(['127.0.0.1', '[::1]', '169.254.169.254'])(
    'never connects to the address %s written in the url',
    async host => {
      const result = await provider({
        url: `https://${host}/hook`,
        allowedHosts: [new URL(`https://${host}`).hostname],
        isAllowedAddress: undefined,
      }).enforceCap(ctx);
      expect(result).toMatchObject({
        status: 'failed',
        nothingApplied: true,
        error: 'webhook host resolves to an address that is not public',
      });
    },
  );

  it('checks the certificate', async () => {
    const result = await provider({ ca: undefined }).enforceCap(ctx);
    expect(result).toMatchObject({ status: 'failed', nothingApplied: true });
    expect(requests).toHaveLength(0);
  });

  it.each([
    ['no url', { url: undefined }],
    ['no allowed host', { allowedHosts: [] }],
    ['another host', { allowedHosts: ['other.example.test'] }],
    ['no signing secret', { signingSecret: undefined }],
    ['http', { url: `http://${HOST}/hook` }],
    ['credentials in the url', { url: `https://user:pw@${HOST}/hook` }],
  ])('is not ready, and sends nothing, with %s', async (_name, over) => {
    const p = provider(over);
    expect(p.problem).toEqual(expect.any(String));
    expect(p.problem).not.toContain('pw');
    const result = await p.enforceCap(ctx);
    expect(result).toMatchObject({ status: 'failed', nothingApplied: true });
    expect(requests).toHaveLength(0);
  });
});
