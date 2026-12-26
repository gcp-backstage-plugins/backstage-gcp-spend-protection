import { evaluatePacing, monthProgress, PacingConfig } from './pacing';

const proportional: PacingConfig = {
  enabled: true,
  mode: 'proportional',
  multiplier: 1.25,
  maxWeeklySharePct: 25,
  minCostFloor: 50,
};
const weekly: PacingConfig = { ...proportional, mode: 'weekly' };

// November 2026 of Google runs from 07:00 UTC on the 1st to 08:00 UTC on 1 December (721 hours): 0.3 of it.
const day10 = new Date('2026-11-10T07:18:00Z');

describe('monthProgress', () => {
  it.each([
    ['2026-02-15T08:00:00Z', 28, 14 / 28],
    ['2028-02-15T08:00:00Z', 29, 14 / 29],
    ['2026-06-10T07:00:00Z', 30, 9 / 30],
    ['2026-12-01T20:00:00Z', 31, 0.5 / 31],
  ])('at %s, a %i-day month, elapsed ratio %f', (iso, days, ratio) => {
    const p = monthProgress(new Date(iso));
    expect(p.daysInMonth).toBe(days);
    expect(p.elapsedRatio).toBeCloseTo(ratio, 10);
  });

  it.each([
    ['winter', '2026-12-01T07:59:59Z', '2026-11', '2026-12-01T08:00:00Z'],
    ['summer', '2026-07-01T06:59:59Z', '2026-06', '2026-07-01T07:00:00Z'],
  ])(
    "turns when Google's month does, at midnight US Pacific time (%s)",
    (_season, before, month, after) => {
      const end = monthProgress(new Date(before));
      expect(end.periodKey).toBe(month);
      expect(end.elapsedRatio).toBeGreaterThan(0.999);
      expect(monthProgress(new Date(after)).elapsedRatio).toBe(0);
    },
  );

  it.each([
    ['2026-11-01T07:00:00Z', 1],
    ['2026-11-08T07:59:59Z', 1],
    ['2026-11-08T08:00:00Z', 2],
    ['2026-11-28T20:00:00Z', 4],
    ['2026-11-29T08:00:00Z', 5],
  ])('at %s the week of month is %i', (iso, week) => {
    expect(monthProgress(new Date(iso)).weekOfMonth).toBe(week);
  });
});

