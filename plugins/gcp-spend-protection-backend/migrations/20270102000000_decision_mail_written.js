// When the mail a requester is still owed was written: a policy saved later makes what it says of the policy old.
// Rows from before have none; the approval or the decision dates them.
/** @param { import('knex').Knex } knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('spend_request_decisions', t => {
    t.timestamp('mail_written_at', { useTz: true });
  });
};

/** @param { import('knex').Knex } knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_request_decisions', t => {
    t.dropColumn('mail_written_at');
  });
};
