// Why a stopped resource could not be restored or read by a lift (#148): kept until it is restored or left, so that
// the page names it whatever a later pass could read.
/** @param { import('knex').Knex } knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('spend_workload_stops', t => {
    t.text('restore_error');
  });
};

/** @param { import('knex').Knex } knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('spend_workload_stops', t => {
    t.dropColumn('restore_error');
  });
};
