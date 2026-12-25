/**
 * The Cloud Monitoring channels of the alert contacts (issue #95), used by the budget-sync job only (one instance at a
 * time). One channel per address in the configured project.
 *
 * Ownership: a channel is this installation's only when its id is recorded in the database (`ChannelStore`, written
 * before the create call) and its `userLabels.installation` is this installation's label (keyed by a secret of the
 * database and `backend.baseUrl`, so a copy of the database served elsewhere owns nothing). Only such a channel is
 * ever deleted; no channel is ever changed. A channel whose create answer was lost is recorded when found again with the
 * installation label and the request label of a recorded intent. In doubt a channel is kept and reported. A channel is
 * recognised by its record, never by the address read back: the API reference says `labels` may be only partially
 * populated on retrieval. Every create and delete goes through `shadowWrite()`.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  GcpCoreError,
  normalizeEmail,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  checkAlertContacts,
  notificationChannelId,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type { ChannelRecord, ChannelStore } from '../store/ChannelStore';
import type { AlertContacts, ContactState } from '../store/ContactsStore';
import { errorSummary } from '../util/errorSummary';
import { shadowWriteKeepingWrites } from '../util/shadowWriteKeepingWrites';
import type { BudgetsClient } from './budgetsClient';
import type {
  NotificationChannel,
  NotificationChannelsClient,
} from './notificationChannelsClient';

/** `userLabels` of every channel the plugin creates (lowercase letters, numerals, `_` and `-`: API reference). */
export const CHANNEL_USER_LABELS = { managed_by: 'gcp-spend-protection' };

/** A refused deletion (an alerting policy uses the channel) is asked again after this delay. */
const REFUSED_RETRY_MS = 24 * 3_600_000;

export interface Installation {
  /** `userLabels.installation`. */
  label: string;
  addressHash(address: string): string;
}

export function installationOf(secret: string, baseUrl: string): Installation {
  const hmac = (text: string) =>
    createHmac('sha256', secret).update(text).digest('hex');
  return {
    label: hmac(`installation\n${baseUrl}`).slice(0, 32),
    addressHash: address => hmac(`address\n${address}`),
  };
}

export interface ChannelWriteContext {
  channels: NotificationChannelsClient;
  records: ChannelStore;
  installation: Installation;
  project: string;
  shadow: boolean;
  logger: LoggerService;
  audit: AuditLog;
  actor: string;
  now(): Date;
  onAuditFailure(): void;
}

const addressOf = (c: NotificationChannel) =>
  normalizeEmail(c.labels?.email_address ?? '');
const byName = (a: NotificationChannel, b: NotificationChannel) =>
  a.name!.localeCompare(b.name!);
const idOf = (c: NotificationChannel) => notificationChannelId(c.name!);
const isManaged = (c: NotificationChannel) =>
  c.userLabels?.managed_by === CHANNEL_USER_LABELS.managed_by;

export const channelStateOf = (c: NotificationChannel): ContactState => {
  if (c.enabled === false) return 'DISABLED';
  if (c.verificationStatus === 'UNVERIFIED') return 'UNVERIFIED';
  return c.verificationStatus === 'VERIFIED' ? 'VERIFIED' : 'ACTIVE';
};

/** Whether Monitoring says alerts sent to a channel in this state arrive. */
export const isWorkingState = (state: ContactState | undefined) =>
  state === 'ACTIVE' || state === 'VERIFIED';

/**
 * Why an existing channel may not be referred to: the plugin's own channels stand for typed addresses, and every address
 * the plugin links is of an accepted domain (one that cannot be read is not).
 */
export function referenceRefusal(
  channel: NotificationChannel,
  allowedDomains: readonly string[],
): 'managed_channel' | 'domain_not_accepted' | undefined {
  if (isManaged(channel)) return 'managed_channel';
  return checkAlertContacts([addressOf(channel)], allowedDomains).ok
    ? undefined
    : 'domain_not_accepted';
}

/** The referred channels of a project as Monitoring has them now: found by channel id, only read. */
export async function readReferencedChannels(
  ctx: ChannelWriteContext,
  refs: readonly string[],
  allowedDomains: readonly string[],
) {
  const names: string[] = [];
  const working: string[] = [];
  const states: Record<string, ContactState> = {};
  if (refs.length === 0) return { names, working, states, unusable: 0 };
  const byId = new Map(
    (await ctx.channels.listEmail(ctx.project)).map(c => [idOf(c), c]),
  );
  for (const ref of refs) {
    const channel = byId.get(notificationChannelId(ref));
    if (!channel) states[ref] = 'MISSING';
    else if (referenceRefusal(channel, allowedDomains)) {
      states[ref] = 'NOT_ACCEPTED';
    } else {
      states[ref] = channelStateOf(channel);
      names.push(channel.name!);
      if (isWorkingState(states[ref])) working.push(channel.name!);
    }
  }
  return { names, working, states, unusable: refs.length - names.length };
}

