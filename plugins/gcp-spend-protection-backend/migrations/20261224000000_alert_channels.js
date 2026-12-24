/*
 * Issue #95: the notification channels this installation created, recorded before the create call, so that only those
 * are ever deleted and each is found again by its id, never by the address Google reads back (partially populated).
 * The secret identifies the installation and keys the address hashes. Additive only.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_alert_installation', t => {
    t.integer('id').primary();
    t.string('secret', 64).notNullable();
  });
  await knex.schema.createTable('spend_alert_channels', t => {
    t.increments('id');
    t.string('project', 64).notNullable();
    // `userLabels.request` of the channel: proves a channel whose create answer was lost.
    t.string('request', 32).notNullable();
    t.string('address_hash', 64).notNullable();
    // Null until the create is answered, or the channel is found again.
    t.string('channel_id', 128);
    t.timestamp('delete_refused_at', { useTz: true });
    t.unique(['project', 'channel_id']);
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('spend_alert_channels');
  await knex.schema.dropTableIfExists('spend_alert_installation');
};
