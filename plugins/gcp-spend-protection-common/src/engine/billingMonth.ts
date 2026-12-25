/**
 * The month Cloud Billing counts in: "All calendar and custom date times begin at 12 AM US and Canadian Pacific Time
 * (UTC-8)" (https://docs.cloud.google.com/billing/docs/how-to/budgets), a day of the reports "starts at midnight US and
 * Canadian Pacific Time (UTC-8), and observes daylight saving time shifts in the United States"
 * (https://docs.cloud.google.com/billing/docs/how-to/reports). Read 2026-12-25. Every month of a cost, a cap or a hold
 * of a cap is this one.
 */

const PACIFIC = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
});

/** `YYYY-MM` of the billing month that holds the instant. @public */
export function billingMonth(instant: Date): string {
  const parts = Object.fromEntries(
    PACIFIC.formatToParts(instant).map(p => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}`;
}

/** The instant the billing month of `instant` started: midnight Pacific, 07:00 or 08:00 UTC. @public */
export function billingMonthStart(instant: Date): Date {
  const month = billingMonth(instant);
  const [year, number] = month.split('-').map(Number);
  // Daylight saving (UTC-7) or not (UTC-8): it starts at the first of the two that is already in the month.
  const early = new Date(Date.UTC(year, number - 1, 1, 7));
  return billingMonth(early) === month
    ? early
    : new Date(Date.UTC(year, number - 1, 1, 8));
}
