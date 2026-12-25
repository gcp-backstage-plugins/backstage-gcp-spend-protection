/** Alert contacts of the projects (issue #95). Addresses stay in this table: no log, audit row or error carries one. */
import { Knex } from 'knex';

/**
 * `ACTIVE`: the channel type asks for no verification. `MISSING` and `NOT_ACCEPTED`: a referred channel that is gone,
 * or that may not be linked (the plugin's own, or an address of a domain not accepted).
 */
export type ContactState =
  | 'ACTIVE'
  | 'VERIFIED'
  | 'UNVERIFIED'
  | 'DISABLED'
  | 'MISSING'
  | 'NOT_ACCEPTED';

export interface AlertContacts {
  projectId: string;
  /** Normalised addresses; empty: the contacts were removed (the plugin's channels leave the budget). */
  emails: string[];
  /** Channels the budget-sync job added to the project's budget. */
  linkedChannels: string[];
  /** State of each address' and each referred channel's channel as of the latest sync. */
  channelStates: Record<string, ContactState>;
  /** Channels of the budget that no contact asked for, as of the latest sync. */
  foreignChannels: number;
  /** Their ids: one that is then referred to counts once. */
  foreignChannelIds: string[];
  /** Existing channels the project refers to (#100), by full name: linked, never changed nor deleted. */
  channelRefs: string[];
  /** FinOps asked to disable the budget's default billing recipients. */
  disableDefaults: boolean;
  /** While the plugin has them disabled: the working channels that alert instead. Null otherwise. */
  defaultsOffChannels: string[] | null;
  /** The addresses were typed in `mutationMode: gitops`: only those are written to the budget file (#99). */
  inGit?: boolean;
}

export interface ContactsStore {
  get(projectId: string): Promise<AlertContacts | undefined>;
  list(projectIds?: string[]): Promise<AlertContacts[]>;
  setEmails(
    projectId: string,
    emails: string[],
    updatedBy: string,
    at: Date,
    options?: Partial<
      Pick<AlertContacts, 'channelRefs' | 'disableDefaults' | 'inGit'>
    >,
  ): Promise<void>;
  /** What a sync did; the addresses themselves are never written back (a newer save wins). */
  recordSync(
    projectId: string,
    result: Partial<
      Pick<
        AlertContacts,
        | 'linkedChannels'
        | 'channelStates'
        | 'foreignChannels'
        | 'foreignChannelIds'
        | 'defaultsOffChannels'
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
  foreignChannelIds: r.foreign_channel_ids,
  channelRefs: r.channel_refs,
  disableDefaults: r.disable_defaults,
  defaultsOffChannels: r.defaults_off_channels,
  inGit: r.in_git,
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
    async setEmails(projectId, emails, updatedBy, at, options = {}) {
      const { channelRefs, disableDefaults } = options;
      const recipients = {
        ...(channelRefs ? { channel_refs: JSON.stringify(channelRefs) } : {}),
        ...(disableDefaults === undefined
          ? {}
          : { disable_defaults: disableDefaults }),
      };
      try {
        await knex('spend_alert_contacts')
          .insert({
            project_id: projectId,
            emails: JSON.stringify(emails),
            updated_by: updatedBy,
            updated_at: at,
            // Always written: addresses saved without saying so were not typed for Git.
            in_git: options.inGit ?? false,
            ...recipients,
          })
          .onConflict('project_id')
          .merge([
            'emails',
            'updated_by',
            'updated_at',
            'in_git',
            ...Object.keys(recipients),
          ]);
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
        ...(result.foreignChannelIds
          ? { foreign_channel_ids: JSON.stringify(result.foreignChannelIds) }
          : {}),
        ...(result.defaultsOffChannels !== undefined
          ? {
              defaults_off_channels:
                result.defaultsOffChannels &&
                JSON.stringify(result.defaultsOffChannels),
            }
          : {}),
      };
      if (Object.keys(columns).length === 0) return;
      await knex('spend_alert_contacts')
        .where({ project_id: projectId })
        .update(columns);
    },
  };
}
