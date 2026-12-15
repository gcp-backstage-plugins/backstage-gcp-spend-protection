import {
  createRefusalLimiter,
  MAX_BUDGETS_PER_REFUSAL_KEY,
  REFUSAL_WINDOW_MS,
} from './refusalLimiter';

function setup() {
  let t = Date.parse('2026-12-15T08:00:00Z');
  const limiter = createRefusalLimiter(() => new Date(t));
  return {
    limiter,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('createRefusalLimiter (#78)', () => {
  it('records the first refusal of a (project, reason, budget id) and counts the repeats', () => {
    const { limiter } = setup();
    expect(limiter.admit('p1', 'not_listed', 'b-1')).toMatchObject({
      record: true,
      suppressed: 0,
    });
    for (let i = 0; i < 5; i++) {
      expect(limiter.admit('p1', 'not_listed', 'b-1').record).toBe(false);
    }
  });

  it('records again once the window is over, carrying the count of the repeats', () => {
    const { limiter, advance } = setup();
    limiter.admit('p1', 'not_listed', 'b-1');
    for (let i = 0; i < 4; i++) limiter.admit('p1', 'not_listed', 'b-1');
    advance(REFUSAL_WINDOW_MS - 1);
    expect(limiter.admit('p1', 'not_listed', 'b-1').record).toBe(false);
    advance(1);
    expect(limiter.admit('p1', 'not_listed', 'b-1')).toMatchObject({
      record: true,
      suppressed: 5,
    });
    // the count starts again
    advance(REFUSAL_WINDOW_MS);
    expect(limiter.admit('p1', 'not_listed', 'b-1')).toMatchObject({
      record: true,
      suppressed: 0,
    });
  });

  it('a clock that went back opens a new window instead of silencing until it catches up', () => {
    const { limiter, advance } = setup();
    limiter.admit('p1', 'r', 'b-1');
    advance(-1);
    expect(limiter.admit('p1', 'r', 'b-1').record).toBe(true);
  });

  it('keeps the project, the reason and the budget id apart', () => {
    const { limiter } = setup();
    expect(limiter.admit('p1', 'r1', 'b-1').record).toBe(true);
    expect(limiter.admit('p2', 'r1', 'b-1').record).toBe(true);
    expect(limiter.admit('p1', 'r2', 'b-1').record).toBe(true);
    expect(limiter.admit('p1', 'r1', 'b-2').record).toBe(true);
    expect(limiter.admit(null, 'r1', 'b-1').record).toBe(true);
    expect(limiter.admit('p1', 'r1', 'b-1').record).toBe(false);
    expect(limiter.admit('p2', 'r1', 'b-1').record).toBe(false);
    expect(limiter.admit('p1', 'r2', 'b-1').record).toBe(false);
    expect(limiter.admit(null, 'r1', 'b-1').record).toBe(false);
  });

  it('a project id cannot be mistaken for the shared key or for a reason', () => {
    const { limiter } = setup();
    expect(limiter.admit(null, 'r', 'b').record).toBe(true);
    expect(limiter.admit('', 'r', 'b').record).toBe(true);
    expect(limiter.admit(null, 'r', 'b').record).toBe(false);
    expect(limiter.admit('a', 'b\nr', 'x').record).toBe(true);
    expect(limiter.admit('a\nb', 'r', 'x').record).toBe(true);
  });

  it('budget ids beyond the cap share one slot: the key space is bounded', () => {
    const { limiter } = setup();
    let recorded = 0;
    for (let i = 0; i < 1000; i++) {
      if (limiter.admit('p1', 'r', `invented-${i}`).record) recorded++;
    }
    expect(recorded).toBe(MAX_BUDGETS_PER_REFUSAL_KEY + 1);
    expect(limiter.size()).toBeLessThanOrEqual(MAX_BUDGETS_PER_REFUSAL_KEY + 1);
  });

  it('the cap is exact: the last id under it still has its own slot', () => {
    const { limiter } = setup();
    for (let i = 0; i < MAX_BUDGETS_PER_REFUSAL_KEY; i++) {
      expect(limiter.admit('p1', 'r', `b-${i}`).record).toBe(true);
    }
    // all of them are still answered by their own slot
    for (let i = 0; i < MAX_BUDGETS_PER_REFUSAL_KEY; i++) {
      expect(limiter.admit('p1', 'r', `b-${i}`).record).toBe(false);
    }
    expect(limiter.admit('p1', 'r', 'one-more').record).toBe(true); // overflow slot
    expect(limiter.admit('p1', 'r', 'and-another').record).toBe(false);
  });

  it('an id longer than a column is bounded as a key, not stored whole', () => {
    const { limiter } = setup();
    expect(limiter.admit('p', 'r', 'x'.repeat(100_000)).record).toBe(true);
    expect(limiter.admit('p', 'r', 'x'.repeat(100_001)).record).toBe(false);
  });

  it('after the window, expired slots make room: new ids get their own slot and no count is lost', () => {
    const { limiter, advance } = setup();
    for (let i = 0; i < MAX_BUDGETS_PER_REFUSAL_KEY; i++) {
      limiter.admit('p1', 'r', `old-${i}`);
    }
    limiter.admit('p1', 'r', 'old-0'); // one repeat pending on old-0
    for (let i = 0; i < 3; i++) limiter.admit('p1', 'r', 'over'); // overflow: 1 recorded, 2 pending
    advance(REFUSAL_WINDOW_MS);
    // a new id evicts an expired slot (old-0 or another) and records with its own slot
    expect(limiter.admit('p1', 'r', 'new-1')).toMatchObject({
      record: true,
      suppressed: 0,
    });
    expect(limiter.size()).toBeLessThanOrEqual(MAX_BUDGETS_PER_REFUSAL_KEY + 1);
  });

  it('the count of an evicted slot moves to the overflow slot, never lost', () => {
    const { limiter, advance } = setup();
    for (let i = 0; i < MAX_BUDGETS_PER_REFUSAL_KEY; i++) {
      limiter.admit('p1', 'r', `old-${i}`);
      limiter.admit('p1', 'r', `old-${i}`); // one pending each
    }
    advance(REFUSAL_WINDOW_MS);
    // 20 new ids: each evicts an expired slot (20 pending in total go to overflow)
    for (let i = 0; i < MAX_BUDGETS_PER_REFUSAL_KEY; i++) {
      limiter.admit('p1', 'r', `new-${i}`);
    }
    const next = limiter.admit('p1', 'r', 'overflowing');
    expect(next).toMatchObject({
      record: true,
      suppressed: MAX_BUDGETS_PER_REFUSAL_KEY,
    });
  });

  it('undo gives the slot back: a refusal whose row failed to store is recorded by the redelivery', () => {
    const a = createRefusalLimiter(() => new Date(1_000_000));
    const first = a.admit('p', 'r', 'b');
    expect(first.record).toBe(true);
    first.undo();
    expect(a.admit('p', 'r', 'b').record).toBe(true);
    const second = a.admit('p', 'r', 'b');
    expect(second.record).toBe(false);
    second.undo(); // a suppressed refusal has nothing to give back, and must not reopen the window
    expect(a.admit('p', 'r', 'b').record).toBe(false);
  });

  it('undo keeps the count a window had: the redelivery still reports it', () => {
    const { limiter, advance } = setup();
    limiter.admit('p', 'r', 'b');
    limiter.admit('p', 'r', 'b');
    limiter.admit('p', 'r', 'b');
    advance(REFUSAL_WINDOW_MS);
    const a = limiter.admit('p', 'r', 'b');
    expect(a).toMatchObject({ record: true, suppressed: 2 });
    a.undo();
    expect(limiter.admit('p', 'r', 'b')).toMatchObject({
      record: true,
      suppressed: 2,
    });
  });

  it('undo merges: repeats counted while the recording was in flight are kept, not overwritten', () => {
    const { limiter } = setup();
    const first = limiter.admit('p', 'r', 'b');
    limiter.admit('p', 'r', 'b');
    limiter.admit('p', 'r', 'b');
    first.undo();
    expect(limiter.admit('p', 'r', 'b')).toMatchObject({
      record: true,
      suppressed: 2,
    });
  });

  it('an undo that comes after the slot was recorded again changes nothing', () => {
    const { limiter, advance } = setup();
    const first = limiter.admit('p', 'r', 'b');
    advance(REFUSAL_WINDOW_MS);
    const second = limiter.admit('p', 'r', 'b');
    expect(second.record).toBe(true);
    first.undo();
    expect(limiter.admit('p', 'r', 'b').record).toBe(false);
  });
});
