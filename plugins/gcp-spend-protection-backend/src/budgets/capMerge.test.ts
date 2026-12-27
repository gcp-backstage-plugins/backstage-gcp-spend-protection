import { mockServices } from '@backstage/backend-test-utils';
import { createInMemoryAuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import { CapSetting, createCapGateStore } from '../store/CapGateStore';
import { applyMigrations } from '../store/migrations';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { createCapMerge, fileDiffers } from './capMerge';

const hard: CapSetting = {
  capMode: 'HARD',
  monthlyThreshold: 500.5,
  hardCapMarginPct: 20,
  currency: 'EUR',
  savedByAdmin: false,
  environment: 'dev',
};
const file = (over: object = {}) =>
  JSON.stringify({
    capMode: 'HARD',
    hardCapMarginPct: 20,
    currencyCode: 'EUR',
    amount: { units: '500', nanos: 500000000 },
    ...over,
  });

describe('what a merged file holds', () => {
  it('is the saved cap', () => {
    expect(fileDiffers(file(), hard)).toBeNull();
  });

  it.each([
    ['not JSON', '{', /not readable/],
    ['not an object', '7', /no budget file/],
    ['absent', undefined, /no budget file/],
    ['another currency', file({ currencyCode: 'USD' }), /other figures/],
    ['other cents', file({ amount: { units: '500', nanos: 0 } }), /other/],
  ])('is not the saved cap when %s', (_n, content, why) => {
    expect(fileDiffers(content, hard)).toMatch(why);
  });
});

describeWithPostgres('the merge of a budget file', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
  });
  afterAll(async () => drop?.());
  beforeEach(async () => {
    await knex('spend_cap_gate').del();
  });

  const merge = () =>
    createCapMerge({
      knex,
      readFile: async () => undefined,
      stateOf: async () => 'open',
      audit: createInMemoryAuditLog(),
      recipients: [],
      logger: mockServices.logger.mock(),
      now: () => new Date(),
    });
  const ref = (id: number) => ({
    repository: 'r',
    branch: 'b',
    id: String(id),
    url: `https://x.test/${id}`,
  });

  it('waits for the lock of its project', async () => {
    let done = false;
    let release = () => {};
    const held = new Promise<void>(r => {
      release = r;
    });
    let locked = () => {};
    const taken = new Promise<void>(r => {
      locked = r;
    });
    const holder = knex.transaction(async trx => {
      await createCapGateStore(trx).lock('demo-project-001');
      locked();
      await held;
    });
    await taken;
    const writing = merge()
      .proposed('demo-project-001', hard, ref(1))
      .then(() => {
        done = true;
      });
    await new Promise(r => setTimeout(r, 200));
    expect(done).toBe(false);
    release();
    await Promise.all([holder, writing]);
    expect(done).toBe(true);
  });

  const forge = () => {
    const states = new Map<string, 'open' | 'merged' | 'closed'>();
    const read: string[] = [];
    let held: string | undefined;
    let time = Date.parse('2026-12-01T00:00:00Z');
    const m = createCapMerge({
      knex,
      readFile: async () => held,
      stateOf: async r => {
        read.push(r.id);
        return states.get(r.id) ?? 'open';
      },
      audit: createInMemoryAuditLog(),
      recipients: [],
      logger: mockServices.logger.mock(),
      now: () => new Date(time),
    });
    return {
      m,
      states,
      read,
      set(content: string) {
        held = content;
      },
      later(hours: number) {
        time += hours * 3_600_000;
      },
    };
  };

  it('takes the newest of two merges seen at once first: the older one applies nothing', async () => {
    const f = forge();
    const older = { ...hard, monthlyThreshold: 900 };
    await f.m.proposed('demo-project-001', older, ref(1));
    await f.m.proposed('demo-project-001', hard, ref(2));
    // Both merged since the last run, the older one last in Git.
    f.states.set('1', 'merged');
    f.states.set('2', 'merged');
    f.set(file({ amount: { units: '900', nanos: 0 } }));
    await f.m.recheck();
    const [row] = await createCapGateStore(knex).list();
    expect(row.merged).toBeNull();
    expect(row.problem?.kind).toBe('differs');
  });

  it('reads a closed request that applies nothing once a day', async () => {
    const f = forge();
    await f.m.proposed('demo-project-001', hard, ref(1));
    await f.m.proposed('demo-project-001', hard, ref(2));
    f.states.set('1', 'closed');
    await f.m.recheck();
    f.states.set('2', 'merged');
    f.set(file());
    await f.m.recheck();
    f.read.length = 0;
    await f.m.recheck();
    await f.m.recheck();
    expect(f.read.filter(id => id === '1')).toHaveLength(1);
    f.later(25);
    await f.m.recheck();
    expect(f.read.filter(id => id === '1')).toHaveLength(2);
  });

  it('leaves a request it does not know alone', async () => {
    const m = merge();
    await m.proposed('demo-project-001', hard, ref(1));
    await m.closed('demo-project-001', ref(2).url);
    await m.merged('demo-project-001', ref(2).url);
    const [row] = await createCapGateStore(knex).list();
    expect(row.requests).toMatchObject([{ state: 'open' }]);
    expect(row.problem).toBeNull();
  });
});
