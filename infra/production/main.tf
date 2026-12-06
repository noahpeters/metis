resource "cloudflare_r2_bucket" "task_attachments" {
  account_id   = var.cloudflare_account_id
  name         = "metis-task-attachments"
  jurisdiction = "default"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_queue" "planning" {
  account_id = var.cloudflare_account_id
  queue_name = "metis-planning"
}

# Each release initializes fresh state. Adopt the exact named queue on subsequent runs.
data "cloudflare_queues" "account" {
  account_id = var.cloudflare_account_id
}

import {
  for_each = { for queue in data.cloudflare_queues.account.result : queue.queue_name => queue.queue_id if queue.queue_name == "metis-planning" }
  to       = cloudflare_queue.planning
  id       = "${var.cloudflare_account_id}/${each.value}"
}
