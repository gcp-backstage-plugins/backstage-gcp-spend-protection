# 0002 — Data access: Budgets API, BigQuery billing export, OIDC Pub/Sub push; every write behind shadowWrite()

**Status:** Accepted — 2026-12-06

## Context

Three signal sources feed the alert engine (spec §4.2): Cloud Billing budget notifications pushed by Pub/Sub, pacing
computed from the BigQuery billing export, and fast growth computed from the same export. The plugin also writes:
budgets (spec §4.1, `mutationMode: api | gitops`) and reversible caps (ADR 0003).

Facts (official documentation, read 2026-12-06):

- **Budgets API.** Resource `billingAccounts/{id}/budgets` with `displayName`, `budgetFilter` (`projects` as
  `projects/{project}`, `services` as `services/{service_id}`, `creditTypesTreatment`, `calendarPeriod` `MONTH`),
  `amount.specifiedAmount` (Money), `thresholdRules[]` (`thresholdPercent`, `spendBasis` `CURRENT_SPEND` or
  `FORECASTED_SPEND`), `notificationsRule` (`pubsubTopic`, `schemaVersion` only `"1.0"`,
  `disableDefaultIamRecipients`, `enableProjectLevelRecipients`), `etag`, `ownershipScope`, `spendCap`; methods
  create, get, list, patch, delete
  ([REST reference](https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets)).
