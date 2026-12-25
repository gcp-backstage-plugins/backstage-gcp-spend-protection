/*
 * Issue #100: existing notification channels a project refers to (names only), FinOps' wish to disable the budget's
 * default billing recipients, while the plugin has them disabled the channels that alert instead, and the ids of the
 * budget's channels no contact asked for. Additive only;
 * the previous version ignores the columns.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('spend_alert_contacts', t => {
    t.jsonb('channel_refs').notNullable().defaultTo('[]');
    t.boolean('disable_defaults').notNullable().defaultTo(false);
    // Null: the plugin has not disabled the default recipients.
    t.jsonb('defaults_off_channels');
    // Ids of the channels `foreign_channels` counts.
    t.jsonb('foreign_channel_ids').notNullable().defaultTo('[]');
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_alert_contacts', t => {
    t.dropColumn('channel_refs');
    t.dropColumn('disable_defaults');
    t.dropColumn('defaults_off_channels');
    t.dropColumn('foreign_channel_ids');
  });
};
