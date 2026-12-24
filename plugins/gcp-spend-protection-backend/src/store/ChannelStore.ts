/**
 * The notification channels this installation created (issue #95): the proof of ownership. A row is written before the
 * create call (`channelId` null) and completed with the id the server gave. No address is stored here, only its keyed
 * hash.
 */
import { randomBytes } from 'node:crypto';
import { Knex } from 'knex';

export interface ChannelRecord {
  /** `userLabels.request` of the channel. */
  request: string;
  addressHash: string;
  channelId: string | null;
  deleteRefusedAt: Date | null;
}

export interface ChannelStore {
  /** Random, created once per database. */
  installationSecret(): Promise<string>;
  list(project: string): Promise<ChannelRecord[]>;
  /** Before a create call. */
  intend(project: string, request: string, addressHash: string): Promise<void>;
  /** Completes the intended row of the request; a second channel of the same request gets a row of its own. */
  record(
    project: string,
    request: string,
    addressHash: string,
    channelId: string,
  ): Promise<void>;
  forget(project: string, channelId: string): Promise<void>;
  deleteRefused(project: string, channelId: string, at: Date): Promise<void>;
}

export function createChannelStore(knex: Knex): ChannelStore {
  const table = () => knex('spend_alert_channels');
  return {
    async installationSecret() {
      await knex('spend_alert_installation')
        .insert({ id: 1, secret: randomBytes(32).toString('hex') })
        .onConflict('id')
        .ignore();
      const row = await knex('spend_alert_installation')
        .where({ id: 1 })
        .first();
      return row.secret;
    },
    async list(project) {
      const rows = await table().where({ project }).orderBy('id');
      return rows.map(r => ({
        request: r.request,
        addressHash: r.address_hash,
        channelId: r.channel_id,
        deleteRefusedAt: r.delete_refused_at,
      }));
    },
    async intend(project, request, addressHash) {
      await table().insert({ project, request, address_hash: addressHash });
    },
    async record(project, request, addressHash, channelId) {
      const completed = await table()
        .where({ project, request })
        .whereNull('channel_id')
        .update({ channel_id: channelId });
      if (completed) return;
      await table()
        .insert({
          project,
          request,
          address_hash: addressHash,
          channel_id: channelId,
        })
        .onConflict(['project', 'channel_id'])
        .ignore();
    },
    async forget(project, channelId) {
      await table().where({ project, channel_id: channelId }).del();
    },
    async deleteRefused(project, channelId, at) {
      await table()
        .where({ project, channel_id: channelId })
        .update({ delete_refused_at: at });
    },
  };
}
