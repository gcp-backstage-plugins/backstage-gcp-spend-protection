/**
 * The order of the merges (#96), as a property: random saves, proposals, refusals, reopenings and merges, in any order.
 * The cap in force is that of the latest proposed request seen merged (unless a later save cancelled it), never an
 * older one; and "waits for a merge" is said only while something can still come.
 */
import { mockServices } from '@backstage/backend-test-utils';
import { createInMemoryAuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { toMoney } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { Knex } from 'knex';
import { capChangeOf } from '../enforcement/view';
import {
  CapSetting,
  capSettingOf,
  createCapGateStore,
  sameCap,
} from '../store/CapGateStore';
import { applyMigrations } from '../store/migrations';
import { savePolicy } from '../store/savePolicy';
import { createSpendStore, ProjectPolicy } from '../store/SpendStore';
import {
  createTestDatabase,
  describeWithPostgres,
} from '../store/testDatabase';
import { createTransactionalWrites } from '../store/transactionalWrites';
import { createCapMerge } from './capMerge';

const PROJECT = 'demo-project-001';

interface Request {
  setting: CapSetting;
  state: 'open' | 'closed' | 'merged';
  cancelled: boolean;
}

const random = (start: number) => {
  let seed = start;
  return () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
};

const fileOf = (s: CapSetting) => {
  if (s.capMode !== 'HARD') return '{}';
  const { currencyCode, units, nanos } = toMoney(s.monthlyThreshold, 'EUR');
  return JSON.stringify({
    capMode: 'HARD',
    hardCapMarginPct: s.hardCapMarginPct,
    currencyCode,
    amount: { units, nanos },
  });
};

describeWithPostgres('the order of the merges', () => {
  let knex: Knex;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ knex, drop } = await createTestDatabase());
    await applyMigrations(knex);
  });
  afterAll(async () => drop?.());

  async function run(seed: number) {
    await knex('spend_cap_gate').del();
    await knex('spend_project_policies').del();
    await knex('spend_budget_sync').del();
    const next = random(seed);
    const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)];
    const requests: Request[] = [];
    let file: string | undefined;
    let time = Date.parse('2026-12-01T00:00:00Z');
    const store = createSpendStore(knex);
    const gate = createCapGateStore(knex);
    const writes = createTransactionalWrites(knex);
    const merge = createCapMerge({
      knex,
      readFile: async () => file,
      stateOf: async ref => requests[Number(ref.id)].state,
      audit: createInMemoryAuditLog(),
      recipients: [],
      logger: mockServices.logger.mock(),
      now: () => new Date(time),
    });
    /** The model: the latest request taken, and what is in force. */
    let latest = -1;
    let inForce: CapSetting = capSettingOf(undefined);
    let saved: CapSetting = capSettingOf(undefined);
    let unproposed = false;
    /** Said that the file differs: once it holds the saved values, they are taken. */
    let differing = false;
    const trace: string[] = [];

    const save = async () => {
      const [capMode, threshold] = pick<[CapSetting['capMode'], number]>([
        ['HARD', 500],
        ['HARD', 700],
        ['HARD', 1000],
        ['SOFT', 500],
      ]);
      const policy: ProjectPolicy = {
        projectId: PROJECT,
        environment: 'dev',
        monthlyThreshold: threshold,
        currency: 'EUR',
        capMode,
        hardCapMarginPct: capMode === 'HARD' ? 20 : null,
        enforcementProvider: null,
        pacingEnabled: true,
        pacingConfig: null,
        budgetResourceName: null,
        updatedBy: 'owner@example.com',
        savedByAdmin: false,
        updatedAt: new Date(time),
      };
      await writes(tx =>
        savePolicy(tx, policy, {
          capAppliesOn: 'merge',
          actor: 'owner@example.com',
          now: new Date(time),
        }),
      );
      saved = capSettingOf(policy);
      unproposed = true;
      differing = false;
      for (const r of requests) {
        if (sameCap(r.setting, saved)) r.cancelled = false;
        else if (saved.capMode === 'SOFT' || sameCap(saved, inForce)) {
          r.cancelled = true;
        }
      }
      trace.push(`save ${capMode} ${threshold}`);
    };
    const propose = async () => {
      if (!unproposed || requests.length >= 9) return;
      unproposed = false;
      // The file already holds it: nothing is opened, as gcp-core answers `no_change`.
      if (file === fileOf(saved)) {
        await merge.unchanged(PROJECT, saved);
        inForce = saved;
        latest = requests.length - 1;
        trace.push('unchanged');
        return;
      }
      const id = requests.length;
      requests.push({ setting: saved, state: 'open', cancelled: false });
      await merge.proposed(PROJECT, saved, {
        repository: 'r',
        branch: `b${id}`,
        id: String(id),
        url: `https://x.test/${id}`,
      });
      trace.push(`propose ${id}`);
    };
    const move = (
      from: Request['state'],
      to: Request['state'],
      word: string,
    ) => {
      return async () => {
        const ids = requests.flatMap((r, i) => (r.state === from ? [i] : []));
        if (!ids.length) return;
        const id = pick(ids);
        requests[id].state = to;
        if (to === 'merged') file = fileOf(requests[id].setting);
        trace.push(`${word} ${id}`);
      };
    };
    const look = async () => {
      // A day later: everything that is read once a day is read.
      time += 25 * 3_600_000;
      await merge.recheck();
      // The newest merge counts: what was proposed before it applies nothing any more.
      for (let i = requests.length - 1; i > latest; i -= 1) {
        if (requests[i].state !== 'merged') continue;
        latest = i;
        const { setting, cancelled } = requests[i];
        if (!cancelled && file === fileOf(setting)) inForce = setting;
        break;
      }
      if (differing && file === fileOf(saved)) {
        inForce = saved;
        latest = requests.length - 1;
        differing = false;
      }
      trace.push('look');
    };

    const check = async () => {
      const row = await gate.get(PROJECT);
      const policy = await store.getPolicy(PROJECT);
      if (!policy) return;
      const effective = row?.inForce ?? capSettingOf(policy);
      const change = capChangeOf(row, policy);
      const about = `${seed}: ${trace.join(' | ')}`;
      // A file that differs is said, and keeps the cap before; the saved values in the file end it.
      if (change?.state === 'differs') {
        differing = true;
        inForce = effective;
        return;
      }
      expect([about, effective.capMode, effective.monthlyThreshold]).toEqual([
        about,
        inForce.capMode,
        inForce.monthlyThreshold,
      ]);
      if (change?.state === 'waiting') {
        const comes =
          unproposed ||
          requests.some((r, i) => i > latest && r.state === 'open');
        expect([about, comes]).toEqual([about, true]);
      }
    };

    const ops = [
      save,
      save,
      propose,
      propose,
      move('open', 'closed', 'refuse'),
      move('closed', 'open', 'reopen'),
      move('open', 'merged', 'merge'),
      move('open', 'merged', 'merge'),
    ];
    for (let step = 0; step < 30; step += 1) {
      await pick(ops)();
      await look();
      await check();
    }
  }

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))(
    'holds for the random history %i',
    async seed => {
      await run(seed * 7919);
    },
    30_000,
  );
});
