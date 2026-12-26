# 0003 — Reversible enforcement providers: native spend caps, workload stop, quota override; never unlink billing

**Status:** Accepted — 2026-12-06 (operator, session of 2026-12-06: both open questions decided, see "Open questions"; #32, #33)

## Context

Spec §5.3 defines `GcpSpendEnforcementProvider` and four built-in providers. The brief asked to verify, before
relying on them, that a native spend cap exists, how Cloud Run can be capped at zero, and how a quota can be set to 0.

Facts (official documentation, read 2026-12-06):

- **Native spend caps exist** and are set through the Cloud Billing Budgets API: a budget with `spendCap.inputState:
  CONFIGURED`, scoped to **one project and one eligible service**, monthly, gross cost (credits excluded), exactly
  three threshold rules 0.5 / 0.8 / 1.0 on current spend, `notificationsRule.enableProjectLevelRecipients: true`.
  Lift: `PATCH ...?updateMask=spendCap.inputState` with `AWAITING_NEXT_PERIOD`; state in `spendCap.outputState`
  (`CONFIGURED`, `ENFORCED`, `AWAITING_NEXT_PERIOD`); an enforced budget cannot be edited or deleted
  ([Budget API for spend caps](https://docs.cloud.google.com/billing/docs/how-to/budget-api-spend-cap)).
  Eligible services: Gemini API, Gemini Enterprise Agent Platform (formerly Vertex AI), Cloud Run, Cloud Run
  functions; persistent resources keep running and accruing charges; first-party billing accounts only (not
  resellers); permission `billing.resourcebudgets.configureSpendCap` at project level or
  `billing.budgets.configureSpendCap` on the billing account
  ([Manage spend cap budgets](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps)).
- **Cloud Run cannot be capped with `maxScale=0`**: max instances takes "any integer value from 1"
  ([Maximum instances](https://docs.cloud.google.com/run/docs/configuring/max-instances)). Manual scaling with
  `scaling.manualInstanceCount: 0` "disable[s] the service"; in-flight requests complete, new ones fail
  ([Manual scaling](https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling); fields `scalingMode`
  `AUTOMATIC` / `MANUAL` and `manualInstanceCount` of `ServiceScaling` in the
  [Admin API v2 reference](https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.services)).
- **Quota override to 0**: Cloud Quotas `QuotaPreference.quotaConfig.preferredValue` "must be greater than or equal
  to -1"; `patch` accepts `allowMissing`, `validateOnly` and `ignoreSafetyChecks[]` with `QUOTA_DECREASE_BELOW_USAGE`
  and `QUOTA_DECREASE_PERCENTAGE_TOO_HIGH`; permission `cloudquotas.quotas.update`
  ([QuotaPreference](https://docs.cloud.google.com/docs/quotas/reference/rest/v1/projects.locations.quotaPreferences),
  [patch](https://docs.cloud.google.com/docs/quotas/reference/rest/v1/projects.locations.quotaPreferences/patch),
  [QuotaSafetyCheck](https://docs.cloud.google.com/docs/quotas/reference/rest/v1/QuotaSafetyCheck)). The
  documentation shows a decrease to 10, not to 0: a decrease to 0 is accepted by the schema but not demonstrated.

## Decision

- Providers implement `GcpSpendEnforcementProvider` (spec §5.3) in `-node`; adopters add theirs through an extension
  point. Every provider call goes through `shadowWrite()`; in `mode: shadow` the result is `dry_run`.
- `gcp-native-spend-cap`: one spend-cap budget per (project, configured eligible service), amount
  `threshold × (1 + marginPct / 100)`; lift = `AWAITING_NEXT_PERIOD`. Kept as the spec's default provider since the
  API is confirmed; the default `mode: shadow` means nothing is enforced until a super admin switches to `active`.
- `reversible-workload-stop`: Compute Engine `instances.stop` / `start`, Cloud Run `scaling.scalingMode: MANUAL` with
  `manualInstanceCount: 0` (instead of the spec's `maxScale=0`), quota preferences to `0`; the pre-cap state (instance
  list, previous scaling block, previous quota preference) is stored in PostgreSQL so `liftCap()` restores it.
- `webhook`: HTTPS POST to a configured endpoint (bearer from an environment variable, `visibility: secret`).
- `dry-run`: logs and notifies only.
- **Billing account unlinking is never implemented** (spec §5.3, explicit safety rule).

## Open questions (decided by the operator on 2026-12-06)

1. **Per-service native caps vs a project-total threshold.** A native cap covers one service, the spec's threshold
   covers the whole project. Proposed: each configured eligible service gets a cap budget of the full hard-cap amount
   (an upper bound per service, not a project total), with the gap stated in the impact warning. Alternatives: split
   the amount across services by recent share, or reserve the native provider for single-service projects.
   **Decided (#32): option 1**, the full amount per eligible service, with the impact warning.
2. **Cloud Run "scale to 0"** is a deviation from the spec text (`maxScale=0` is not accepted): manual scaling with 0
   instances, which disables the service, is proposed. **Decided (#33): manual scaling to 0.**

## Amendment 2026-12-14: enforcement never acts on a notification alone (#48)

Budget notifications reach the plugin through a Pub/Sub topic: the push token authenticates the subscription, not the
publisher, and a message's amounts are whatever its publisher wrote (ADR 0002, amendment of 2026-12-07). Whoever knows
a budget id the plugin recorded can publish notifications for its project. That is acceptable for alerts; it is not
for an action that stops workloads. Decision, binding on LOT-003 (#19) and every enforcement provider:

- A budget notification is never a cap trigger on its own. Its `costAmount`, `budgetAmount` and thresholds are not
  read by the enforcement decision; at most, a notification makes the plugin evaluate the project earlier.
- Before `enforceCap()`, shadow mode included (a dry run records what would be capped), the plugin re-reads the
  project's month-to-date net cost from the Cloud Billing export in BigQuery, with its own identity (the same reader
  and figure as the `spend-scan` job, ADR 0002), and acts only when that figure crosses
  `threshold × (1 + marginPct / 100)`. A failed read, or an export older than the freshness limit LOT-003 sets (the job
  already records the export's freshness), enforces nothing: the evaluation is retried later; LOT-003 decides how that
  refusal is shown to admins.
- Consequences of that rule: with `billingExport.enabled: false` (the default), there is no figure to re-read, so the
  plugin never caps a project (alerts only); and a cap trails the export's latency (the export is "typically
  available within a day", ADR 0002), so spend made after the last exported row is not seen when the cap is decided.
- `gcp-native-spend-cap` sets a cap that Google enforces from its own billing data; configuring that budget is a policy
  change made from the plugin's own state, never from a notification.
- `SpendCapContext.currentSpend` and `triggerReason` carry the re-read figure and its source, recorded in the
  enforcement log.

## Consequences

- Native caps compare gross cost, the plugin's thresholds net cost (ADR 0002): the impact warning says so.
- Persistent resources keep accruing under a native cap; the workload-stop provider covers Compute Engine.

## Amendment 2026-12-25: what the Google providers can do (#24, #25; proposed)

- Google enforces a spend cap budget itself and no call pauses a service on demand, so `gcp-native-spend-cap` arms its
  budgets before the crossing ([Budget API for spend caps](https://docs.cloud.google.com/billing/docs/how-to/budget-api-spend-cap)).
- The quota override is not built: Cloud Quotas `quotaPreferences` has `get`, `list`, `create` and `patch`, no delete
  (discovery document revision 20261104), so a preference a cap created could not be removed.
- Entries in `docs/DECISIONS.md`, "Proposed, awaiting the operator".

