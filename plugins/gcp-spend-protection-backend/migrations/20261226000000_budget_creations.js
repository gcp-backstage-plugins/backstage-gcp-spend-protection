/*
 * Issue #117: the proof of where a project's budget comes from: which installation created it (with the body it was
 * about to create, so a create whose answer was lost is recognised) or adopted it from `budgets.adopt`. A recorded
 * budget without this proof is not written. Additive; the previous version ignores the table.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_budget_creations', t => {
    t.string('project_id', 64).primary();
    // Null until the API answered the create.
    t.string('budget_name', 512);
    t.jsonb('body').notNullable();
    // Keyed by a secret of the database and `backend.baseUrl` (#95): a copy served elsewhere proves nothing.
    t.string('installation', 64).notNullable();
    t.boolean('adopted').notNullable();
    t.timestamp('updated_at', { useTz: true }).notNullable();
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTable('spend_budget_creations');
};
