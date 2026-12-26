# 0005 — Detection engines: pure functions, and the points the spec leaves open

**Status:** Accepted — 2026-12-06 (operator, session of 2026-12-06; docs/DECISIONS.md `engines.open-points`, #34)

## Context

Spec §5.1 (pacing), §5.2 (growth) and §4.2 (alert state machine) give formulas and defaults but leave a few points
open. Engines must be pure and deterministic to be tested without cloud (spec §7, SUITE.md §5 "Simulators").

## Decision

All engines live in `-common/src/engine`, take the clock as an argument and do no I/O.

- **Pacing** (spec §5.1). The month is the calendar month in **UTC** (`elapsedHoursInMonth / totalHoursInMonth`).
  Week of month = `ceil(elapsedDays / 7)` (days 1–7 are week 1; day 29–31 week 5). The pacing indicator of the UI is:
  `ON_TRACK` when `spendRatio <= elapsedRatio`, `AHEAD` when above but no rule fires (or below the cost floor),
  `WARNING` when a rule fires, `CRITICAL` when a rule fires and `spendRatio >= 1`. A threshold `<= 0` is invalid.
- **Growth** (spec §5.2). `MAD` is floored at 5 % of `max(median, baselineFloor)`; `baselineFloor` (new key, default
  `1` currency unit) also floors the growth denominator, which the spec names without a value. `INFO` fires at
  `growthFactor >= infoGrowthFactor` (new key, default `2`, the spec's value). The days of history are the daily points
  passed in (the reader fills days without cost with zero from the project's first export day); fewer than
  `minBaselineDays` caps the severity at `INFO` with the reason `insufficient_history`. Doubling time is computed only
  when `prev6h > 0` and `last6h > prev6h`.
- **Alerts** (spec §4.2). The deduplication key is `project + signal + period (+ threshold for budgets)`. A repeated
  signal on an `OPEN` alert increments `occurrences` and keeps the highest severity; on an `ACKNOWLEDGED` alert it
  increments `occurrences` and never reopens it (an escalation is recorded in the details). A signal after `RESOLVED`
  opens a **new** alert. Resolution: a new period key, or `quietHoursToResolve` (default 48) without a signal.
  Acknowledgement needs a non-empty note and is only allowed from `OPEN`.
- **Budget severities**: actual spend `>= 100 %` → `CRITICAL`, `>= 90 %` → `WARNING`, below → `INFO`; a forecast
  crossing is `WARNING`.
- **Guardrails** (spec §4.1–§4.2). `allowedCapModes` per environment: `soft_only`, `soft_or_hard`, `hard_admin_only`
  (the spec's `allowHardCap: true | false` maps to the first two). A threshold above `maxSelfServiceThreshold` becomes
  an exception request (justification required), below `minSelfServiceThreshold` is refused; a hard cap needs the
  explicit confirmation flag and a margin within `0..maxHardCapMarginPct` (default 100). An environment missing from
  configuration is refused, never defaulted.

## Consequences

The new keys are optional with defaults, so the spec's example configuration stays valid.

**Note, 2026-12-25 (#130).** The code counts the month and the days as Cloud Billing does, from midnight US Pacific
time, not in UTC as the Pacing bullet above says. For the month the rule is in force: `docs/DECISIONS.md`
(`engines.billing-month`, 2026-12-26). That days are cut at the same midnight is what the code does, proposed there
(`engines.billing-day`).
