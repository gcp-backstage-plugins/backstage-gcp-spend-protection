# IAM permissions

Every permission the plugin's service account needs, why, and on which resource. Least privilege: grant only the
rows of the features you enable. Google access is ADC or workload identity federation, never a key file. Sources are
the official pages cited in ADR 0002 and ADR 0003; `templates/terraform/` holds reference bindings.

## Read path (always)

| Permission or role | Resource | Why | Source |
|---|---|---|---|
| `bigquery.jobs.create` (e.g. `roles/bigquery.jobUser`) | The project that runs the queries | Scan the billing export | [BigQuery access control](https://docs.cloud.google.com/bigquery/docs/access-control) |
| `bigquery.tables.getData` (e.g. `roles/bigquery.dataViewer`) | The billing export dataset only | Read cost rows | same |
| Whatever gcp-core's project resolver needs | See gcp-core | Scope projects to users | gcp-core `docs/iam-permissions.md` |

## Budgets (`mutationMode: api`)

| Permission or role | Resource | Why | Source |
|---|---|---|---|
| `billing.budgets.get`, `billing.budgets.list`, `billing.budgets.create`, `billing.budgets.update` (e.g. `roles/billing.costsManager`) | The billing account | Create and update one budget per project, and adopt those `budgets.adopt` names (`list` finds, before a create, the other budgets of the project; in shadow mode `get` and `list` are used to say what a live write would change); `roles/billing.costsManager` ("Manage budgets and view and export cost information") holds these without billing administration | [Cloud Billing access control](https://docs.cloud.google.com/billing/docs/how-to/billing-access) |
| `pubsub.topics.setIamPolicy` (template: custom role `gcpSpendBudgetTopicIam` with this one permission, granted on the topic only) | The budget notification topic | Required by the Budgets API when `notificationsRule.pubsubTopic` is set: "Grant the API caller the `pubsub.topics.setIamPolicy` permission on the Pub/Sub topic. If not set, the API call fails with PERMISSION_DENIED" (`NotificationsRule.pubsubTopic`, Budget API discovery document revision 20261201, read 2026-12-06). A topic has its own IAM policy (`projects.topics.setIamPolicy`, Pub/Sub API discovery document revision 20261202), so the grant stays on that topic | [Budget REST reference](https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets) |

The template's custom role is the least-privilege way to grant `pubsub.topics.setIamPolicy`: one permission, on the
topic, instead of a Pub/Sub administrator role on the project. Not verified from this repository: whether IAM
supports this permission in custom roles (the IAM "permissions support level in custom roles" page could not be
read, neither when the template was written nor on 2026-12-09). Where your organization or IAM refuses the custom
role, set the template's `budget_topic_iam_role` to a predefined role that holds the permission: the template then
creates no custom role and grants that role on the topic only. `roles/pubsub.admin` (Pub/Sub Admin) holds
`pubsub.topics.setIamPolicy` ([Pub/Sub roles and permissions](https://docs.cloud.google.com/iam/docs/roles-permissions/pubsub),
read through a web search on 2026-12-09); granted on the topic, it adds no trust beyond the custom role's, because
whoever may set the topic's IAM policy can already grant themselves any role on it. Never grant it on the project.
Report the refusal upstream.

Who needs it is whoever writes the budget that carries the topic: the backend's service account in
`mutationMode: api` (`gcpSpendProtection.pubsub.topic` set), the IaC pipeline's identity in `gitops` (table below). The
same applies to a topic that existed before the plugin.

**A refused budget write.** The project's budget sync is `FAILED` with
`FORBIDDEN: billingbudgets budgets.create: permission denied` (or `budgets.patch`, `budgets.get`, `budgets.list`), and
is retried. The answer does not name the missing permission: check the `billing.budgets.*` rows on the billing account
and, for `create` and `patch` with a topic, `pubsub.topics.setIamPolicy` on that topic.

## Alert contacts (`mutationMode: api`, `alerts.contacts` set)

| Permission or role | Resource | Why | Source |
|---|---|---|---|
| `monitoring.notificationChannels.create`, `.delete`, `.get`, `.list` (template: `roles/monitoring.notificationChannelEditor`, Beta) | The channel project (`alerts.contacts.channelProject`) | List the e-mail channels (one channel per address, found again before any create), create the missing ones, delete the channels this installation created that nothing uses, link channels to budgets; read the existing channels a project refers to (at save and at each sync) and those that replace disabled default recipients | [Monitoring roles and permissions](https://docs.cloud.google.com/iam/docs/roles-permissions/monitoring), [`projects.notificationChannels`](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.notificationChannels), read 2026-12-23 |
| `billing.budgets.list`, `billing.budgets.update` (already granted above) | The billing account | Set `notificationsRule.monitoringNotificationChannels` and `disableDefaultIamRecipients`; list every budget before a channel is deleted | [Customize budget alert email recipients](https://docs.cloud.google.com/billing/docs/how-to/budgets-notification-recipients) |

`roles/monitoring.notificationChannelEditor` also holds `update`, `verify`, `sendVerificationCode` and the
descriptor reads, which the plugin does not use; a custom role with the four permissions above is narrower. The Cloud
Billing page names `roles/monitoring.editor` for creating channels and `roles/monitoring.viewer` for linking existing
ones: the narrower role holds the channel permissions of both, but **this was not verified against a live
organization**. If the budget update is refused for the channels, grant `roles/monitoring.viewer` on the channel
project too, and report it upstream.

## Budgets (`mutationMode: gitops`): the adopter's IaC pipeline

None of the rows above is needed by the plugin: the adopter's IaC pipeline applies the budget files
(`templates/terraform/budgets.tf`). Its identity (workload identity federation bound to one protected branch, no key)
needs:

| Permission or role | Resource | Why | Source |
|---|---|---|---|
| `billing.budgets.get`, `billing.budgets.list`, `billing.budgets.create`, `billing.budgets.update` (e.g. `roles/billing.costsManager`) | The billing account | Create and update the `google_billing_budget` of each file | [Cloud Billing access control](https://docs.cloud.google.com/billing/docs/how-to/billing-access) |
| `pubsub.topics.setIamPolicy` (template: the same custom role, bound when `pipeline_sa_email` is set) | The budget notification topic | The files carry `pubsubTopic`, applied as the budget's `all_updates_rule.pubsub_topic`: the same Budgets API rule as above | [Budget REST reference](https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets) |
| `billing.budgets.delete` (`roles/billing.costsManager` holds it) | The billing account | Only when a budget file is removed: Terraform then deletes its budget | [Budget API access control](https://docs.cloud.google.com/billing/docs/how-to/budget-api-access-control) |
| `resourcemanager.projects.get` (e.g. `roles/browser`) | Each project whose budget file has no `projectNumber` | `data "google_project"` resolves the project number of the budget filter: "The caller must have `resourcemanager.projects.get` permission for this project" (`projects.get`, Resource Manager v3 discovery document revision 20261115, read 2026-12-06) | [projects.get](https://docs.cloud.google.com/resource-manager/reference/rest/v3/projects/get) |

With alert contacts (`alertContacts` in a budget file), the pipeline's identity also needs, on the channel project
(`budget_alert_channel_project_id`): `monitoring.notificationChannels.create`, `.get`, `.list`, `.update`, `.delete`
(template: `roles/monitoring.notificationChannelEditor`, Beta, bound by `main.tf` when `alert_channel_project_id` and
`pipeline_sa_email` are set). The backend needs none of them in this mode. Whether linking a channel to a budget also
needs `roles/monitoring.viewer` on that project was not verified against a live organization (see the `api` mode note
above).

The plugin itself writes no budget in gitops mode. With `pubsub.enabled` and `gcpSpendProtection.pubsub.verifyBudget`
(default `true`), it reads a budget back before it ties the budget's notifications to a project (see "Push endpoint"
below), so the backend's service account needs one read right:

| Permission or role | Resource | Why | Source |
|---|---|---|---|
| `billing.budgets.list` (template: `roles/billing.viewer`, Billing Account Viewer, bound when `mutation_mode_api` is `false` and `verify_budget` is `true`) | The billing account | `budgets.list` of the notified billing account with `scope` set to the project ("Only project scope ... is supported in this field. When this field is set to a project's resource name, the budgets returned are tracking the costs for that project"): the budget is tied only when the listing holds, among the project's budgets of that display name, one with the notified id that tracks exactly the project. ListBudgets needs "the `billing.budgets.list` permission on the Cloud Billing account"; the Cloud Billing budgets page names Billing Account Viewer, Costs Manager and Administrator for viewing the list of budgets, and Billing Account Viewer is the one that writes nothing (it also shows the account's cost information and transactions). `roles/billing.costsManager` would also write budgets | `billingAccounts.budgets.list`, Budget API discovery document revision 20261201, read 2026-12-07; [Budget API access control](https://docs.cloud.google.com/billing/docs/how-to/budget-api-access-control), [Create, edit, or delete budgets](https://docs.cloud.google.com/billing/docs/how-to/budgets) and [Cloud Billing roles and permissions](https://docs.cloud.google.com/iam/docs/roles-permissions/billing), read through a web search on 2026-12-09 (the pages could not be fetched from the session that wrote this row) |

Narrower than Billing Account Viewer: a custom role holding `billing.budgets.list` alone ("View the list of budgets
for a Cloud Billing account", [Create custom roles for Cloud Billing accounts](https://docs.cloud.google.com/billing/docs/how-to/custom-roles));
custom roles for a billing account are created in its organization. Put its name in the template's
`budget_reader_role`.

Each backend instance lists budgets at most once per project every 5 minutes (one `budgets.list` walk, which can span
several pages), whatever the number of notifications or budget ids published on the topic: the listing, or the read
failure, answers them all in that window. A publisher on the topic cannot make the backend's identity list budgets more
often than once per configured project, window and backend instance (the windows live in each instance's memory).

Without that right the read fails and nothing is tied (a backend warning names the budget id): grant it, or set
`pubsub.verifyBudget: false` (and the template's `verify_budget = false`) and accept that every publisher on the
topic is trusted (next section).

With gcp-core's simulated clients (`gcpCore.clients.mode: simulated`, its default), the
plugin reads budgets from an empty simulated Budgets API: in gitops mode with `verifyBudget: true` it ties no budget,
and every notification is stored without an alert. To try notifications end to end in that setup, set
`pubsub.verifyBudget: false` for the test only.

## GitOps and notifications (through gcp-core)

The plugin holds no Git host or mail credential of its own. In `mutationMode: gitops` the budget-sync job opens merge
or pull requests through gcp-core's GitOps provider, and exception requests reach FinOps through gcp-core
notifications (and its ITSM hook when `notifications.itsm` is true): grant what gcp-core's `docs/iam-permissions.md`
lists for the provider you configure (a token scoped to the budgets repository only, able to push branches and open
merge requests, never to merge).

## Applying the Terraform

What the identity that runs `terraform apply` on `templates/terraform/` needs, apart from the plugin's own rights above.
It covers `pubsub.tf` and `main.tf`; `budgets.tf` is in the gitops section above. Access to your Terraform state is not
listed. Grant each permission on the narrowest resource shown. "Topic project" is `pubsub_project_id`: with
`existing_topic_name`, the project of your topic, where both subscriptions, the dead-letter topic and the custom role
are created too. `get` reads are needed at every plan; `delete` when a resource is replaced or destroyed.

| Permission | Resource | For | Source |
|---|---|---|---|
| `resourcemanager.projects.get` | Topic project | `data "google_project"` (project number of the Pub/Sub service agent; its billing information is read with the same permission) | [projects.get](https://docs.cloud.google.com/resource-manager/reference/rest/v3/projects/get), [getBillingInfo](https://docs.cloud.google.com/billing/docs/reference/rest/v1/projects/getBillingInfo) |
| `pubsub.topics.create`, `.get`, `.delete`, `.update` | Topic project | The dead-letter topic, and the budget topic when `existing_topic_name` is empty (`update` only when a later change modifies a topic) | [Pub/Sub access control](https://docs.cloud.google.com/pubsub/docs/access-control) |
| `pubsub.topics.getIamPolicy`, `.setIamPolicy` | The dead-letter topic | Publisher binding of the Pub/Sub service agent | same |
| `pubsub.topics.getIamPolicy`, `.setIamPolicy` | The budget topic | Binding of the custom role for the budget writers: only when `mutation_mode_api` is `true` or `pipeline_sa_email` is set | same |
| `pubsub.subscriptions.create`, `.get`, `.update`, `.delete` | Topic project | The push subscription and the dead-letter pull subscription | same |
| `pubsub.topics.attachSubscription` | The budget topic and the dead-letter topic | One subscription on each | same |
| `pubsub.topics.publish` | The dead-letter topic | Required of whoever sets a dead-letter topic on a subscription | [Dead-letter topics](https://docs.cloud.google.com/pubsub/docs/handling-failures) |
| `pubsub.subscriptions.getIamPolicy`, `.setIamPolicy` | The push subscription | Subscriber binding of the Pub/Sub service agent | [Pub/Sub access control](https://docs.cloud.google.com/pubsub/docs/access-control) |
| `iam.serviceAccounts.actAs` | The push service account (`push_sa_email`) | A push subscription that signs as it | [Create push subscriptions](https://docs.cloud.google.com/pubsub/docs/create-push-subscription) |
| `iam.roles.get`, `.create`, `.delete`, `.update`, `.undelete` | Topic project | The custom role `gcpSpendBudgetTopicIam`, unless `budget_topic_iam_role` is set or there is no budget writer (`update` for a change of it; `undelete` and `update` to create it again after a destroy) | [`projects.roles`](https://docs.cloud.google.com/iam/docs/reference/rest/v1/projects.roles) methods |
| `resourcemanager.projects.getIamPolicy`, `.setIamPolicy` | `query_project_id`; `alert_channel_project_id` when set and `mutation_mode_api` is `true` | `roles/bigquery.jobUser`; the channel role | [Project access control](https://docs.cloud.google.com/resource-manager/docs/access-control-proj) |
| `bigquery.datasets.get`, `.update`, `.getIamPolicy`, `.setIamPolicy` | The billing export dataset | The dataset binding (the provider reads and patches the dataset's access list; the last two are required for dataset access controls since 2026-03-17) | [Control access to resources](https://docs.cloud.google.com/bigquery/docs/control-access-to-resources-iam), [release notes](https://docs.cloud.google.com/bigquery/docs/release-notes) |
| `billing.accounts.getIamPolicy`, `.setIamPolicy` | The billing account | The budget role of the backend: `mutation_mode_api` `true`, or `false` with `verify_budget` `true` | [getIamPolicy](https://docs.cloud.google.com/billing/docs/reference/rest/v1/billingAccounts/getIamPolicy), [setIamPolicy](https://docs.cloud.google.com/billing/docs/reference/rest/v1/billingAccounts/setIamPolicy) |

Read from the documentation and the Google provider's source; **no apply on a real project has verified the list**. If
an apply is refused, the error names the permission: add that one, and report it upstream.

A holder of `setIamPolicy` on a project, the billing account or a topic can grant any role there, to themselves too.
Run this apply with an identity your platform administrators control, not with the backend's or the budget pipeline's,
and remove the grants you no longer need. To share an existing topic, its owner can grant the three topic permissions
on that topic alone (a custom role); the template has no switch to leave its binding to them.

## Push endpoint

The Pub/Sub push subscription's own service account signs the OIDC token; the plugin checks its e-mail and audience.
The plugin needs no Pub/Sub permission to receive.

### The budget topic is a trust boundary

The OIDC token proves that the request comes from your push subscription, not who published the message: a message's
`data` and `attributes` are whatever its publisher wrote (`projects.topics.publish` and `PubsubMessage`, Pub/Sub API
discovery document revision 20261125, read 2026-12-07). **Whoever may publish on the budget topic is trusted by the
plugin** for budget alerts, Hard caps do not read these messages. Keep that set small:

- Put the topic in a project of its own, where no one holds a broad role (owner, editor, a Pub/Sub administrator or
  publisher role at project, folder or organization level): such roles let their holders publish on every topic of
  the project.
- Grant nothing on the topic beyond what the Budgets API needs. The identities that hold `pubsub.topics.setIamPolicy`
  on it (the backend in `mutationMode: api`, the IaC pipeline in `gitops`, rows above) can grant themselves the
  right to publish: they are trusted too. The Budgets API requires that permission, so it cannot be removed; keep
  those identities to the ones listed here.
- In `mutationMode: gitops`, keep `pubsub.verifyBudget: true` (the default): a notification then ties to a project
  only a budget the Budgets API shows as that project's, so a message with an invented budget id is stored without
  an alert and cannot displace the real budget.
- Budget notifications raise alerts only. Hard-cap enforcement never acts on a notification: it reads the project's
  spend from the billing export (ADR 0003, amendment of 2026-12-14).
- Review the topic's IAM policy (`projects.topics.getIamPolicy`) when you review the billing account's.
- A topic you share with other uses widens that set to everyone who can publish on it for them, and lets everyone
  subscribed to it read the notifications of the plugin's budgets (project id in the display name, amounts).

## Enforcement (only with a hard-cap provider, `mode: active`)

The `webhook` and `dry-run` providers need no Google Cloud permission beyond reading the billing export (the
`enforce-caps` job runs the same kind of query as `spend-scan`). The webhook receiver acts with its own identity: keep
its signing secret to the two ends.

| Provider | Permission | Resource | Source |
|---|---|---|---|
| `gcp-native-spend-cap` | `resourcemanager.projects.get`, `billing.resourcebudgets.read` (list and read), `billing.resourcebudgets.write` (create, change), `billing.resourcebudgets.configureSpendCap` (arm, lift, disarm). Template: custom role `gcpSpendNativeCap`, bound only in the projects of `native_spend_cap_project_ids` | Each project that may be capped | [Manage spend cap budgets](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps) ("Project-scoped billing permissions") |
| `reversible-workload-stop` (Compute Engine) | `compute.instances.list`, `compute.instances.get`, `compute.instances.stop`, `compute.instances.start`, `compute.zoneOperations.list` (whose stop it was), `compute.addresses.list`. Template: custom role `gcpSpendWorkloadStopCompute`, projects of `workload_stop_compute_project_ids` | Each project that may be stopped | [Stop or restart an instance](https://docs.cloud.google.com/compute/docs/instances/stop-start-instance), [Compute IAM](https://docs.cloud.google.com/compute/docs/access/iam) |
| `reversible-workload-stop` (Cloud Run) | `run.services.list`, `run.services.get`, `run.services.update`. Template: custom role `gcpSpendWorkloadStopRun`, projects of `workload_stop_run_project_ids` | Each project that may be stopped | [Cloud Run IAM permissions](https://docs.cloud.google.com/run/docs/reference/iam/permissions) |

Grant the `gcp-native-spend-cap` row only if you use that provider. Not verified against a live organization: whether
these permissions are accepted in a custom role and suffice for the API (the page describes them for single-project
access). If a call is refused, the alternative the same page names is on the billing account:
`billing.budgets.get`, `.list`, `.create`, `.update` and `billing.budgets.configureSpendCap`, which covers every
project of the account.

`reversible-workload-stop` grants nothing unless you use it. **Cloud Run also needs `iam.serviceAccounts.actAs` on
the service identity of each service**: the [manual scaling page](https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling)
("Required roles") asks for Service Account User on it besides Cloud Run Developer. The template grants
`roles/iam.serviceAccountUser` on the service accounts you list in `workload_stop_run_service_accounts`, and only on
those: it lets the backend act as them. Starting a VM that runs as a service account may ask the same (not verified):
a refused call shows in the cap's error.

Never granted: `billing.resourceAssociations.delete` or any role that unlinks billing (spec §5.3).

## Backstage permissions (permission framework)

Declared in `-common` (`gcpSpendPermissions`), registered with `coreServices.permissionsRegistry`, checked by the
backend on every route (never only hidden in the UI). Grant them with the adopter's permission policy.

| Permission | Action | Who | What it allows |
|---|---|---|---|
| `gcp.spend.project.read` | read | Every engineer | `GET /v1/projects` and `GET /v1/projects/:projectId`, limited to the projects gcp-core grants at `read` or higher (any other project answers 404); `GET /v1/settings` (mode, mutation mode, environment guardrails, and `canManage`: whether the caller holds `gcp.spend.admin.manage`, so the drawer offers what the backend applies) and `GET /v1/requests` (the caller's own exception requests) |
| `gcp.spend.project.configure` | update | Project owners | `PUT /v1/projects/:projectId/policy` where gcp-core grants `configure` (403 on read-only access): a change within the environment's policy is saved and audited, one above the ceiling becomes the project's pending exception request. Also `POST /v1/projects/:projectId/lift-cap`: lift the project's hard cap. Also `POST /v1/projects/:projectId/budget/restore-amount`, and, in the policy, disabling the budget's default billing recipients and referring to an existing channel |
| `gcp.spend.admin.manage` | update | FinOps | See every project the plugin knows, save a threshold above the self-service ceiling or below its minimum directly (no exception request), choose a hard cap where the environment says `hard_admin_only`, lift or release (`{"release": true}`, without the provider) a hard cap on any project, list, approve, reject and close as already settled exception requests (`GET /v1/admin/exceptions`, `POST …/:id/approve`, `reject` or `settle`, **their own included**: a holder can raise their own budget without a second person; the audit row says `ownRequest` and the other `notifications.finopsRecipients` are mailed). Triaging alerts and exporting CSV are not built yet |
| `gcp.spend.superadmin.enforcement` | update | Platform owners | Nothing yet: declared for switching live enforcement and the hard-cap safety policies, checked by no route |

