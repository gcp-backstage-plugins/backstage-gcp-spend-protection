import { mockServices } from '@backstage/backend-test-utils';
import express from 'express';
import { Knex } from 'knex';
import request from 'supertest';
import { applyMigrations } from '../store/migrations';
import { createSpendStore } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { createPushRouter, PushDeps } from './pushRouter';

/**
 * The push endpoint through the real router and the real store on PostgreSQL 16 (#78): a notification the database
 * could not hold is a 400 at parse time, never a failing store (a 500 and a redelivery); a value at the exact maximum
 * of each bound is stored, and the first value past it is a 400.
 */

// The bounds, written out here on purpose: a bound loosened in the parser must turn a test red.
const MAX_AMOUNT = 99_999_999_999_999;
const MAX_FRACTION = 1_000_000;
// Characters PostgreSQL cannot store in varchar or jsonb (see isStorableString).
const UNSTORABLE: Array<[string, string]> = [
  ['class A', String.fromCharCode(0)],
  ['class B', String.fromCharCode(0xd800)],
];

const ACCOUNT = '000000-000000-000000';
const POLICY_PROJECT = 'demo-project-001';
const data = {
  budgetDisplayName: 'spend-protection demo-project-001',
  costAmount: 910,
  costIntervalStart: '2026-11-01T00:00:00Z',
  budgetAmount: 1000,
  budgetAmountType: 'SPECIFIED_AMOUNT',
  alertThresholdExceeded: 0.9,
  currencyCode: 'EUR',
};
const attrs = (budgetId: string, extra: Record<string, string> = {}) => ({
  budgetId,
  billingAccountId: ACCOUNT,
  schemaVersion: '1.0',
  ...extra,
});
const body = (
  d: unknown,
  attributes: Record<string, string>,
  messageId: string,
  envelope: Record<string, unknown> = {},
) => ({
  message: {
    data: Buffer.from(JSON.stringify(d)).toString('base64'),
    attributes,
    messageId,
  },
  subscription: 'projects/<gcp-project-id>/subscriptions/spend-protection',
  ...envelope,
});

