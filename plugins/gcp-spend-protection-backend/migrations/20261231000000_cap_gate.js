/*
 * With `gitops.writeHardCap`, a hard cap takes effect when the change request that carries it is merged (owner,
 * 2026-12-26): what is in force meanwhile. New table only; no row means the saved policy is in force. To go back:
 * HOW_TO_INTEGRATE.md › The hard cap in the budget file.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_cap_gate', t => {
    t.string('project_id', 64).primary();
    // The cap setting in force while the saved one waits, as JSON; null: the saved one.
    t.text('in_force_json');
    // Every change request that may still be merged, open or closed, with the setting it carries.
    t.text('requests_json');
    // The setting of the last merge taken: what the file is compared with afterwards.
    t.text('merged_json');
    // The last request closed without merge, or a file that differs, said once.
    t.text('problem_json');
    t.timestamp('checked_at', { useTz: true });
    t.timestamp('updated_at', { useTz: true }).notNullable();
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTable('spend_cap_gate');
};
