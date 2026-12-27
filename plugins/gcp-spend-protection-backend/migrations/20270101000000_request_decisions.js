// What FinOps decided on an exception request (#21): the amount and the expiry, what was saved before, and the mail
// the requester is owed. A request decided before this migration has no row.
/** @param { import('knex').Knex } knex */
exports.up = async function up(knex) {
  await knex.schema.createTable('spend_request_decisions', t => {
    t.bigInteger('request_id').primary();
    t.string('project_id', 64).notNullable();
    t.decimal('approved_threshold', 18, 4);
    t.string('approved_cap_mode', 8);
    t.decimal('approved_margin_pct', 10, 4);
    t.string('expires_on', 10);
    t.text('previous_json');
    t.timestamp('saved_at', { useTz: true });
    t.timestamp('expired_at', { useTz: true });
    t.timestamp('reminded_at', { useTz: true });
    t.string('mail_to', 320).notNullable();
    t.text('mail_cc');
    t.string('mail_subject', 256).notNullable();
    t.text('mail_text').notNullable();
    t.timestamp('mailed_at', { useTz: true });
  });
};

/** @param { import('knex').Knex } knex */
exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('spend_request_decisions');
};
