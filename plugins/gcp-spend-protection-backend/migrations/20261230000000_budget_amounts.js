/*
 * An amount changed by hand in Google is not overwritten (owner's answer of 2026-12-25, question 10): a budget's
 * amount is written only when the saved amount is not the one last written, or somebody asked for it back. Additive.
 * To go back: HOW_TO_INTEGRATE.md › Going back.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('spend_project_policies', t => {
    // The saved amount the plugin last wrote to the budget; null: to be written.
    t.decimal('synced_amount', 18, 4);
    t.string('synced_currency', 3);
    // What Google holds instead of the saved amount, in words ("900 EUR"); null: no difference known.
    t.string('google_amount', 64);
  });
  // What was synced is taken as written, so a change made in Google since is kept. A save not synced yet, or whose
  // sync failed, is still to be written.
  await knex.raw(
    "UPDATE spend_project_policies SET synced_amount = monthly_threshold, synced_currency = currency WHERE project_id IN (SELECT project_id FROM spend_budget_sync WHERE status = 'SYNCED')",
  );
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_project_policies', t => {
    t.dropColumn('synced_amount');
    t.dropColumn('synced_currency');
    t.dropColumn('google_amount');
  });
};
