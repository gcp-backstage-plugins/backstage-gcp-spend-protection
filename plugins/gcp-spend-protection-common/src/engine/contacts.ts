/**
 * Alert contacts of a budget (issue #95), pure: which typed addresses are accepted, and which notification channels the
 * budget carries. `notificationsRule.monitoringNotificationChannels`: "A maximum of 5 email notifications are allowed"
 * (Cloud Billing Budget API v1, NotificationsRule,
 * https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets#NotificationsRule).
 */
import {
  isValidEmail,
  normalizeEmail,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';

/** Channels of one budget, those the plugin did not add included. @public */
export const MAX_ALERT_CHANNELS = 5;

/** @public */
export type AlertContactsCheck =
  | { ok: true; addresses: string[] }
  | {
      ok: false;
      reason: 'invalid_address' | 'domain_not_accepted' | 'too_many';
      /** Position of the refused address in the input: messages and logs never carry the address. */
      index?: number;
    };

/**
 * Normalised, deduplicated addresses, each of an accepted domain (exact match: a subdomain is its own entry; nothing is
 * accepted while the list is empty). `foreignChannels` are the channels of the budget the plugin did not add.
 * @public
 */
export function checkAlertContacts(
  input: readonly string[],
  allowedDomains: readonly string[],
  foreignChannels = 0,
): AlertContactsCheck {
  const domains = new Set(allowedDomains.map(d => d.toLowerCase()));
  const addresses = new Set<string>();
  for (const [index, value] of input.entries()) {
    if (!isValidEmail(value)) {
      return { ok: false, reason: 'invalid_address', index };
    }
    const address = normalizeEmail(value);
    if (!domains.has(address.slice(address.lastIndexOf('@') + 1))) {
      return { ok: false, reason: 'domain_not_accepted', index };
    }
    addresses.add(address);
  }
  if (addresses.size && addresses.size + foreignChannels > MAX_ALERT_CHANNELS) {
    return { ok: false, reason: 'too_many' };
  }
  return { ok: true, addresses: [...addresses] };
}

/**
 * The channel id of a reference typed as a channel name of the channel project (by id, or by number as Google may name
 * it), or undefined. Channels of other projects are not accepted.
 * @public
 */
export function referencedChannelId(
  value: string,
  channelProject: string,
): string | undefined {
  const match =
    /^projects\/([a-z0-9-]+)\/notificationChannels\/([A-Za-z0-9_-]+)$/.exec(
      value.trim(),
    );
  if (!match || (match[1] !== channelProject && !/^\d+$/.test(match[1]))) {
    return undefined;
  }
  return match[2];
}

/** @public */
export interface BudgetChannelsMerge {
  /** What the budget should carry. */
  channels: string[];
  /** What to record as added by the plugin before the budget is written, so a lost answer loses nothing. */
  linkedAhead: string[];
  /** The same once the budget is written. */
  linkedAfter: string[];
  /** Channels of `channels` that no contact asked for. */
  foreign: number;
}

/**
 * The id of a notification channel name: Google may name its project by id or by number, so channels are compared by
 * this id only.
 * @public
 */
export function notificationChannelId(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

/**
 * `current`: the channels of the budget as read. `linked`: those the plugin added to it. `desired`: the channels of the
 * contacts. Compared by channel id; a channel already on the budget keeps the name read from it. A channel someone else
 * linked is never removed and never counts as the plugin's, even when a contact has the same address.
 * @public
 */
export function mergeBudgetChannels(input: {
  current: readonly string[];
  linked: readonly string[];
  desired: readonly string[];
}): BudgetChannelsMerge {
  const byId = (names: readonly string[]) =>
    new Map(names.map(n => [notificationChannelId(n), n]));
  const current = byId(input.current);
  const linked = byId(input.linked);
  const desired = byId(input.desired);
  const name = (id: string) =>
    (current.get(id) ?? desired.get(id) ?? linked.get(id))!;
  const linkedAhead = [
    ...new Set([
      ...linked.keys(),
      ...[...desired.keys()].filter(id => !current.has(id)),
    ]),
  ];
  const channels = [
    ...new Set([
      ...[...current.keys()].filter(id => !linked.has(id) || desired.has(id)),
      ...desired.keys(),
    ]),
  ];
  return {
    channels: channels.map(name),
    linkedAhead: linkedAhead.map(name),
    linkedAfter: linkedAhead.filter(id => desired.has(id)).map(name),
    foreign: channels.filter(id => !desired.has(id)).length,
  };
}
