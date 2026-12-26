import knexFactory, { Knex } from 'knex';
import { randomBytes } from 'node:crypto';

/**
 * Real PostgreSQL 16 for the store tests (SUITE.md §3: never SQLite). `SPEND_TEST_PG_URL` points at a server where
 * the user may create databases; each call creates a fresh database and returns a cleanup that drops it.
 * Without the variable the suites using it are skipped and say so (never reported as a pass of the store).
 */
export const TEST_PG_URL = process.env.SPEND_TEST_PG_URL;

// eslint-disable-next-line jest/no-disabled-tests -- skipped on purpose without a PostgreSQL server; the reporter shows it
export const describeWithPostgres: jest.Describe = TEST_PG_URL
  ? describe
  : describe.skip;

/**
 * A `date` column is a day, not an instant: the driver turns it into local midnight, one day early once written in UTC
 * on a server east of it. Every query must read it as text (`usage_date::text`); reading it as a date fails here, in
 * any time zone.
 */
const refuseDates = (knex: Knex) =>
  // 1082: the type id of `date` in PostgreSQL.
  knex.client.driver.types.setTypeParser(1082, () => {
    throw new Error('a date column was not read as text');
  });

export async function createTestDatabase(): Promise<{
  knex: Knex;
  drop: () => Promise<void>;
}> {
  if (!TEST_PG_URL) throw new Error('SPEND_TEST_PG_URL is not set');
  const name = `spend_test_${randomBytes(6).toString('hex')}`;
  const admin = knexFactory({ client: 'pg', connection: TEST_PG_URL });
  await admin.raw('CREATE DATABASE ??', [name]);
  const url = new URL(TEST_PG_URL);
  url.pathname = `/${name}`;
  const knex = knexFactory({
    client: 'pg',
    connection: url.toString(),
    pool: { min: 0, max: 5 },
  });
  refuseDates(knex);
  return {
    knex,
    drop: async () => {
      await knex.destroy();
      await admin.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [name]);
      await admin.destroy();
    },
  };
}