/** A provider message may quote the address it was sent: none goes to the status, the audit or the logs. */
async function withoutAddresses<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (!(e instanceof GcpCoreError)) throw e;
    throw new GcpCoreError(
      e.code,
      e.message.replace(/[^\s"'<>]+@[^\s"'<>]+/g, '<address>'),
    );
  }
}

/** The channels of the project with what is recorded of them; lost create answers are recorded first. */
async function readChannels(ctx: ChannelWriteContext) {
  const all = await ctx.channels.listEmail(ctx.project);
  const mine = (c: NotificationChannel) =>
    c.userLabels?.installation === ctx.installation.label;
  let records = await ctx.records.list(ctx.project);
  const recorded = new Set(records.map(r => r.channelId));
  let found = false;
  for (const channel of all) {
    if (!mine(channel) || recorded.has(idOf(channel))) continue;
    const intent = records.find(r => r.request === channel.userLabels?.request);
    if (!intent) continue;
    await ctx.records.record(
      ctx.project,
      intent.request,
      intent.addressHash,
      idOf(channel),
    );
    found = true;
  }
  if (found) records = await ctx.records.list(ctx.project);
  const byId = new Map<string, ChannelRecord>(
    records.filter(r => r.channelId).map(r => [r.channelId!, r]),
  );
  const recordOf = (c: NotificationChannel) => byId.get(idOf(c));
  return {
    all,
    records,
    recordOf,
    mine,
    owned: (c: NotificationChannel) => !!recordOf(c) && mine(c),
  };
}

type Channels = Awaited<ReturnType<typeof readChannels>>;

/**
 * The channel of an address: this installation's working one, else a working one that reads that address and belongs
 * to no other installation, else this installation's own that does not work (reported, never changed).
 */
function pick(
  channels: Channels,
  address: string,
  hash: string,
): NotificationChannel | undefined {
  const sorted = [...channels.all].sort(byName);
  const own = sorted.filter(
    c => channels.owned(c) && channels.recordOf(c)!.addressHash === hash,
  );
  const readable = sorted.filter(
    c => addressOf(c) === address && (!isManaged(c) || channels.mine(c)),
  );
  const works = (c: NotificationChannel) =>
    c.enabled !== false && c.verificationStatus !== 'UNVERIFIED';
  return own.find(works) ?? readable.find(works) ?? own[0];
}

async function createChannel(
  ctx: ChannelWriteContext,
  address: string,
  records: ChannelRecord[],
): Promise<NotificationChannel | undefined> {
  const hash = ctx.installation.addressHash(address);
  // An unanswered create of this address keeps its request label, so whichever attempt succeeded is found again.
  let request = records.find(
    r => r.addressHash === hash && !r.channelId,
  )?.request;
  if (!request) {
    request = randomBytes(16).toString('hex');
    await ctx.records.intend(ctx.project, request, hash);
  }
  const userLabels = {
    ...CHANNEL_USER_LABELS,
    installation: ctx.installation.label,
    request,
  };
  const result = await shadowWriteKeepingWrites({
    onAuditFailure: ctx.onAuditFailure,
    shadowMode: ctx.shadow,
    logger: ctx.logger,
    action: 'alert_channel.create',
    target: ctx.project,
    actor: ctx.actor,
    audit: ctx.audit,
    write: () =>
      withoutAddresses(() =>
        ctx.channels.create(ctx.project, {
          type: 'email',
          displayName: 'gcp-spend-protection alert contact',
          labels: { email_address: address },
          userLabels,
          enabled: true,
        }),
      ),
  });
  if (!result.executed) return undefined;
  await ctx.records.record(ctx.project, request, hash, idOf(result.result));
  return result.result;
}

export async function ensureContactChannels(
  ctx: ChannelWriteContext,
  addresses: string[],
): Promise<{
  names: string[];
  working: string[];
  states: Record<string, ContactState>;
}> {
  const names: string[] = [];
  const working: string[] = [];
  const states: Record<string, ContactState> = {};
  if (addresses.length === 0) return { names, working, states };
  const channels = await readChannels(ctx);
  for (const address of addresses) {
    const channel =
      pick(channels, address, ctx.installation.addressHash(address)) ??
      (await createChannel(ctx, address, channels.records));
    if (!channel) continue;
    names.push(channel.name!);
    states[address] = channelStateOf(channel);
    if (isWorkingState(states[address])) working.push(channel.name!);
  }
  return { names, working, states };
}

