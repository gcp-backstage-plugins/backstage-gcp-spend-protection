import {
  billingMonth,
  billingMonthStart,
  billingDay,
  billingDayStart,
} from './billingMonth';
import { planCap } from './enforcement';

describe('the billing month (midnight US Pacific time)', () => {
  it.each([
    // Summer (UTC-7).
    ['2026-07-01T06:59:59Z', '2026-06'],
    ['2026-07-01T07:00:00Z', '2026-07'],
    ['2026-06-30T23:59:59Z', '2026-06'],
    // Winter (UTC-8).
    ['2027-01-01T07:59:59Z', '2026-12'],
    ['2027-01-01T08:00:00Z', '2027-01'],
    // The month daylight saving ends on its first day: it still starts in summer time.
    ['2026-11-01T06:59:59Z', '2026-10'],
    ['2026-11-01T07:00:00Z', '2026-11'],
    ['2026-12-01T07:59:59Z', '2026-11'],
    ['2026-12-01T08:00:00Z', '2026-12'],
  ])('%s is in %s', (instant, month) => {
    expect(billingMonth(new Date(instant))).toBe(month);
  });

  it.each([
    ['2026-07-15T00:00:00Z', '2026-07-01T07:00:00.000Z'],
    ['2026-11-15T00:00:00Z', '2026-11-01T07:00:00.000Z'],
    ['2026-03-15T00:00:00Z', '2026-03-01T08:00:00.000Z'],
    ['2027-01-15T00:00:00Z', '2027-01-01T08:00:00.000Z'],
  ])('the month of %s started at %s', (instant, start) => {
    expect(billingMonthStart(new Date(instant)).toISOString()).toBe(start);
  });

  it.each([
    ['2026-07-01T06:00:00Z', 'none'],
    ['2026-07-01T07:00:00Z', 'create'],
    ['2027-01-01T07:00:00Z', 'none'],
    ['2027-01-01T08:00:00Z', 'create'],
  ])('a lift made at %s holds by the billing month', (liftedAt, action) => {
    const at = new Date(liftedAt);
    const month = liftedAt.startsWith('2026') ? '2026-07' : '2027-01';
    const plan = planCap({
      records: [
        {
          periodKey: '2000-01',
          capAmount: 600,
          provider: 'webhook',
          status: 'lifted',
          shadow: false,
          attempts: 1,
          nextAttemptAt: null,
          liftedAt: at,
        },
      ],
      periodKey: month,
      capAmount: 600,
      provider: 'webhook',
      shadow: false,
      now: at,
      maxAttempts: 5,
    });
    // Lifted before the month started: a new cap. In it: held.
    expect(plan.action).toBe(action === 'create' ? 'none' : 'create');
  });
});

describe('billing days', () => {
  it.each([
    ['2026-12-01T07:59:59Z', '2026-11-30'],
    ['2026-12-01T08:00:00Z', '2026-12-01'],
    ['2026-07-01T06:59:59Z', '2026-06-30'],
    ['2026-07-01T07:00:00Z', '2026-07-01'],
  ])('%s is in %s', (instant, day) => {
    expect(billingDay(new Date(instant))).toBe(day);
  });

  it.each([
    ['2026-12-01', '2026-12-01T08:00:00Z'],
    ['2026-07-01', '2026-07-01T07:00:00Z'],
    // The days the clocks change: they still start in the offset of the evening before.
    ['2026-03-08', '2026-03-08T08:00:00Z'],
    ['2026-03-09', '2026-03-09T07:00:00Z'],
    ['2026-11-01', '2026-11-01T07:00:00Z'],
    ['2026-11-02', '2026-11-02T08:00:00Z'],
  ])('%s starts at %s', (day, instant) => {
    expect(billingDayStart(day)).toEqual(new Date(instant));
  });
});
