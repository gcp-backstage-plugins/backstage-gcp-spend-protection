/*
 * Issue #95: the alert contacts of a project (e-mail addresses), and what the budget-sync job did with them: the
 * notification channels it added to the project's budget (the only ones it may take off again), their state, and how
 * many channels of the budget no contact asked for. Additive only; the previous version ignores the table.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_alert_contacts', t => {
    t.string('project_id', 64).primary();
    t.jsonb('emails').notNullable();
    t.jsonb('linked_channels').notNullable().defaultTo('[]');
    t.jsonb('channel_states').notNullable().defaultTo('{}');
    t.integer('foreign_channels').notNullable().defaultTo(0);
    t.string('updated_by', 320).notNullable();
    t.timestamp('updated_at', { useTz: true }).notNullable();
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('spend_alert_contacts');
};