/**
 * Which channels a project's recipients stand on as Monitoring has them now, and which channels work. Writes nothing to
 * Google.
 */
export async function viewRecipientChannels(
  ctx: ChannelWriteContext,
  allowedDomains: readonly string[],
) {
  const channels = await readChannels(ctx);
  const byId = new Map(channels.all.map(c => [idOf(c), c]));
  return {
    /** Every e-mail channel of the channel project: another one cannot be seen. */
    all: new Set(byId.keys()),
    working: new Set(
      channels.all.filter(c => isWorkingState(channelStateOf(c))).map(idOf),
    ),
    /** `absent`: a recipient that no channel which may be linked stands for. */
    wanted(emails: readonly string[], refs: readonly string[]) {
      const found = [
        ...emails
          .filter(e => checkAlertContacts([e], allowedDomains).ok)
          .map(e => pick(channels, e, ctx.installation.addressHash(e))),
        ...refs.map(ref => {
          const channel = byId.get(notificationChannelId(ref));
          return channel && !referenceRefusal(channel, allowedDomains)
            ? channel
            : undefined;
        }),
      ];
      return {
        ids: found.flatMap(c => (c ? [idOf(c)] : [])),
        absent: found.some(c => !c),
      };
    },
  };
}

/**
 * Deletes this installation's channels that nothing uses: not on a budget the plugin linked, not the channel of an
 * address a project still lists (a second channel of an address is removed once another one is linked), and named by no
 * budget of the billing accounts. A listing that fails deletes nothing; Monitoring itself refuses a channel an alerting
 * policy uses. A plugin channel that is this installation's by only one of its record and its label is kept and
 * reported.
 */
export async function removeUnusedChannels(
  ctx: ChannelWriteContext,
  input: {
    contacts: AlertContacts[];
    budgets: BudgetsClient;
    billingAccountIds: string[];
  },
): Promise<{ removed: number; kept: number }> {
  if (ctx.shadow || input.billingAccountIds.length === 0) {
    return { removed: 0, kept: 0 };
  }
  const linked = new Set(
    input.contacts.flatMap(c => c.linkedChannels).map(notificationChannelId),
  );
  const wanted = new Set(
    input.contacts.flatMap(c => c.emails).map(ctx.installation.addressHash),
  );
  const channels = await readChannels(ctx);
  const { all, recordOf, owned, mine } = channels;
  const doubtful = all.filter(c => isManaged(c) && mine(c) !== !!recordOf(c));
  if (doubtful.length) {
    ctx.logger.warn(
      `notification channels kept, not proven to be created by this installation (restored database, or backend.baseUrl changed): ${doubtful
        .map(c => c.name)
        .join(', ')}`,
    );
  }
  const kept = doubtful.length;
  const served = new Set(
    all
      .filter(c => linked.has(idOf(c)))
      .map(
        c =>
          recordOf(c)?.addressHash ??
          ctx.installation.addressHash(addressOf(c)),
      ),
  );
  const since = ctx.now().getTime() - REFUSED_RETRY_MS;
  let candidates = all.filter(c => {
    if (!owned(c) || linked.has(idOf(c))) return false;
    const { addressHash, deleteRefusedAt } = recordOf(c)!;
    if (deleteRefusedAt && deleteRefusedAt.getTime() > since) return false;
    return !wanted.has(addressHash) || served.has(addressHash);
  });
  if (candidates.length === 0) return { removed: 0, kept };
  const used = new Set<string>();
  for (const account of input.billingAccountIds) {
    for (const budget of await input.budgets.listAll(account)) {
      for (const name of budget.notificationsRule
        ?.monitoringNotificationChannels ?? []) {
        used.add(notificationChannelId(name));
      }
    }
  }
  candidates = candidates.filter(c => !used.has(idOf(c)));
  let removed = 0;
  for (const channel of candidates) {
    try {
      const result = await shadowWriteKeepingWrites({
        onAuditFailure: ctx.onAuditFailure,
        shadowMode: ctx.shadow,
        logger: ctx.logger,
        action: 'alert_channel.delete',
        target: channel.name!,
        actor: ctx.actor,
        audit: ctx.audit,
        write: () => withoutAddresses(() => ctx.channels.delete(channel.name!)),
      });
      if (result.executed) {
        removed++;
        await ctx.records.forget(ctx.project, idOf(channel));
      }
    } catch (e) {
      await ctx.records.deleteRefused(ctx.project, idOf(channel), ctx.now());
      ctx.logger.warn(
        `unused notification channel ${
          channel.name
        } not deleted (an alerting policy may use it): ${errorSummary(e)}`,
      );
    }
  }
  return { removed, kept };
}
