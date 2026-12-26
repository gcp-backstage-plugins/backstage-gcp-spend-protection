# Reference IaC for `mutationMode: gitops`: one Cloud Billing budget per budget file that gcp-spend-protection
# proposes (schemas/budget-file.schema.json), applied by YOUR pipeline after the merge request is merged. The same
# budget as `mutationMode: api` builds (plugins/gcp-spend-protection-common/src/engine/budget.ts): net of all credits,
# calendar month, the file's thresholds and, when present, its Pub/Sub topic. A file of a hard cap also carries capMode,
# hardCapMarginPct and capEnforcement: INFORMATION ONLY. This module builds no cap from them; the plugin enforces
# (HOW_TO_INTEGRATE.md > The hard cap in the budget file).
# Resource: https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/billing_budget
# The pipeline's identity needs roles/billing.costsManager on the billing account, pubsub.topics.setIamPolicy on the
# notification topic (main.tf grants it on the topic when var.pipeline_sa_email is set), and
# resourcemanager.projects.get on each project whose file has no projectNumber (docs/iam-permissions.md), through
# workload identity federation bound to one protected branch; no long-lived key.

variable "budget_files_dir" {
  description = "Directory of the budget files (gcpSpendProtection.gitops.pathTemplate, default gcp-spend-budgets)."
  type        = string
  default     = "gcp-spend-budgets"
}
variable "budgets_billing_account_id" {
  description = "Cloud Billing account that holds the budgets (<billing-account-id>)."
  type        = string
}
variable "budget_alert_channel_project_id" {
  description = "Project of the e-mail notification channels of the files' alertContacts (<gcp-project-id>, Monitoring API enabled). Needed only when a file has some."
  type        = string
  default     = ""
}

locals {
  budget_files = {
    for f in fileset(var.budget_files_dir, "*.json") :
    trimsuffix(f, ".json") => jsondecode(file("${var.budget_files_dir}/${f}"))
    if f != "budget-file.schema.json"
  }
  # One channel per distinct address, whatever the number of files that name it. Keyed by a hash: a resource address is
  # printed in every plan and log, an e-mail address must not be.
  alert_contacts = {
    for address in distinct(flatten([for f in values(local.budget_files) : try(f.alertContacts, [])])) :
    sha256(address) => address
  }
}

# https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/monitoring_notification_channel
# The pipeline's identity needs to create, read, update and delete them in that project (docs/iam-permissions.md).
resource "google_monitoring_notification_channel" "budget_contact" {
  for_each     = local.alert_contacts
  project      = var.budget_alert_channel_project_id
  display_name = "gcp-spend-protection budget alert ${substr(each.key, 0, 12)}"
  type         = "email"
  # Hidden from plan output; it stays in the Terraform state, which has to be protected like the files.
  labels = {
    email_address = sensitive(each.value)
  }

  lifecycle {
    # A channel nobody names any more is deleted after the budgets have let it go.
    create_before_destroy = true
    precondition {
      condition     = var.budget_alert_channel_project_id != ""
      error_message = "A budget file has alertContacts: set budget_alert_channel_project_id."
    }
  }
}

# A file without projectNumber is resolved from its project id.
data "google_project" "budget_target" {
  for_each   = { for k, v in local.budget_files : k => v if try(v.projectNumber, null) == null }
  project_id = each.value.projectId
}

# Keep the file's display name: gcp-spend-protection ties the budget's notifications to the project by it.
resource "google_billing_budget" "gcp_spend" {
  for_each        = local.budget_files
  billing_account = var.budgets_billing_account_id
  display_name    = each.value.displayName

  budget_filter {
    projects               = ["projects/${try(each.value.projectNumber, null) != null ? each.value.projectNumber : data.google_project.budget_target[each.key].number}"]
    credit_types_treatment = "INCLUDE_ALL_CREDITS"
    calendar_period        = "MONTH"
  }

  amount {
    specified_amount {
      currency_code = each.value.currencyCode
      units         = each.value.amount.units
      nanos         = each.value.amount.nanos
    }
  }

  # threshold_percent is 1.0-based (0.5 = 50 %), as in the file.
  dynamic "threshold_rules" {
    for_each = each.value.thresholdRules
    content {
      threshold_percent = threshold_rules.value.thresholdPercent
      spend_basis       = threshold_rules.value.spendBasis
    }
  }

  # With a topic, with contacts, or both. The default billing recipients keep receiving the alerts. A budget takes at
  # most 5 e-mail channels, those added by hand included.
  dynamic "all_updates_rule" {
    for_each = try(each.value.pubsubTopic, null) != null || length(try(each.value.alertContacts, [])) > 0 ? [1] : []
    content {
      pubsub_topic   = try(each.value.pubsubTopic, null)
      schema_version = try(each.value.pubsubTopic, null) != null ? "1.0" : null
      monitoring_notification_channels = [
        for address in try(each.value.alertContacts, []) :
        google_monitoring_notification_channel.budget_contact[sha256(address)].id
      ]
    }
  }
}
