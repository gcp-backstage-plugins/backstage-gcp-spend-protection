# Reference IAM bindings for the Backstage backend's service account (docs/iam-permissions.md). Adapt in your landing
# zone; every value is a variable. Enforcement bindings are opt-in (native_spend_cap_project_ids,
# workload_stop_*_project_ids, all empty by default). This file uses the topic of
# pubsub.tf (same module): the budget topic binding below needs it.

variable "backstage_sa_email" {
  description = "Service account of the Backstage backend (<service-account-email>)."
  type        = string
}
variable "billing_account_id" {
  description = "Cloud Billing account id (<billing-account-id>)."
  type        = string
}
variable "query_project_id" {
  description = "Project that runs the BigQuery jobs (<gcp-project-id>)."
  type        = string
}
variable "export_project_id" {
  description = "Project of the billing export dataset."
  type        = string
}
variable "export_dataset_id" {
  description = "Dataset of the standard usage cost export."
  type        = string
}
variable "pipeline_sa_email" {
  description = "mutationMode gitops: identity of the IaC pipeline that applies budgets.tf (<service-account-email>); empty: no binding."
  type        = string
  default     = ""
}
variable "mutation_mode_api" {
  description = "true when gcpSpendProtection.mutationMode is api (the plugin writes budgets itself)."
  type        = bool
  default     = true
}
variable "verify_budget" {
  description = "Same value as gcpSpendProtection.pubsub.verifyBudget (default true): in mutationMode gitops the backend reads a notified budget back (budgets.list) before it ties it to a project."
  type        = bool
  default     = true
}
variable "budget_reader_role" {
  description = "mutationMode gitops with verify_budget: the role holding billing.budgets.list granted to the backend on the billing account. Default roles/billing.viewer (reads only); an organization custom role holding billing.budgets.list alone is narrower (docs/iam-permissions.md)."
  type        = string
  default     = "roles/billing.viewer"
}
variable "alert_channel_project_id" {
  description = "Project of the alert e-mail channels: gcpSpendProtection.alerts.contacts.channelProject (mutationMode api), or budget_alert_channel_project_id of budgets.tf (gitops); empty: no binding."
  type        = string
  default     = ""
}
variable "alert_channel_role" {
  description = "Role on the channel project holding monitoring.notificationChannels create, delete, get and list (docs/iam-permissions.md). The default is a Beta predefined role; a custom role with those four permissions is narrower."
  type        = string
  default     = "roles/monitoring.notificationChannelEditor"
}
variable "budget_topic_iam_role" {
  description = "Role that grants pubsub.topics.setIamPolicy on the budget topic only. Empty (default): the one-permission custom role below. Otherwise a predefined role holding that permission (for example roles/pubsub.admin), where your organization refuses the custom role (docs/iam-permissions.md)."
  type        = string
  default     = ""
}

resource "google_project_iam_member" "bq_job_user" {
  project = var.query_project_id
  role    = "roles/bigquery.jobUser"
  member  = "serviceAccount:${var.backstage_sa_email}"
}

resource "google_bigquery_dataset_iam_member" "export_viewer" {
  project    = var.export_project_id
  dataset_id = var.export_dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = "serviceAccount:${var.backstage_sa_email}"
}

resource "google_billing_account_iam_member" "budgets" {
  count              = var.mutation_mode_api ? 1 : 0
  billing_account_id = var.billing_account_id
  role               = "roles/billing.costsManager"
  member             = "serviceAccount:${var.backstage_sa_email}"
}

# Alert contacts (mutationMode api): the backend creates and deletes e-mail notification channels in one project.
resource "google_project_iam_member" "alert_channels" {
  count   = var.mutation_mode_api && var.alert_channel_project_id != "" ? 1 : 0
  project = var.alert_channel_project_id
  role    = var.alert_channel_role
  member  = "serviceAccount:${var.backstage_sa_email}"
}

# Alert contacts (mutationMode gitops): the IaC pipeline creates the channels of budgets.tf, the backend none.
resource "google_project_iam_member" "pipeline_alert_channels" {
  count   = !var.mutation_mode_api && var.alert_channel_project_id != "" && var.pipeline_sa_email != "" ? 1 : 0
  project = var.alert_channel_project_id
  role    = var.alert_channel_role
  member  = "serviceAccount:${var.pipeline_sa_email}"
}

# mutationMode gitops: the backend writes no budget, but with pubsub.verifyBudget (default true) it lists the notified
# billing account's budgets scoped to the project before it ties a notification to that project ("the caller must have
# the billing.budgets.list permission on the Cloud Billing account": ListBudgets, Budget API access control). In api
# mode roles/billing.costsManager above already holds billing.budgets.list. Default role: Billing Account Viewer, which
# the Cloud Billing budgets page names for viewing the list of budgets and which writes nothing
# (docs/iam-permissions.md cites the pages).
resource "google_billing_account_iam_member" "budgets_read" {
  count              = !var.mutation_mode_api && var.verify_budget ? 1 : 0
  billing_account_id = var.billing_account_id
  role               = var.budget_reader_role
  member             = "serviceAccount:${var.backstage_sa_email}"
}

