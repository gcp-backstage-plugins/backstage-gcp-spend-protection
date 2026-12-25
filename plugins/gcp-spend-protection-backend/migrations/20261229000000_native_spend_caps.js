// The Google spend cap budgets the plugin armed (issue #25): one per project and service. A row is written before the
// call that creates or changes a budget. New table only: the previous version runs alongside unchanged.
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_native_caps', t => {
    t.string('project_id').notNullable();
    t.string('service_id').notNullable();
    t.string('billing_account_id').notNullable();
    t.string('budget_name');
    t.decimal('amount', 20, 4).notNullable();
    t.string('currency', 3).notNullable();
    t.string('state').notNullable();
    t.string('output_state');
    t.timestamp('checked_at', { useTz: true });
    t.timestamp('updated_at', { useTz: true }).notNullable();
    // The budget's amount as last read in Google: differs from `amount` after a change by hand.
    t.decimal('google_amount', 20, 4);
    // A lift: not armed again at or below this amount during its UTC month (a cap is never lifted before its month).
    t.decimal('lift_amount', 20, 4);
    t.string('lift_period', 7);
    // Whether the lift of the current pause is already recorded: it is once, not each time it is seen.
    t.boolean('pause_lifted').notNullable().defaultTo(false);
    // The code of the last refusal to create the budget: a repeat of it writes no audit row.
    t.string('refusal');
    // Runs that did not find a budget whose creation was not answered.
    t.integer('lost_runs').notNullable().defaultTo(0);
    t.primary(['project_id', 'service_id']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTable('spend_native_caps');
};
