/*
 * Whether the stored contacts were typed in mutationMode gitops, where the form says that they are written to Git
 * (#99). An address stored by mutationMode api is never written there. Additive.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('spend_alert_contacts', t => {
    t.boolean('in_git').notNullable().defaultTo(false);
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_alert_contacts', t => {
    t.dropColumn('in_git');
  });
};