describeWithPostgres('budget push on PostgreSQL 16 (#78)', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  let app: express.Express;
  let deps: PushDeps;
  let failures: unknown[];
  const longId = 'b'.repeat(128);

  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
  });
  afterAll(async () => drop?.());

  beforeEach(async () => {
    await knex('spend_alerts').del();
    await knex('spend_budget_events').del();
    await knex('spend_project_policies').del();
    const store = createSpendStore(knex);
    await store.upsertPolicy({
      projectId: POLICY_PROJECT,
      environment: 'env-a',
      monthlyThreshold: 1000,
      currency: 'EUR',
      capMode: 'SOFT',
      hardCapMarginPct: null,
      enforcementProvider: 'dry-run',
      pacingEnabled: true,
      pacingConfig: null,
      budgetResourceName: `billingAccounts/${ACCOUNT}/budgets/b-123`,
      updatedBy: 'owner@example.com',
      updatedAt: new Date('2026-11-01T00:00:00Z'),
    });
    deps = {
      logger: mockServices.logger.mock(),
      now: () => new Date('2026-11-10T08:00:00Z'),
      verify: async () => ({ ok: true as const }),
      mutationMode: 'api',
      budgets: null,
      lookupProject: async () => undefined,
      store,
    };
    failures = [];
    app = express();
    app.use(createPushRouter(deps));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        failures.push(err);
        res.status(500).end();
      },
    );
  });

  const post = (b: unknown) =>
    request(app)
      .post('/v1/pubsub/budget')
      .set('authorization', 'Bearer t')
      .send(b as object);
  const rows = async () =>
    Number((await knex('spend_budget_events').count().first())!.count) +
    Number((await knex('spend_alerts').count().first())!.count);

  describe('a string the database cannot hold is a 400 and no row, never a 500', () => {
    const cases: Array<[string, (c: string) => unknown]> = [
      ['budget id', c => body(data, attrs(`x${c}1`), 'm-1')],
      ['message id', c => body(data, attrs('b-123'), `m${c}1`)],
      [
        'snake-case message id',
        c => ({
          message: {
            data: Buffer.from(JSON.stringify(data)).toString('base64'),
            attributes: attrs('b-123'),
            message_id: `m${c}1`,
          },
        }),
      ],
      [
        'currency code (stored in jsonb on a tied budget)',
        c => body({ ...data, currencyCode: `E${c}R` }, attrs('b-123'), 'm-1'),
      ],
      [
        'budget display name',
        c =>
          body(
            { ...data, budgetDisplayName: `spend-protection demo-${c}` },
            attrs('b-unknown'),
            'm-1',
          ),
      ],
      [
        'budget amount type',
        c =>
          body({ ...data, budgetAmountType: `S${c}` }, attrs('b-123'), 'm-1'),
      ],
      [
        'billing account id',
        c =>
          body(data, { ...attrs('b-123'), billingAccountId: `0${c}0` }, 'm-1'),
      ],
      [
        'schema version',
        c => body(data, { ...attrs('b-123'), schemaVersion: `1${c}` }, 'm-1'),
      ],
      ['attribute value', c => body(data, attrs('b-123', { other: c }), 'm-1')],
      [
        'attribute name',
        c => body(data, attrs('b-123', { [`o${c}`]: 'v' }), 'm-1'),
      ],
      [
        'subscription',
        c => body(data, attrs('b-123'), 'm-1', { subscription: `s${c}` }),
      ],
    ];
    const combos = UNSTORABLE.flatMap(([label, char]) =>
      cases.map(([name, build]) => [name, label, build, char] as const),
    );
    it.each(combos)(
      '%s with an unstorable character (%s)',
      async (_name, _label, build, char) => {
        const res = await post(build(char));
        expect(res.status).toBe(400);
        expect(failures).toHaveLength(0);
        expect(await rows()).toBe(0);
      },
    );

    it('a budget id outside letters, digits, underscore and hyphen', async () => {
      for (const id of ['a b', 'a/b', 'a.b', 'a:b', 'é', 'a\n', '../x']) {
        const res = await post(body(data, attrs(id), 'm-1'));
        expect(res.status).toBe(400);
      }
      expect(failures).toHaveLength(0);
      expect(await rows()).toBe(0);
    });

    it('a well-formed surrogate pair and non-ASCII text are stored', async () => {
      const res = await post(
        body(
          { ...data, currencyCode: 'E\u{1F600}' },
          attrs('b-123'),
          'm-\u00e9\u{1F600}',
        ),
      );
      expect(res.status).toBe(204);
      expect(await rows()).toBe(2);
    });
  });

  describe('every bound: stored at the exact maximum, a 400 one past it', () => {
    it('budget id, 128 characters (refused budget: event row)', async () => {
      expect((await post(body(data, attrs(longId), 'm-1'))).status).toBe(204);
      expect(
        (await knex('spend_budget_events').first('budget_id'))?.budget_id,
      ).toBe(longId);
      expect((await post(body(data, attrs(`${longId}b`), 'm-2'))).status).toBe(
        400,
      );
      expect(failures).toHaveLength(0);
    });

    it('budget id, 128 characters (tied budget: alert row)', async () => {
      await knex('spend_project_policies').update({
        budget_resource_name: `billingAccounts/${ACCOUNT}/budgets/${longId}`,
        budget_id: longId,
      });
      expect((await post(body(data, attrs(longId), 'm-1'))).status).toBe(204);
      const alert = await knex('spend_alerts').first('details_json');
      expect(alert?.details_json.budgetId).toBe(longId);
      expect(failures).toHaveLength(0);
    });

    it('message id, 256 characters', async () => {
      const id = 'm'.repeat(256);
      expect((await post(body(data, attrs('b-123'), id))).status).toBe(204);
      expect(
        (await knex('spend_budget_events').first('message_id'))?.message_id,
      ).toBe(id);
      expect((await post(body(data, attrs('b-123'), `${id}m`))).status).toBe(
        400,
      );
      expect(failures).toHaveLength(0);
    });

    it.each([
      ['cost amount', 'costAmount', 'cost_amount'],
      ['budget amount', 'budgetAmount', 'budget_amount'],
    ])('%s, plus and minus 99999999999999', async (_n, field, column) => {
      for (const [i, v] of [MAX_AMOUNT, -MAX_AMOUNT].entries()) {
        const res = await post(
          body({ ...data, [field]: v }, attrs('b-123'), `m-${i}`),
        );
        expect(res.status).toBe(204);
      }
      const stored = (await knex('spend_budget_events').orderBy('message_id'))
        .map(r => Number(r[column]))
        .sort((a, b) => a - b);
      expect(stored).toEqual([-MAX_AMOUNT, MAX_AMOUNT]);
      for (const [i, v] of [MAX_AMOUNT + 1, -(MAX_AMOUNT + 1)].entries()) {
        const res = await post(
          body({ ...data, [field]: v }, attrs('b-123'), `m-over-${i}`),
        );
        expect(res.status).toBe(400);
      }
      expect(failures).toHaveLength(0);
    });

    it('alert cost, at the maximum amount (spend_alerts.current_cost)', async () => {
      const res = await post(
        body({ ...data, costAmount: MAX_AMOUNT }, attrs('b-123'), 'm-1'),
      );
      expect(res.status).toBe(204);
      expect(
        Number(
          (await knex('spend_alerts').first('current_cost'))!.current_cost,
        ),
      ).toBe(MAX_AMOUNT);
    });

    it.each([
      ['threshold', 'alertThresholdExceeded'],
      ['forecast threshold', 'forecastThresholdExceeded'],
    ])('%s fraction, plus and minus 1000000', async (_n, field) => {
      for (const [i, v] of [MAX_FRACTION, -MAX_FRACTION].entries()) {
        const d: Record<string, unknown> = { ...data, [field]: v };
        if (field === 'forecastThresholdExceeded') {
          delete d.alertThresholdExceeded;
        }
        expect((await post(body(d, attrs('b-123'), `m-${i}`))).status).toBe(
          204,
        );
      }
      const pct = (await knex('spend_budget_events').select('threshold_pct'))
        .map(r => r.threshold_pct)
        .sort((a, b) => a - b);
      expect(pct).toEqual([-100_000_000, 100_000_000]);
      for (const [i, v] of [MAX_FRACTION + 1, -(MAX_FRACTION + 1)].entries()) {
        const d: Record<string, unknown> = { ...data, [field]: v };
        if (field === 'forecastThresholdExceeded') {
          delete d.alertThresholdExceeded;
        }
        expect(
          (await post(body(d, attrs('b-123'), `m-over-${i}`))).status,
        ).toBe(400);
      }
      expect(failures).toHaveLength(0);
    });

    it.each([
      ['currency code', 16, (v: string) => ({ ...data, currencyCode: v })],
      [
        'budget display name',
        256,
        (v: string) => ({ ...data, budgetDisplayName: v }),
      ],
      [
        'budget amount type',
        64,
        (v: string) => ({ ...data, budgetAmountType: v }),
      ],
    ])('%s, %i characters', async (_n, max, make) => {
      const ok = await post(body(make('E'.repeat(max)), attrs('b-123'), 'm-1'));
      expect(ok.status).toBe(204);
      const over = await post(
        body(make('E'.repeat(max + 1)), attrs('b-123'), 'm-2'),
      );
      expect(over.status).toBe(400);
      expect(failures).toHaveLength(0);
    });

    it.each([
      ['billing account id', 64, 'billingAccountId'],
      ['schema version', 32, 'schemaVersion'],
    ])('%s, %i characters', async (_n, max, key) => {
      const ok = await post(
        body(data, { ...attrs('b-123'), [key]: 'a'.repeat(max) }, 'm-1'),
      );
      expect(ok.status).toBe(204);
      const over = await post(
        body(data, { ...attrs('b-123'), [key]: 'a'.repeat(max + 1) }, 'm-2'),
      );
      expect(over.status).toBe(400);
      expect(failures).toHaveLength(0);
    });

    it('the column limits are the parser limits: the database refuses the first value past each', async () => {
      const row = (over: Record<string, unknown>) => ({
        message_id: 'x',
        received_at: new Date(),
        ...over,
      });
      const insert = (over: Record<string, unknown>) =>
        knex('spend_budget_events').insert(row(over));
      await expect(insert({ budget_id: 'b'.repeat(129) })).rejects.toThrow();
      await expect(insert({ message_id: 'm'.repeat(257) })).rejects.toThrow();
      await expect(insert({ cost_amount: MAX_AMOUNT + 1 })).rejects.toThrow();
      await expect(
        insert({ budget_amount: -(MAX_AMOUNT + 1) }),
      ).rejects.toThrow();
      await expect(insert({ threshold_pct: 2 ** 31 })).rejects.toThrow();
      // and accepts the values the parser lets through
      await insert({
        budget_id: 'b'.repeat(128),
        cost_amount: MAX_AMOUNT,
        budget_amount: -MAX_AMOUNT,
        threshold_pct: MAX_FRACTION * 100,
      });
    });
  });
});
