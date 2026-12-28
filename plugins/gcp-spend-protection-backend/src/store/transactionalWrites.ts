/**
 * One database transaction for a state change and its audit row (suite review, class 1): the policy, the exception
 * request, the budget-sync queue, the notification state of a request and the `spend_audit_log` row commit together or
 * not at all. An audit row is never written after the commit of the change it records, and a change is never kept
 * without its audit row.
 */
import {
  AuditLog,
  createDatabaseAuditLog,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import { CapGateStore, createCapGateStore } from './CapGateStore';
import { ContactsStore, createContactsStore } from './ContactsStore';
import { AUDIT_TABLE } from './migrations';
import { createOutboxStore, OutboxStore } from './OutboxStore';
import { createRequestDecisions, RequestDecisions } from './RequestDecisions';
import { createSpendStore, SpendStore } from './SpendStore';

export interface TransactionalWriteScope {
  store: Pick<
    SpendStore,
    'upsertPolicy' | 'createThresholdRequest' | 'amountState' | 'getPolicy'
  >;
  capGate: CapGateStore;
  outbox: Pick<OutboxStore, 'queueBudgetSync' | 'recordRequestNotification'>;
  contacts: Pick<ContactsStore, 'setEmails'>;
  audit: Pick<AuditLog, 'append'>;
  decisions: RequestDecisions;
}

export type TransactionalWrites = <T>(
  fn: (tx: TransactionalWriteScope) => Promise<T>,
) => Promise<T>;

export function createTransactionalWrites(knex: Knex): TransactionalWrites {
  return fn =>
    knex.transaction(trx =>
      fn({
        store: createSpendStore(trx),
        capGate: createCapGateStore(trx),
        outbox: createOutboxStore(trx),
        contacts: createContactsStore(trx),
        decisions: createRequestDecisions(trx),
        audit: createDatabaseAuditLog({ knex: trx, table: AUDIT_TABLE }),
      }),
    );
}
