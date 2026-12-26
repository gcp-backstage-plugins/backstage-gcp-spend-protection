/**
 * The month Cloud Billing counts in: "All calendar and custom date times begin at 12 AM US and Canadian Pacific Time
 * (UTC-8)" (https://docs.cloud.google.com/billing/docs/how-to/budgets), a day of the reports "starts at midnight US and
 * Canadian Pacific Time (UTC-8), and observes daylight saving time shifts in the United States"
 * (https://docs.cloud.google.com/billing/docs/how-to/reports). Read 2026-12-25. Every month of a cost, a cap or a hold
 * of a cap, and every day of a cost, is this one.
 */

const PACIFIC = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** `YYYY-MM-DD` of the billing day that holds the instant, as Google's reports cut it. @public */
export function billingDay(instant: Date): string {
  const parts = Object.fromEntries(
    PACIFIC.formatToParts(instant).map(p => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** `YYYY-MM` of the billing month that holds the instant. @public */
export function billingMonth(instant: Date): string {
  return billingDay(instant).slice(0, 7);
}

/** The instant a billing day (`YYYY-MM-DD`) starts: midnight Pacific, 07:00 or 08:00 UTC. @public */
export function billingDayStart(day: string): Date {
  // Daylight saving (UTC-7) or not (UTC-8): the first of the two that is already in the day.
  const early = new Date(`${day}T07:00:00Z`);
  return billingDay(early) === day ? early : new Date(`${day}T08:00:00Z`);
}

/** The instant the billing month of `instant` started. @public */
export function billingMonthStart(instant: Date): Date {
  return billingDayStart(`${billingMonth(instant)}-01`);
}

/** The day key `days` after (or before) this one; calendar arithmetic, no time zone. @public */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(day) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}
