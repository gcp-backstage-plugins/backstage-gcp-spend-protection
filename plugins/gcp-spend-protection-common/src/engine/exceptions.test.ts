import {
  appliesOn,
  CapValues,
  hardCapReturns,
  stopsAt,
} from './exceptions';

const soft = (monthlyThreshold: number): CapValues => ({
  monthlyThreshold,
  capMode: 'SOFT',
  hardCapMarginPct: null,
});
const hard = (monthlyThreshold: number): CapValues => ({
  monthlyThreshold,
  capMode: 'HARD',
  hardCapMarginPct: 20,
});

describe('what exceptions make apply', () => {
  const chain = [
    { expiresOn: '2026-06-20', values: hard(1000) },
    { expiresOn: '2026-06-10', values: soft(2000) },
  ];

  it('is the last given that runs, its last day included, else what was before', () => {
    expect(appliesOn('2026-06-10', chain, soft(400))).toBe(chain[1].values);
    expect(appliesOn('2026-06-11', chain, soft(400))).toBe(chain[0].values);
    expect(appliesOn('2026-06-21', chain, soft(400))).toEqual(soft(400));
    expect(appliesOn('2026-06-21', chain, null)).toBeNull();
  });

  it('brings back a hard cap from an earlier exception and from before', () => {
    expect(hardCapReturns(chain, hard(400), '2026-06-01')).toEqual([
      { day: '2026-06-11', values: hard(1000) },
      { day: '2026-06-21', values: hard(400) },
    ]);
  });

  it('says nothing of a cap that stops no sooner, of a soft one, or of a day gone', () => {
    const one = [{ expiresOn: '2026-06-10', values: hard(400) }];
    expect(hardCapReturns(one, hard(400), '2026-06-01')).toEqual([]);
    expect(hardCapReturns(one, hard(900), '2026-06-01')).toEqual([]);
    expect(hardCapReturns(one, soft(100), '2026-06-01')).toEqual([]);
    expect(hardCapReturns(one, null, '2026-06-01')).toEqual([]);
    expect(hardCapReturns(chain, hard(400), '2026-06-15')).toEqual([
      { day: '2026-06-21', values: hard(400) },
    ]);
    // The last day of an exception is today: its end is still ahead.
    expect(hardCapReturns(one, hard(100), '2026-06-10')).toHaveLength(1);
  });

  it('gives the stop amount of a hard cap only', () => {
    expect(stopsAt(hard(400))).toBe(480);
    expect(stopsAt(soft(400))).toBeNull();
    expect(stopsAt({ ...hard(400), hardCapMarginPct: null })).toBeNull();
  });
});
