/**
 * The `webhook` enforcement provider (ADR 0003): a signed HTTPS POST to the one endpoint the operator configured. The
 * contract is described in HOW_TO_INTEGRATE.md › Hard caps. The plugin connects only to a host of `allowedHosts`, only
 * to a public address (checked on the address actually connected to, so a name cannot change between the check and
 * the call), never follows a redirect, never goes through an HTTP proxy, gives up after `timeoutSeconds` and reads at
 * most 64 KiB. Neither the secrets nor the receiver's text reach a log.
 */
import { redactText } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type {
  EnforceCapResult,
  GcpSpendEnforcementProvider,
  PreCapState,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import { createHmac } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP, LookupFunction } from 'node:net';

const MAX_ANSWER_BYTES = 64 * 1024;
export const MAX_PRE_STATE_BYTES = 16 * 1024;
const MAX_ACTIONS = 20;
/** Answers that say the receiver refused the request: nothing was done. */
const REFUSALS = new Set([400, 401, 403, 404, 405, 410, 413, 415, 422]);

// The special-purpose address registries of IANA (RFC 6890). IPv6: only global unicast 2000::/3 is accepted.
const v4Special = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  v4Special.addSubnet(net, bits, 'ipv4');
}
const v6Global = new BlockList();
v6Global.addSubnet('2000::', 3, 'ipv6');
const v6Special = new BlockList();
for (const [net, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  v6Special.addSubnet(net, bits, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !v4Special.check(address, 'ipv4');
    case 6:
      return (
        v6Global.check(address, 'ipv6') && !v6Special.check(address, 'ipv6')
      );
    default:
      return false;
  }
}

export interface WebhookProviderOptions {
  url?: string;
  allowedHosts?: string[];
  signingSecret?: string;
  bearerToken?: string;
  timeoutSeconds?: number;
  /** Tests only: name resolution, the address rule and the certificate authority. */
  resolve?: (
    host: string,
  ) => Promise<Array<{ address: string; family: number }>>;
  isAllowedAddress?: (address: string) => boolean;
  ca?: string;
  now?: () => Date;
}

class NotPublic extends Error {}

type Answer =
  | { kind: 'answer'; status: number; body: string; tooLarge: boolean }
  | { kind: 'error'; message: string; nothingSent: boolean };

const configurationProblem = (
  o: WebhookProviderOptions,
): string | undefined => {
  if (!o.url) return 'webhook.url is not set';
  let url: URL;
  try {
    url = new URL(o.url);
  } catch {
    return 'webhook.url is not a URL';
  }
  if (url.protocol !== 'https:') return 'webhook.url is not https';
  if (url.username || url.password) return 'webhook.url holds credentials';
  if (!o.allowedHosts?.includes(url.hostname)) {
    return 'the host of webhook.url is not in webhook.allowedHosts';
  }
  if (!o.signingSecret) return 'webhook.signingSecret is not set';
  return undefined;
};

export function createWebhookProvider(
  options: WebhookProviderOptions,
): GcpSpendEnforcementProvider & { problem?: string } {
  const problem = configurationProblem(options);
  const isAllowed = options.isAllowedAddress ?? isPublicAddress;
  const resolve =
    options.resolve ??
    ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
  const now = options.now ?? (() => new Date());
  // An agent of its own: no global proxy agent may take the connection, which would skip the address rule.
  const agent = new https.Agent({ keepAlive: false });

  // Runs when the socket connects: what is checked is what is connected to.
  const lookup: LookupFunction = (host, lookupOptions, callback) => {
    resolve(host).then(
      addresses => {
        if (!addresses.length || !addresses.every(a => isAllowed(a.address))) {
          callback(new NotPublic(), '', 0);
        } else if (lookupOptions.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      () => callback(new Error('name not resolved'), '', 0),
    );
  };

  function post(
    body: string,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<Answer> {
    const url = new URL(options.url!);
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    const notPublic = {
      kind: 'error',
      message: 'webhook host resolves to an address that is not public',
      nothingSent: true,
    } as const;
    // An address written in the URL is not looked up.
    if (isIP(literal) && !isAllowed(literal)) return Promise.resolve(notPublic);
    const timestamp = now().toISOString();
    const signature = createHmac('sha256', options.signingSecret!)
      .update(`${timestamp}.${body}`)
      .digest('hex');
    return new Promise(done => {
      let connected = false;
      const deadline: { timer?: NodeJS.Timeout } = {};
      const finish = (answer: Answer) => {
        clearTimeout(deadline.timer);
        done(answer);
      };
      const failed = (message: string) =>
        finish({ kind: 'error', message, nothingSent: !connected });
      const request = https.request(
        url,
        {
          method: 'POST',
          agent,
          lookup,
          ca: options.ca,
          signal,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'idempotency-key': idempotencyKey,
            'x-spend-timestamp': timestamp,
            'x-spend-signature': `sha256=${signature}`,
            ...(options.bearerToken
              ? { authorization: `Bearer ${options.bearerToken}` }
              : {}),
          },
        },
        response => {
          const chunks: Buffer[] = [];
          let size = 0;
          const status = response.statusCode ?? 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size <= MAX_ANSWER_BYTES) {
              chunks.push(chunk);
              return;
            }
            finish({ kind: 'answer', status, body: '', tooLarge: true });
            request.destroy();
          });
          response.on('end', () =>
            finish({
              kind: 'answer',
              status,
              body: Buffer.concat(chunks).toString('utf8'),
              tooLarge: false,
            }),
          );
          response.on('error', () => failed('webhook answer was cut'));
        },
      );
      request.on('socket', socket =>
        socket.once('secureConnect', () => {
          connected = true;
        }),
      );
      request.on('error', e =>
        e instanceof NotPublic
          ? finish(notPublic)
          : failed('webhook could not be reached'),
      );
      deadline.timer = setTimeout(() => {
        failed('webhook did not answer in time');
        request.destroy();
      }, (options.timeoutSeconds ?? 10) * 1000);
      request.end(body);
    });
  }

  /** `ok`: 200, 201 or 204 with a readable size. 202 is not: accepted is not done. */
  async function call(
    action: 'enforce' | 'lift',
    capId: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; actions: string[]; state?: PreCapState }
    | { ok: false; error: string; nothingApplied: boolean }
  > {
    if (problem) return { ok: false, error: problem, nothingApplied: true };
    const answer = await post(
      JSON.stringify({ version: 1, action, capId, ...payload }),
      `${capId}:${action}`,
      signal,
    );
    if (answer.kind === 'error') {
      return {
        ok: false,
        error: answer.message,
        nothingApplied: answer.nothingSent,
      };
    }
    const { status } = answer;
    if (![200, 201, 204].includes(status)) {
      return {
        ok: false,
        error: `webhook answered ${status}`,
        nothingApplied: REFUSALS.has(status),
      };
    }
    if (answer.tooLarge) {
      return {
        ok: false,
        error: 'webhook answer is too large',
        nothingApplied: false,
      };
    }
    let parsed: { actions?: unknown; state?: unknown } = {};
    try {
      parsed = JSON.parse(answer.body) ?? {};
    } catch {
      // Accepted: the body is optional, and one that is not JSON says nothing more.
    }
    const actions = (Array.isArray(parsed.actions) ? parsed.actions : [])
      .filter((a): a is string => typeof a === 'string')
      .slice(0, MAX_ACTIONS)
      .map(redactText);
    return {
      ok: true,
      actions,
      ...(parsed.state === undefined
        ? {}
        : { state: parsed.state as PreCapState }),
    };
  }

  return {
    id: 'webhook',
    reversible: true,
    problem,
    async enforceCap({
      capId,
      dryRun: _,
      signal,
      ...cap
    }): Promise<EnforceCapResult> {
      const r = await call('enforce', capId, cap, signal);
      return r.ok
        ? {
            status: 'enforced',
            actions: r.actions,
            ...(r.state === undefined ? {} : { preState: r.state }),
          }
        : {
            status: 'failed',
            actions: [],
            error: r.error,
            nothingApplied: r.nothingApplied,
          };
    },
    async liftCap(projectId, actorEmail, { capId, preState, signal }) {
      const r = await call(
        'lift',
        capId,
        {
          projectId,
          actor: actorEmail,
          ...(preState === undefined ? {} : { state: preState }),
        },
        signal,
      );
      return r.ok
        ? { status: 'lifted', actions: r.actions }
        : { status: 'failed', actions: [], error: r.error };
    },
  };
}