- **Budget notifications.** Sent "multiple times per day with the current status of your budget"; data (base64 JSON)
  `budgetDisplayName`, `costAmount`, `costIntervalStart`, `budgetAmount`, `budgetAmountType`,
  `alertThresholdExceeded` (absent when no threshold is exceeded), `forecastThresholdExceeded`, `currencyCode`;
  attributes `billingAccountId`, `budgetId`, `schemaVersion`. The payload carries **no project id**: the plugin maps
  `budgetId` to the project through the budget it created (`spend_project_policies.budget_resource_name`)
  ([Programmatic notifications](https://docs.cloud.google.com/billing/docs/how-to/budgets-programmatic-notifications)).
  The notification is an input, never an authority over writes: in `mutationMode: api` only the budget-sync job
  records a budget (one it created or adopted, proven by `spend_budget_creations` for this installation, or one the operator names in
  `budgets.adopt`, never one found by its display name alone, #117), and it updates a budget only when the budget is on
  the resolved billing account and its `budgetFilter.projects` is exactly the project (`budgetIsOwnedBy`, `-common`);
  a patch names the changed fields in `updateMask`, never the filter; in `mutationMode: gitops` a notification ties an unknown
  budget id by display name only when its `billingAccountId` attribute is the project's billing account (configured,
  or from gcp-core), never back to an id the project already replaced, and by compare-and-set (LOT-002 review).
- **Push authentication.** The push request carries `Authorization: Bearer <OIDC JWT>`; the receiver validates the
  signature, then that `aud` matches the configured audience and `email` the push service account, with
  `email_verified` true; `iss` is `accounts.google.com` or `https://accounts.google.com`; tokens may be up to one hour
  old ([Authenticate push subscriptions](https://docs.cloud.google.com/pubsub/docs/authenticate-push-subscriptions)).
  Verification uses `OAuth2Client.verifyIdToken` of `google-auth-library`, as the official sample does.
- **Standard usage cost export.** Columns used: `cost` (FLOAT), `credits` (REPEATED RECORD: `amount`, `type`),
  `usage_start_time` / `usage_end_time` (TIMESTAMP, hourly windows), `project.id`, `service.id`,
  `service.description`, `sku.id`, `sku.description`, `export_time`, `invoice.month`, `cost_type`, `currency`. Data is
  "typically available within a day" and can take more than 24 hours; `export_time` tells the freshness
  ([Standard usage cost data](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage)).

## Decision

- **Net cost** = `cost + SUM(credits.amount)` (credits are negative), grouped per project and hour; daily and hourly
  slices are cached in `spend_cost_daily` (90 days) and `spend_cost_hourly` (72 hours), top SKUs in `spend_top_skus`.
  Queries go through gcp-core's `BigQueryReader` (`BigQueryQuery.maximumBytesBilled`, available from gcp-core commit
  `1323c07`) with `maximumBytesBilled` from `billingExport.maxBytesBilled` (a query above it fails without charge,
  [jobs.query](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query)) and a filter on
  `usage_start_time`; the table name comes from configuration only. A query result is capped at 100 000 rows: the
  scan asks for one row more and fails the run at the limit, never truncating silently (paging when an estate needs
  more). Whether the filter prunes partitions depends on how the export table is partitioned: unverified (#36).
- **Freshness**: the latest `export_time` seen is stored and shown as the "billing export freshness" KPI; the growth
  detector excludes the latest partial day (spec §5.2).
- **Pub/Sub push** `POST /v1/pubsub/budget`: the route is excluded from Backstage user auth and protected by the OIDC
  check above; a message is stored once by `message_id` (primary key), so a redelivery is acknowledged (2xx) without a
  second alert. An invalid token gets 401, an unknown budget is acknowledged and logged (no retry storm).
- **Writes**: every budget create/patch and every enforcement call goes through gcp-core `shadowWrite()`;
  `gcpSpendProtection.mode: shadow` is the default and a skipped write is audited as `shadow_skip`. With
  `mutationMode: gitops` a budget change becomes a merge/pull request through gcp-core's GitOps provider instead of an
  API call.
- No credential in configuration for Google: ADC / Workload Identity Federation only (SUITE.md §5).

## Consequences

- The Pub/Sub topic, the push subscription with OIDC, the billing export and the IAM bindings are the adopter's IaC;
  `templates/terraform/` ships reference snippets (spec §2, "Enterprise internal").
- Budget notifications are only as fresh as Cloud Billing; the BigQuery scan (every 2 hours by default) is the fast
  path for growth and pacing.

## Amendment 2026-12-07: the budget topic is a trust boundary (#44)

The OIDC check authenticates the push subscription, not the publisher of a message: a Pub/Sub message's data and
attributes are whatever its publisher wrote (`projects.topics.publish`, `PubsubMessage`, Pub/Sub API discovery document
revision 20261125, read 2026-12-07). Whoever may publish on the budget topic is therefore trusted for budget alerts,
including the identities that hold `pubsub.topics.setIamPolicy` on it, which the Budgets API requires and which lets
them grant themselves publish.

Decision:
- `docs/iam-permissions.md` and `HOW_TO_INTEGRATE.md` name the boundary and tell the adopter to keep the topic in a
  project of its own without broad roles, and to bind nothing else on it.
- In `mutationMode: gitops`, a budget is tied to a project from a notification only once the Budgets API shows it as
  that project's budget: `budgets.list` of the notified billing account with `scope` set to the project ("When this
  field is set to a project's resource name, the budgets returned are tracking the costs for that project", Budget
  API discovery document revision 20261201, read 2026-12-07) returns the budget of the plugin's display name, with
  the notified id, tracking exactly the project (`budgetIsOwnedBy`). A read failure ties nothing. This needs
  `billing.budgets.list` on the billing account for the backend in gitops mode.
- `gcpSpendProtection.pubsub.verifyBudget` (default `true`) switches the read off for an adopter that will not grant
  that right; the boundary is then the topic's IAM policy alone.

Consequences: a message with an invented budget id can no longer tie or displace a project's budget. A publisher that
knows a real budget id can still raise alerts for its project: a lot that wires enforcement to these signals must not
act on a notification alone (an open point for that lot, settled in ADR 0003, amendment of 2026-12-14, #48).

## Amendment 2026-12-14: the read-back is bounded and fails closed (#47, #44)

The read-back of the previous amendment runs in the request path on any message that names a configured project and
its billing account, so a publisher could make the backend list budgets once per message. Decision:
- Each backend instance makes one listing (one `budgets.list` walk, possibly several pages) per (billing account,
  project) and 5 minutes, and one gcp-core project lookup per project and 5 minutes (the windows are in process memory,
  so N replicas make up to N); the listing, or the read failure,
  answers every notification of the project in that window, and concurrent notifications share the read in flight.
  Only messages past the display-name, configured-project and billing-account checks reach the read, so the windows
  held are bounded by the configured projects. Cloud Billing sends a budget's notifications "multiple times per day"
  ([Set up programmatic notifications](https://docs.cloud.google.com/billing/docs/how-to/budgets-programmatic-notifications),
  read 2026-12-14): a budget created after a listing, or refused by a failed read, is tied on a later notification.
- The opt-out is explicit: the router's Budgets client is required, `null` only with `pubsub.verifyBudget: false`; a
  router built without it (a JavaScript caller, a cast) reads nothing and ties nothing (`BUDGET_READ_FAILED`, class
  `NOT_CONFIGURED`) instead of trusting every publisher.
- A notification that is not tied is acknowledged (204) and stored without an alert, also on a read failure:
  answering 5xx would let a publisher make Pub/Sub redeliver it at will.

No configuration key is added.

## Amendment 2026-12-23: notification channels of the alert contacts (#95)

Operator decision `alerts.contacts` adds one write path: Cloud Monitoring `projects.notificationChannels` create and
delete in one configured project, `mutationMode: api` only, from the `budget-sync` job only (locked, so the calls of a
project are single-threaded, as the API asks), each through `shadowWrite()`. **Ownership** is proven by the database: a
row is written before each create and completed with the channel id, and the channel carries an installation label (a
keyed hash of a database secret and `backend.baseUrl`) and a request label that finds it again after a lost answer. Only
a channel proven by both is deleted, and only when no project lists the address, no link of the plugin and no budget of a
known billing account names it; in doubt it is kept and reported. Channels are recognised by their record, never by the
address read back ("partially populated on retrieval"), and compared by channel id. The budget's `notificationsRule` is merged
with the one read, never replaced. The links the plugin makes are recorded before the budget write, so a lost answer
neither orphans a link nor takes over someone else's.

## Amendment 2026-12-24: existing channels and default recipients (#100)

No write path is added: the same budget `notificationsRule` patch carries referred channels of the channel project (read,
linked and unlinked, never changed nor deleted) and `disableDefaultIamRecipients`. The API reference asks a budget with
threshold rules to keep at least one e-mail option ([NotificationsRule](https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets#NotificationsRule),
discovery document revision 20261214, read 2026-12-24), and a channel or a budget can change with no save: every
`budget-sync` run compares each budget with recipients (`budgets.list`) with the channels Monitoring shows, and queues
the project when they differ, when either cannot be read, or when no one is left to alert, so the links are made again
and the defaults come back (#112). Whether a channel delivers is what Monitoring says (`enabled`,
`verificationStatus`). Defaults turned off by someone else are left off on an adopted budget, and on the plugin's own
when a channel it cannot list may work (#117; `HOW_TO_INTEGRATE.md`).
