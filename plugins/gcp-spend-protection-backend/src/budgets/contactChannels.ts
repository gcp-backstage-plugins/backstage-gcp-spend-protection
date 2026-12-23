/**
 * The Cloud Monitoring channels of the alert contacts (issue #95), used by the budget-sync job only (one instance at a
 * time). One channel per address in the configured project, found again by listing before any create, so a lost
 * answer makes no second one. Only a channel carrying the plugin's `userLabels` is ever deleted; none is ever changed.
 * Every create and delete goes through `shadowWrite()`.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import { normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { AlertContacts, ContactState } from '../store/ContactsStore';
import { errorSummary } from '../util/errorSummary';
import { shadowWriteKeepingWrites } from '../util/shadowWriteKeepingWrites';
import type { BudgetsClient } from './budgetsClient';
import type {
  NotificationChannel,
  NotificationChannelsClient,
} from './notificationChannelsClient';

/** `userLabels` of the channels the plugin created (lowercase letters, numerals, `_` and `-`: API reference). */
export const CHANNEL_USER_LABELS = { managed_by: 'gcp-spend-protection' };

export interface ChannelWriteContext {
  channels: NotificationChannelsClient;
  project: string;
  shadow: boolean;
  logger: LoggerService;
  audit: AuditLog;
  actor: string;
  onAuditFailure(): void;
}

const isOurs = (c: NotificationChannel) =>
  c.userLabels?.managed_by === CHANNEL_USER_LABELS.managed_by;
const addressOf = (c: NotificationChannel) =>
  normalizeEmail(c.labels?.email_address ?? '');
const byName = (a: NotificationChannel, b: NotificationChannel) =>
  a.name!.localeCompare(b.name!);
/** The channel id: the API may name the project by id or by number. */
export const channelId = (name: string) =>
  name.slice(name.lastIndexOf('/') + 1);

const stateOf = (c: NotificationChannel): ContactState => {
  if (c.enabled === false) return 'DISABLED';
  if (c.verificationStatus === 'UNVERIFIED') return 'UNVERIFIED';
  return c.verificationStatus === 'VERIFIED' ? 'VERIFIED' : 'ACTIVE';
};

/**
 * The channel of an address: the plugin's working one, else anyone's working one, else the plugin's own that does not
 * work (reported, never changed). Someone else's channel that does not work is left alone and not used.
 */
function pick(
  candidates: NotificationChannel[],
): NotificationChannel | undefined {
  const sorted = [...candidates].sort(byName);
  const works = (c: NotificationChannel) =>
    c.enabled !== false && c.verificationStatus !== 'UNVERIFIED';
  return (
    sorted.find(c => isOurs(c) && works(c)) ??
    sorted.find(works) ??
    sorted.find(isOurs)
  );
}

export async function ensureContactChannels(
  ctx: ChannelWriteContext,
  addresses: string[],
): Promise<{ names: string[]; states: Record<string, ContactState> }> {
  const names: string[] = [];
  const states: Record<string, ContactState> = {};
  if (addresses.length === 0) return { names, states };
  const existing = await ctx.channels.listEmail(ctx.project);
  for (const address of addresses) {
    let channel = pick(existing.filter(c => addressOf(c) === address));
    if (!channel) {
      const result = await shadowWriteKeepingWrites({
        onAuditFailure: ctx.onAuditFailure,
        shadowMode: ctx.shadow,
        logger: ctx.logger,
        action: 'alert_channel.create',
        target: ctx.project,
        actor: ctx.actor,
        audit: ctx.audit,
        write: () =>
          ctx.channels.create(ctx.project, {
            type: 'email',
            displayName: 'gcp-spend-protection alert contact',
            labels: { email_address: address },
            userLabels: { ...CHANNEL_USER_LABELS },
            enabled: true,
          }),
      });
      if (!result.executed) continue;
      channel = result.result;
    }
    names.push(channel.name!);
    states[address] = stateOf(channel);
  }
  return { names, states };
}

/**
 * Deletes the plugin's channels that nothing uses: not on a budget the plugin linked, not the channel of an address a
 * project still lists (a second channel of an address is removed once another one is linked), and named by no budget of
 * the billing accounts. A listing that fails deletes nothing; Monitoring itself refuses a channel an alerting policy
 * uses. Returns how many were deleted.
 */
export async function removeUnusedChannels(
  ctx: ChannelWriteContext,
  input: {
    contacts: AlertContacts[];
    budgets: BudgetsClient;
    billingAccountIds: string[];
  },
): Promise<number> {
  if (ctx.shadow || input.billingAccountIds.length === 0) return 0;
  const linked = new Set(
    input.contacts.flatMap(c => c.linkedChannels).map(channelId),
  );
  const wanted = new Set(input.contacts.flatMap(c => c.emails));
  const all = await ctx.channels.listEmail(ctx.project);
  const served = new Set(
    all.filter(c => linked.has(channelId(c.name!))).map(addressOf),
  );
  let candidates = all.filter(
    c =>
      isOurs(c) &&
      !linked.has(channelId(c.name!)) &&
      (!wanted.has(addressOf(c)) || served.has(addressOf(c))),
  );
  if (candidates.length === 0) return 0;
  const used = new Set<string>();
  for (const account of input.billingAccountIds) {
    for (const budget of await input.budgets.listAll(account)) {
      for (const name of budget.notificationsRule
        ?.monitoringNotificationChannels ?? []) {
        used.add(channelId(name));
      }
    }
  }
  candidates = candidates.filter(c => !used.has(channelId(c.name!)));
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
        write: () => ctx.channels.delete(channel.name!),
      });
      if (result.executed) removed++;
    } catch (e) {
      ctx.logger.warn(
        `unused notification channel ${channel.name} not deleted (an alerting policy may use it): ${errorSummary(
          e,
        )}`,
      );
    }
  }
  return removed;
}