# The Budgets API requires `pubsub.topics.setIamPolicy` on the notification topic from whoever writes a budget with
# `notificationsRule.pubsubTopic` ("If not set, the API call fails with PERMISSION_DENIED": NotificationsRule.pubsubTopic,
# Budget API discovery document revision 20261201). Least privilege: a custom role holding that one permission,
# granted on the topic only, never a Pub/Sub administrator role on the project. A topic carries its own IAM policy
# (`projects.topics.setIamPolicy`, Pub/Sub API discovery document revision 20261202); a project custom role is granted
# as `projects/<project>/roles/<role-id>` (Terraform google provider docs, pubsub_topic_iam and
# google_project_iam_custom_role, hashicorp/terraform-provider-google a589d8c). Not verified here: whether this
# permission is supported in custom roles (IAM "custom roles permissions support" page). Where the custom role is
# refused, set var.budget_topic_iam_role to a predefined role that holds the permission (roles/pubsub.admin does,
# IAM Pub/Sub roles reference): it is granted on the topic only and no custom role is created (docs/iam-permissions.md).
# Whoever holds this permission can grant themselves the right to publish on the topic, which the plugin trusts: bind
# it to no one else than the members below.
locals {
  budget_topic_iam_members = compact([
    var.mutation_mode_api ? "serviceAccount:${var.backstage_sa_email}" : "",
    var.pipeline_sa_email != "" ? "serviceAccount:${var.pipeline_sa_email}" : "",
  ])
}

resource "google_project_iam_custom_role" "budget_topic_iam" {
  count       = length(local.budget_topic_iam_members) > 0 && var.budget_topic_iam_role == "" ? 1 : 0
  project     = var.pubsub_project_id
  role_id     = "gcpSpendBudgetTopicIam"
  title       = "gcp-spend-protection budget topic IAM"
  description = "Lets a budget writer attach the budget notification topic (Budgets API notificationsRule.pubsubTopic)."
  permissions = ["pubsub.topics.setIamPolicy"]
}

resource "google_pubsub_topic_iam_member" "budget_topic_iam" {
  for_each = toset(local.budget_topic_iam_members)
  project  = var.pubsub_project_id
  topic    = local.budget_topic_name
  role     = var.budget_topic_iam_role != "" ? var.budget_topic_iam_role : one(google_project_iam_custom_role.budget_topic_iam[*].name)
  member   = each.value
}

# gcp-native-spend-cap only (docs/iam-permissions.md, Enforcement): empty, the default, grants nothing.
variable "native_spend_cap_project_ids" {
  description = "Projects the gcp-native-spend-cap provider may cap: those of enforcement.nativeSpendCap."
  type        = set(string)
  default     = []
}

resource "google_project_iam_custom_role" "native_spend_cap" {
  for_each    = var.native_spend_cap_project_ids
  project     = each.value
  role_id     = "gcpSpendNativeCap"
  title       = "gcp-spend-protection spend caps"
  description = "Arm, lift and disarm Google spend cap budgets of this project."
  permissions = [
    "billing.resourcebudgets.configureSpendCap",
    "billing.resourcebudgets.read",
    "billing.resourcebudgets.write",
    "resourcemanager.projects.get",
  ]
}

resource "google_project_iam_member" "native_spend_cap" {
  for_each = var.native_spend_cap_project_ids
  project  = each.value
  role     = google_project_iam_custom_role.native_spend_cap[each.value].name
  member   = "serviceAccount:${var.backstage_sa_email}"
}

# reversible-workload-stop only: empty, the default, grants nothing. List the projects of
# enforcement.reversibleWorkloadStop.
variable "workload_stop_compute_project_ids" {
  description = "Projects whose Compute Engine VMs the plugin may stop and start."
  type        = set(string)
  default     = []
}
variable "workload_stop_run_project_ids" {
  description = "Projects whose Cloud Run services the plugin may scale to zero and back."
  type        = set(string)
  default     = []
}

resource "google_project_iam_custom_role" "workload_stop_compute" {
  for_each = var.workload_stop_compute_project_ids
  project  = each.value
  role_id  = "gcpSpendWorkloadStopCompute"
  title    = "gcp-spend-protection stop VMs"
  permissions = [
    "compute.addresses.list",
    "compute.instances.get",
    "compute.instances.list",
    "compute.instances.start",
    "compute.instances.stop",
    "compute.zoneOperations.list",
  ]
}

resource "google_project_iam_member" "workload_stop_compute" {
  for_each = var.workload_stop_compute_project_ids
  project  = each.value
  role     = google_project_iam_custom_role.workload_stop_compute[each.value].name
  member   = "serviceAccount:${var.backstage_sa_email}"
}

resource "google_project_iam_custom_role" "workload_stop_run" {
  for_each = var.workload_stop_run_project_ids
  project  = each.value
  role_id  = "gcpSpendWorkloadStopRun"
  title    = "gcp-spend-protection scale Cloud Run"
  permissions = [
    "run.services.get",
    "run.services.list",
    "run.services.update",
  ]
}

resource "google_project_iam_member" "workload_stop_run" {
  for_each = var.workload_stop_run_project_ids
  project  = each.value
  role     = google_project_iam_custom_role.workload_stop_run[each.value].name
  member   = "serviceAccount:${var.backstage_sa_email}"
}

# Cloud Run asks Service Account User on the service identity of whoever changes a service
# (https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling, "Required roles"). It lets the backend
# act as these accounts: list only the identities of the services that may be stopped.
variable "workload_stop_run_service_accounts" {
  description = "Full names (projects/<project>/serviceAccounts/<email>) of the Cloud Run service identities."
  type        = set(string)
  default     = []
}

resource "google_service_account_iam_member" "workload_stop_run_act_as" {
  for_each           = var.workload_stop_run_service_accounts
  service_account_id = each.value
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${var.backstage_sa_email}"
}
