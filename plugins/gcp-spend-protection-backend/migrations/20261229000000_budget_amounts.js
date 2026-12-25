/*
 * An amount changed by hand in Google is not overwritten (owner's answer of 2026-12-25, question 10): a budget's
 * amount is written only when a save changed it or somebody asked for it back. Additive.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('spend_project_policies', t => {
    // The next budget sync may write the saved amount over what Google holds.
    t.boolean('amount_to_write').notNullable().defaultTo(false);
    // What Google holds instead of the saved amount, in words ("900 EUR"); null: no difference known.
    t.string('google_amount', 64);
  });
  // A save not synced yet at the upgrade is still to be written.
  await knex.raw(
    "UPDATE spend_project_policies SET amount_to_write = true WHERE project_id IN (SELECT project_id FROM spend_budget_sync WHERE status <> 'SYNCED')",
  );
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_project_policies', t => {
    t.dropColumn('amount_to_write');
    t.dropColumn('google_amount');
  });
};