describe('evaluatePacing, proportional', () => {
  it('fires when spendRatio > elapsedRatio * multiplier (0.4 > 0.375) with indicator WARNING', () => {
    const r = evaluatePacing({
      now: day10,
      monthToDateNetCost: 400,
      monthlyThreshold: 1000,
      config: proportional,
    });
    expect(r).toMatchObject({
      ok: true,
      alert: true,
      indicator: 'WARNING',
      spendRatio: expect.closeTo(0.4),
      elapsedRatio: expect.closeTo(0.3),
      limitRatio: expect.closeTo(0.375),
      rule: 'proportional',
    });
  });

  it('does not fire when spendRatio equals the limit exactly (strict >), and fires just above it', () => {
    // Half of Google's November (721 hours from 07:00 UTC on the 1st): 0.5 exactly; limit 0.5 × 1.25 = 0.625.
    const mid = new Date('2026-11-16T07:30:00Z');
    const at = (cost: number) =>
      evaluatePacing({
        now: mid,
        monthToDateNetCost: cost,
        monthlyThreshold: 1000,
        config: proportional,
      });
    expect(at(625)).toMatchObject({
      ok: true,
      alert: false,
      limitRatio: 0.625,
    });
    expect(at(625.01)).toMatchObject({ ok: true, alert: true });
  });

  it('is ON_TRACK when spendRatio <= elapsedRatio', () => {
    const r = evaluatePacing({
      now: day10,
      monthToDateNetCost: 300,
      monthlyThreshold: 1000,
      config: proportional,
    });
    expect(r).toMatchObject({ ok: true, alert: false, indicator: 'ON_TRACK' });
  });

  it('is AHEAD when above elapsed but under the limit', () => {
    const r = evaluatePacing({
      now: day10,
      monthToDateNetCost: 350,
      monthlyThreshold: 1000,
      config: proportional,
    });
    expect(r).toMatchObject({ ok: true, alert: false, indicator: 'AHEAD' });
  });

  it('is CRITICAL when a rule fires and the budget is spent', () => {
    const r = evaluatePacing({
      now: day10,
      monthToDateNetCost: 1100,
      monthlyThreshold: 1000,
      config: proportional,
    });
    expect(r).toMatchObject({ ok: true, alert: true, indicator: 'CRITICAL' });
  });

  it('never fires below the cost floor, even far ahead of pace (day 1 noise)', () => {
    const r = evaluatePacing({
      now: new Date('2026-11-01T13:00:00Z'),
      monthToDateNetCost: 40,
      monthlyThreshold: 100,
      config: proportional,
    });
    expect(r).toMatchObject({
      ok: true,
      alert: false,
      indicator: 'AHEAD',
      belowFloor: true,
    });
  });

  it('fires at exactly the floor (floor is inclusive)', () => {
    const r = evaluatePacing({
      now: new Date('2026-11-01T13:00:00Z'),
      monthToDateNetCost: 50,
      monthlyThreshold: 100,
      config: proportional,
    });
    expect(r).toMatchObject({ ok: true, alert: true, belowFloor: false });
  });

  it('does not fire when pacing is disabled, but still computes the indicator', () => {
    const r = evaluatePacing({
      now: day10,
      monthToDateNetCost: 400,
      monthlyThreshold: 1000,
      config: { ...proportional, enabled: false },
    });
    expect(r).toMatchObject({ ok: true, alert: false, indicator: 'AHEAD' });
  });

  it('treats a negative month-to-date cost (credits) as on track', () => {
    const r = evaluatePacing({
      now: day10,
      monthToDateNetCost: -10,
      monthlyThreshold: 1000,
      config: proportional,
    });
    expect(r).toMatchObject({ ok: true, alert: false, indicator: 'ON_TRACK' });
  });
});

describe('evaluatePacing, weekly', () => {
  // Day 9 of the month = week 2, limit 2 * 25 % = 0.5
  const day9 = new Date('2026-11-09T12:00:00Z');

  it('fires when spendRatio > week * share (0.55 > 0.5)', () => {
    const r = evaluatePacing({
      now: day9,
      monthToDateNetCost: 550,
      monthlyThreshold: 1000,
      config: weekly,
    });
    expect(r).toMatchObject({
      ok: true,
      alert: true,
      rule: 'weekly',
      limitRatio: expect.closeTo(0.5),
    });
  });

  it('does not fire at 0.45', () => {
    const r = evaluatePacing({
      now: day9,
      monthToDateNetCost: 450,
      monthlyThreshold: 1000,
      config: weekly,
    });
    expect(r).toMatchObject({ ok: true, alert: false });
  });
});

describe('evaluatePacing, invalid input', () => {
  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a threshold of %p without dividing by it',
    threshold => {
      const r = evaluatePacing({
        now: day10,
        monthToDateNetCost: 10,
        monthlyThreshold: threshold,
        config: proportional,
      });
      expect(r).toEqual({ ok: false, error: 'invalid_threshold' });
    },
  );

  it('refuses a non-finite cost', () => {
    const r = evaluatePacing({
      now: day10,
      monthToDateNetCost: Number.NaN,
      monthlyThreshold: 100,
      config: proportional,
    });
    expect(r).toEqual({ ok: false, error: 'invalid_cost' });
  });

  it('refuses an invalid clock', () => {
    const r = evaluatePacing({
      now: new Date('nope'),
      monthToDateNetCost: 1,
      monthlyThreshold: 100,
      config: proportional,
    });
    expect(r).toEqual({ ok: false, error: 'invalid_clock' });
  });
});
