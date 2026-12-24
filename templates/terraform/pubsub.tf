# Budget notifications: topic + OIDC push subscription to the plugin (ADR 0002). Reference only.
#
# Trust boundary (docs/iam-permissions.md, "The budget topic is a trust boundary"): the push token authenticates the
# subscription, not the publisher, so whoever may publish on this topic is trusted by the plugin. Use for
# var.pubsub_project_id a project of its own where no one holds a broad role (owner, editor, Pub/Sub administrator or
# publisher), and add no binding on the topic beyond the one of main.tf that the Budgets API requires.

variable "pubsub_project_id" {
  description = "Project of the budget notification topic."
  type        = string
}
variable "push_endpoint" {
  description = "https://<backstage-host>/api/gcp-spend-protection/v1/pubsub/budget"
  type        = string
}
variable "push_audience" {
  description = "Audience of the OIDC token; same value as gcpSpendProtection.pubsub.expectedAudience."
  type        = string
}
variable "push_sa_email" {
  description = "Service account that signs the push token; same as gcpSpendProtection.pubsub.expectedServiceAccount."
  type        = string
}

variable "existing_topic_name" {
  description = "Name (not the full path) of a budget notification topic that already exists in pubsub_project_id: no topic is created, the plugin gets a push subscription of its own on it. Empty: one is created. Setting it on a state that created its topic deletes that topic: `terraform state rm` it first to keep it."
  type        = string
  default     = ""
}

resource "google_pubsub_topic" "budget" {
  count   = var.existing_topic_name == "" ? 1 : 0
  project = var.pubsub_project_id
  name    = "spend-protection-budget"
}

# A state made before existing_topic_name keeps its topic.
moved {
  from = google_pubsub_topic.budget
  to   = google_pubsub_topic.budget[0]
}

# gcpSpendProtection.pubsub.topic is this topic's id.
locals {
  budget_topic_name = var.existing_topic_name != "" ? var.existing_topic_name : google_pubsub_topic.budget[0].name
  budget_topic_id   = "projects/${var.pubsub_project_id}/topics/${local.budget_topic_name}"
}

# Dead-letter topic (https://docs.cloud.google.com/pubsub/docs/handling-failures). The plugin answers 400 to a message it can
# never store (not a budget notification, a field over its column); Pub/Sub treats any status outside 102, 200, 201, 202
# and 204 as a negative acknowledgment and resends until the retention period ends
# (https://docs.cloud.google.com/pubsub/docs/push). After max_delivery_attempts the message goes here instead. It also
# catches messages the plugin could not store during an outage of its database: drain this topic's subscription and
# republish what is still valid. It is a topic of its own: the budget topic keeps the single binding of main.tf.
resource "google_pubsub_topic" "budget_dead_letter" {
  project = var.pubsub_project_id
  name    = "spend-protection-budget-dead-letter"
}

resource "google_pubsub_subscription" "budget_dead_letter" {
  project = var.pubsub_project_id
  name    = "spend-protection-budget-dead-letter-pull"
  topic   = google_pubsub_topic.budget_dead_letter.id
}

data "google_project" "pubsub" {
  project_id = var.pubsub_project_id
}

# The Pub/Sub service agent forwards the dead letters: publisher on the dead-letter topic, subscriber on the push
# subscription (handling-failures, "Grant forwarding permissions").
resource "google_pubsub_topic_iam_member" "dead_letter_publisher" {
  project = var.pubsub_project_id
  topic   = google_pubsub_topic.budget_dead_letter.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:service-${data.google_project.pubsub.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

resource "google_pubsub_subscription_iam_member" "dead_letter_subscriber" {
  project      = var.pubsub_project_id
  subscription = google_pubsub_subscription.budget_push.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:service-${data.google_project.pubsub.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

resource "google_pubsub_subscription" "budget_push" {
  project = var.pubsub_project_id
  name    = "spend-protection-budget-push"
  topic   = local.budget_topic_id

  push_config {
    push_endpoint = var.push_endpoint
    oidc_token {
      service_account_email = var.push_sa_email
      audience              = var.push_audience
    }
  }

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.budget_dead_letter.id
    max_delivery_attempts = 10
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }
}
