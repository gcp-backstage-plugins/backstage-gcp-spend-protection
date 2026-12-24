/*
 * Issue #100: existing notification channels a project refers to (names only), FinOps' wish to disable the budget's
 * default billing recipients, and, while the plugin has them disabled, the channels that alert instead. Additive only;
 * the previous version ignores the columns.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('spend_alert_contacts', t => {
    t.jsonb('channel_refs').notNullable().defaultTo('[]');
    t.boolean('disable_defaults').notNullable().defaultTo(false);
    // Null: the plugin has not disabled the default recipients.
    t.jsonb('defaults_off_channels');
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_alert_contacts', t => {
    t.dropColumn('channel_refs');
    t.dropColumn('disable_defaults');
    t.dropColumn('defaults_off_channels');
  });
};
