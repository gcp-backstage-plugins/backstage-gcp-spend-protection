// What `reversible-workload-stop` (issue #24) is about to change, written before each call, and the caps whose lift was
// asked. New tables only: the previous version runs alongside unchanged.
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_workload_caps', t => {
    t.string('cap_id').primary();
    t.string('project_id').notNullable();
    t.timestamp('lift_requested_at', { useTz: true });
  });
  await knex.schema.createTable('spend_workload_stops', t => {
    t.string('cap_id').notNullable();
    // `projects/<p>/zones/<z>/instances/<i>` or `projects/<p>/locations/<r>/services/<s>`.
    t.string('resource', 500).notNullable();
    t.string('project_id').notNullable();
    t.string('kind').notNullable();
    t.string('state').notNullable();
    // The state before, as JSON with its own version number `v`.
    t.text('before_json').notNullable();
    // The `requestId` of the stop call, whether its operation succeeded, and the `requestId` of the start call.
    t.string('request_id');
    t.boolean('proven').notNullable().defaultTo(false);
    t.string('start_request_id');
    t.timestamp('start_asked_at', { useTz: true });
    // Failed starts, and when the next one may be asked.
    t.integer('start_failures').notNullable().defaultTo(0);
    t.timestamp('start_after', { useTz: true });
    // Since when its starts fail, and why it is not running again (shown and mailed).
    t.timestamp('start_failed_since', { useTz: true });
    t.text('start_error');
    // No operation will ever prove this stop: it is not looked for anymore.
    t.boolean('unprovable').notNullable().defaultTo(false);
    t.timestamp('asked_at', { useTz: true });
    t.timestamp('updated_at', { useTz: true }).notNullable();
    t.primary(['cap_id', 'resource']);
  });
  // What the last lift said to a person: shown while it is not confirmed, and not mailed twice.
  await knex.schema.alterTable('spend_caps', t => {
    t.text('lift_note');
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_caps', t => {
    t.dropColumn('lift_note');
  });
  await knex.schema.dropTable('spend_workload_stops');
  await knex.schema.dropTable('spend_workload_caps');
};
