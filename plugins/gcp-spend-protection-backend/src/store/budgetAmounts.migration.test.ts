/** The upgrade of a database with rows: which amounts are still to be written (#127). */
import { resolvePackagePath } from '@backstage/backend-plugin-api';
import { Knex } from 'knex';
import { applyMigrations } from './migrations';
import { createSpendStore } from './SpendStore';
import { createTestDatabase, describeWithPostgres } from './testDatabase';

const NAME = '20261230000000_budget_amounts.js';

describeWithPostgres('the budget amounts migration', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
  });
  afterAll(async () => drop?.());

  const config = {
    directory: resolvePackagePath(
      '@gcp-backstage/backstage-plugin-gcp-spend-protection-backend',
      'migrations',
    ),
    tableName: 'spend_knex_migrations',
  };

  it('keeps what was synced, and leaves to be written what was not', async () => {
    await knex.migrate.down({ ...config, name: NAME });
    const rows = [
      ['demo-project-001', 'SYNCED'],
      ['demo-project-002', 'PENDING'],
      ['demo-project-003', 'FAILED'],
    ];
    for (const [project_id, status] of rows) {
      await knex('spend_project_policies').insert({
        project_id,
        monthly_threshold: 500,
        currency: 'EUR',
        cap_mode: 'SOFT',
        updated_by: 'owner@example.com',
        updated_at: new Date(),
      });
      await knex('spend_budget_sync').insert({
        project_id,
        status,
        requested_at: new Date(),
        attempts: 0,
        next_attempt_at: new Date(),
        updated_at: new Date(),
      });
    }
    await knex.migrate.latest(config);
    const store = createSpendStore(knex);
    expect(
      (await store.listPolicies()).map(p => [p.projectId, p.amountToWrite]),
    ).toEqual([
      ['demo-project-001', false],
      ['demo-project-002', true],
      ['demo-project-003', true],
    ]);
  });
});
