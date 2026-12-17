/*
 * Issue #78: a budget notification that ties to no project is stored at most once per (refusal reason, project, budget
 * id) and window; `suppressed_before` holds how many like it were acknowledged without a row since the previous one
 * stored. 0 for every earlier row and for a notification tied to a project. Additive only.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('spend_budget_events', t => {
    t.integer('suppressed_before').notNullable().defaultTo(0);
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_budget_events', t => {
    t.dropColumn('suppressed_before');
  });
};
