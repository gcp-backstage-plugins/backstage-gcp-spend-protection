import { WhenLiveArgs, whenLive } from './whenLive';

const hard = (monthlyThreshold: number) => ({
  values: {
    monthlyThreshold,
    capMode: 'HARD' as const,
    hardCapMarginPct: 20,
  },
  environmentGap: null,
});
const soft = {
  values: {
    monthlyThreshold: 500,
    capMode: 'SOFT' as const,
    hardCapMarginPct: null,
  },
  environmentGap: null,
};
const NOW = new Date('2026-06-15T12:00:00Z');
const ran = { lastStatus: 'succeeded', succeededAt: NOW };
/** A hard cap of 600, passed, with everything known. */
const args = (over: Partial<WhenLiveArgs> = {}): WhenLiveArgs => ({
  inForce: hard(500),
  saved: hard(500),
  records: [],
  spend: 700,
  providerId: 'webhook',
  googleSpendCap: false,
  providerReady: true,
  configurationProblem: false,
  billingExport: true,
  simulatedSpend: false,
  outOfScope: false,
  inventoryRead: true,
  currencyMismatch: false,
  exportRefused: null,
  enforceCaps: ran,
  spendScan: ran,
  now: NOW,
  maxAgeMs: 24 * 3_600_000,
  ...over,
});
const record = (over: object = {}) => ({
  status: 'dry_run' as const,
  periodKey: '2026-06',
  capAmount: 600,
  provider: 'webhook',
  shadow: true,
  attempts: 1,
  nextAttemptAt: null,
  liftRequestedAt: null,
  ...over,
});
const unknown = (whenLiveReason: string) => ({
  whenLive: 'unknown',
  whenLiveReason,
});

describe('whenLive', () => {
  it('says a passed cap stops, also at the very amount', () => {
    expect(whenLive(args())).toEqual({ whenLive: 'stops' });
    expect(whenLive(args({ spend: 600 }))).toEqual({ whenLive: 'stops' });
    expect(whenLive(args({ records: [record()] }))).toEqual({
      whenLive: 'stops',
    });
  });

  // Every way to say nothing: each is a thing known.
  it.each<[string, Partial<WhenLiveArgs>]>([
    ['no hard cap', { inForce: soft, saved: soft }],
    ['spend under the cap', { spend: 599.99 }],
    ['stopped already', { records: [record({ status: 'enforced' })] }],
    ['a provider that only records', { providerId: 'dry-run' }],
    [
      'an environment that refuses',
      {
        inForce: { ...hard(500), environmentGap: 'environment' },
        saved: { ...hard(500), environmentGap: 'environment' },
      },
    ],
    ['outside the allow-list', { outOfScope: true }],
    ['another currency', { currencyMismatch: true }],
    [
      'a lift that holds',
      { records: [record({ status: 'lifted', shadow: false })] },
    ],
    [
      'a provider that answered it stops nothing',
      { records: [record({ shadow: false })] },
    ],
    [
      'a refused call whose tries are spent',
      { records: [record({ status: 'failed', shadow: false, attempts: 5 })] },
    ],
  ])('says nothing of a project with %s', (_n, over) => {
    expect(whenLive(args(over))).toBeUndefined();
  });

  // These are known whatever the jobs did: no unknown is made of them.
  it.each<[string, Partial<WhenLiveArgs>]>([
    ['no hard cap', { inForce: soft, saved: soft }],
    ['stopped already', { records: [record({ status: 'enforced' })] }],
    ['a provider that only records', { providerId: 'dry-run' }],
  ])('says nothing of a project with %s, with no job run', (_n, over) => {
    expect(
      whenLive(args({ ...over, enforceCaps: {}, spendScan: {} })),
    ).toBeUndefined();
  });

  const at = (iso: string) => ({
    lastStatus: 'succeeded',
    succeededAt: new Date(iso),
  });

  // Every way not to know: each is said.
  it.each<[string, Partial<WhenLiveArgs>]>([
    ['google_spend_cap', { googleSpendCap: true }],
    [
      'lift_unconfirmed',
      {
        records: [
          record({ status: 'enforced', liftRequestedAt: NOW, shadow: false }),
        ],
      },
    ],
    ['cap_unconfirmed', { records: [record({ status: 'applying' })] }],
    ['cap_unconfirmed', { records: [record({ status: 'unknown' })] }],
    ['cap_failed', { records: [record({ status: 'failed', shadow: false })] }],
    ['configuration', { configurationProblem: true }],
    ['no_billing_export', { billingExport: false }],
    ['simulated_spend', { simulatedSpend: true }],
    ['provider_unavailable', { providerReady: false }],
    ['environment_unknown', { inventoryRead: false }],
    [
      'environment_unknown',
      { inForce: { ...hard(500), environmentGap: 'environment_unknown' } },
    ],
    [
      'environment_unknown',
      {
        inForce: soft,
        saved: { ...hard(500), environmentGap: 'environment_unknown' },
      },
    ],
    ['stale_export', { exportRefused: 'stale_export' }],
    ['read_failed', { exportRefused: 'read_failed' }],
    ['enforce_caps_never_ran', { enforceCaps: {} }],
    [
      'enforce_caps_failed',
      { enforceCaps: { lastStatus: 'failed', succeededAt: NOW } },
    ],
    ['enforce_caps_failed', { enforceCaps: { lastStatus: 'skipped' } }],
    ['enforce_caps_outdated', { enforceCaps: at('2026-06-14T11:59:00Z') }],
    ['spend_scan_never_ran', { spendScan: {} }],
    ['spend_scan_failed', { spendScan: { lastStatus: 'failed' } }],
    ['spend_scan_outdated', { spendScan: at('2026-06-14T11:59:00Z') }],
    [
      'spend_scan_outdated',
      {
        now: new Date('2026-07-01T08:00:00Z'),
        enforceCaps: at('2026-07-01T07:30:00Z'),
        spendScan: at('2026-07-01T06:30:00Z'),
      },
    ],
  ])('cannot tell, and says why: %s', (reason, over) => {
    expect(whenLive(args(over))).toEqual(unknown(reason));
    // Nor is it silent for a project under its cap, but where the answer is its own records'.
    const under = !over.records && !over.inForce ? { spend: 0 } : {};
    expect(whenLive(args({ ...over, ...under }))).toEqual(unknown(reason));
  });

  // A cap saved that waits for the merge of its budget file: both are compared with the spend.
  it.each([
    ['lowered, spend between the two', hard(500), hard(300), 400, 'merged'],
    ['lowered, spend over both', hard(500), hard(300), 700, 'stops'],
    ['raised, spend between the two', hard(300), hard(500), 400, 'stops'],
    ['added, spend over it', soft, hard(500), 700, 'merged'],
    ['turned off, spend over the one in force', hard(500), soft, 700, 'stops'],
    ['lowered, spend under both', hard(500), hard(300), 100, 'nothing'],
  ])('compares a cap %s', (_n, inForce, saved, spend, expected) => {
    expect(whenLive(args({ inForce, saved, spend }))).toEqual(
      expected === 'nothing'
        ? undefined
        : {
            whenLive: expected === 'merged' ? 'stops_once_merged' : 'stops',
          },
    );
  });

  it('does not tell after a merge what it cannot tell of the saved cap', () => {
    expect(
      whenLive(
        args({
          inForce: hard(900),
          saved: hard(500),
          records: [record({ status: 'failed', shadow: false })],
        }),
      ),
    ).toEqual(unknown('cap_failed'));
  });
});
