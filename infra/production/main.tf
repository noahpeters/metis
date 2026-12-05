# Cloudflare's identity provider supplies verified claims. No signing key or
# user credential is managed by Terraform or stored in its state.
resource "cloudflare_zero_trust_access_application" "metis_ui" {
  account_id       = var.cloudflare_account_id
  name             = "Metis administration"
  domain           = "metis.from-trees.com/*"
  type             = "self_hosted"
  session_duration = "8h"
  policies = [{
    name       = "Verified from-trees.com identities"
    precedence = 1
    decision   = "allow"
    include = [{
      email_domain = { domain = "from-trees.com" }
    }]
  }]

  destinations = [{
    type = "public"
    uri  = "metis.from-trees.com/*"
  }]
}

locals {
  metis_mcp_hostname = "metis-mcp.from-trees.com"
  metis_mcp_issuer   = "https://from-trees.cloudflareaccess.com"
  metis_mcp_operator = "noah@from-trees.com"
}

resource "cloudflare_zero_trust_access_application" "metis_mcp" {
  account_id           = var.cloudflare_account_id
  name                 = "Metis MCP"
  domain               = local.metis_mcp_hostname
  type                 = "self_hosted"
  session_duration     = "8h"
  app_launcher_visible = false

  policies = [{
    name       = "Métis MCP operator"
    precedence = 1
    decision   = "allow"
    include    = [{ email = { email = local.metis_mcp_operator } }]
  }]

  destinations = [{
    type = "public"
    uri  = local.metis_mcp_hostname
  }]

  oauth_configuration = {
    enabled = true
    dynamic_client_registration = {
      enabled                = true
      allow_any_on_localhost = false
      allow_any_on_loopback  = false
      allowed_uris = [
        "https://chatgpt.com/connector_platform_oauth_redirect",
        "https://chatgpt.com/connector/oauth/*",
      ]
    }
    grant = {
      access_token_lifetime = "15m"
      session_duration      = "8h"
    }
  }
}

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
