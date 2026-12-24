/** Alert contacts of the projects (issue #95). Addresses stay in this table: no log, audit row or error carries one. */
import { Knex } from 'knex';

/** `ACTIVE`: the channel type asks for no verification. */
export type ContactState = 'ACTIVE' | 'VERIFIED' | 'UNVERIFIED' | 'DISABLED';

export interface AlertContacts {
  projectId: string;
  /** Normalised addresses; empty: the contacts were removed (the plugin's channels leave the budget). */
  emails: string[];
  /** Channels the budget-sync job added to the project's budget. */
  linkedChannels: string[];
  /** State of each address' channel as of the latest sync. */
  channelStates: Record<string, ContactState>;
  /** Channels of the budget that no contact asked for, as of the latest sync. */
  foreignChannels: number;
}

export interface ContactsStore {
  get(projectId: string): Promise<AlertContacts | undefined>;
  list(projectIds?: string[]): Promise<AlertContacts[]>;
  setEmails(
    projectId: string,
    emails: string[],
    updatedBy: string,
    at: Date,
  ): Promise<void>;
  /** What a sync did; the addresses themselves are never written back (a newer save wins). */
  recordSync(
    projectId: string,
    result: Partial<
      Pick<
        AlertContacts,
        'linkedChannels' | 'channelStates' | 'foreignChannels'
      >
    >,
  ): Promise<void>;
}

const toContacts = (r: any): AlertContacts => ({
  projectId: r.project_id,
  emails: r.emails,
  linkedChannels: r.linked_channels,
  channelStates: r.channel_states,
  foreignChannels: Number(r.foreign_channels),
});

export function createContactsStore(knex: Knex): ContactsStore {
  return {
    async get(projectId) {
      const r = await knex('spend_alert_contacts')
        .where({ project_id: projectId })
        .first();
      return r ? toContacts(r) : undefined;
    },
    async list(projectIds) {
      const q = knex('spend_alert_contacts').select('*').orderBy('project_id');
      if (projectIds) q.whereIn('project_id', projectIds);
      return (await q).map(toContacts);
    },
    async setEmails(projectId, emails, updatedBy, at) {
      try {
        await knex('spend_alert_contacts')
          .insert({
            project_id: projectId,
            emails: JSON.stringify(emails),
            updated_by: updatedBy,
            updated_at: at,
          })
          .onConflict('project_id')
          .merge(['emails', 'updated_by', 'updated_at']);
      } catch (e) {
        // A Knex error quotes the statement with its values: only the database's error code goes on to the logs.
        throw new Error(
          `alert contacts of ${projectId} not saved (database error ${
            (e as { code?: string }).code ?? 'unknown'
          })`,
        );
      }
    },
    async recordSync(projectId, result) {
      const columns = {
        ...(result.linkedChannels
          ? { linked_channels: JSON.stringify(result.linkedChannels) }
          : {}),
        ...(result.channelStates
          ? { channel_states: JSON.stringify(result.channelStates) }
          : {}),
        ...(result.foreignChannels !== undefined
          ? { foreign_channels: result.foreignChannels }
          : {}),
      };
      if (Object.keys(columns).length === 0) return;
      await knex('spend_alert_contacts')
        .where({ project_id: projectId })
        .update(columns);
    },
  };
}
