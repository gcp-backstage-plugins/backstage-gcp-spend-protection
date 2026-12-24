/*
 * Issue #117: which budget the plugin created itself, and the body it was about to create (so a create whose answer was
 * lost is recognised). A budget without this proof is written for the saved amount only. Additive; the previous version
 * ignores the table.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_budget_creations', t => {
    t.string('project_id', 64).primary();
    // Null until the API answered the create.
    t.string('budget_name', 512);
    t.jsonb('body').notNullable();
    t.timestamp('updated_at', { useTz: true }).notNullable();
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTable('spend_budget_creations');
};
