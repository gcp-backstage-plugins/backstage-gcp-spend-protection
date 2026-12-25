/*
 * Hard-cap records (issue #23): one row per crossing, written before the provider is called, with the state it asks to
 * keep for the lift. Additive: an older backend ignores the table.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_caps', t => {
    t.string('id', 36).primary();
    t.string('project_id', 64).notNullable();
    t.string('period_key', 7).notNullable();
    t.decimal('cap_amount', 18, 4).notNullable();
    t.decimal('monthly_threshold', 18, 4).notNullable();
    t.integer('margin_pct').notNullable();
    t.decimal('current_spend', 18, 4).notNullable();
    t.string('currency', 3).notNullable();
    t.string('provider', 64).notNullable();
    t.string('status', 16).notNullable();
    t.boolean('shadow').notNullable();
    t.integer('attempts').notNullable().defaultTo(0);
    t.timestamp('next_attempt_at', { useTz: true });
    t.jsonb('pre_state_json');
    t.text('error');
    t.timestamp('created_at', { useTz: true }).notNullable();
    t.timestamp('updated_at', { useTz: true }).notNullable();
    t.timestamp('lifted_at', { useTz: true });
    t.string('lifted_by', 320);
    // Set before a provider is asked to lift: no `enforce` is sent for this record again.
    t.timestamp('lift_requested_at', { useTz: true });
    t.decimal('held_up_to', 18, 4);
    // A call for this record ended without an answer: it may still be running.
    t.boolean('unanswered').notNullable().defaultTo(false);
    // A lift whose outcome is not known is asked again, a bounded number of times, for who asked it.
    t.integer('lift_attempts').notNullable().defaultTo(0);
    t.string('lift_requested_by', 320);
    // The month FinOps was told that such a record holds back a new cap.
    t.string('blocked_period', 7);
  });
  await knex.raw(
    "ALTER TABLE spend_caps ADD CONSTRAINT spend_cap_status CHECK (status IN ('applying','enforced','unknown','failed','dry_run','lifted'))",
  );
  await knex.raw(
    'CREATE INDEX spend_caps_project ON spend_caps (project_id, period_key)',
  );
  // One record at most that stops (or may stop) a project, whatever the replicas do.
  await knex.raw(
    "CREATE UNIQUE INDEX spend_caps_in_force ON spend_caps (project_id) WHERE status IN ('applying','enforced','unknown')",
  );

  // Whether the policy was saved by FinOps: the limits that hold for owners are then not asked of it again.
  await knex.schema.alterTable('spend_project_policies', t => {
    t.boolean('saved_by_admin').notNullable().defaultTo(false);
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_project_policies', t => {
    t.dropColumn('saved_by_admin');
  });
  await knex.schema.dropTableIfExists('spend_caps');
};
