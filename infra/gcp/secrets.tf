# Server secrets. Values also land in Terraform state: keep the state bucket private (see README).

resource "random_password" "jwt" {
  length  = 64
  special = false
}

locals {
  database_url = format(
    "postgres://%s:%s@%s:5432/%s?sslmode=require",
    google_sql_user.astra.name,
    random_password.db.result,
    google_sql_database_instance.this.private_ip_address,
    google_sql_database.astra.name,
  )

  secrets = {
    "database-url" = local.database_url
    "jwt-secret"   = random_password.jwt.result
  }
}

resource "google_secret_manager_secret" "this" {
  for_each  = local.secrets
  secret_id = "${var.name}-${each.key}"
  labels    = local.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_version" "this" {
  for_each    = local.secrets
  secret      = google_secret_manager_secret.this[each.key].id
  secret_data = each.value
}

# The GitHub OAuth app's client secret, only when one is given (it turns on one-click sign-in). Separate from
# `local.secrets` because a sensitive value can't decide `for_each` keys; whether it is set is not secret.
locals {
  github_redirect_flow = nonsensitive(var.github_oauth_client_secret != "")
}

resource "google_secret_manager_secret" "github_client_secret" {
  count     = local.github_redirect_flow ? 1 : 0
  secret_id = "${var.name}-github-client-secret"
  labels    = local.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_version" "github_client_secret" {
  count       = local.github_redirect_flow ? 1 : 0
  secret      = google_secret_manager_secret.github_client_secret[0].id
  secret_data = var.github_oauth_client_secret
}

# The Clerk secret key, only when one is given: the relay then reads each Astra account's name and verified GitHub
# account (linking it to an earlier GitHub sign-in). Clerk sign-in itself needs only the publishable key.
locals {
  clerk_backend_api = nonsensitive(var.clerk_secret_key != "")
}

resource "google_secret_manager_secret" "clerk_secret_key" {
  count     = local.clerk_backend_api ? 1 : 0
  secret_id = "${var.name}-clerk-secret-key"
  labels    = local.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_version" "clerk_secret_key" {
  count       = local.clerk_backend_api ? 1 : 0
  secret      = google_secret_manager_secret.clerk_secret_key[0].id
  secret_data = var.clerk_secret_key
}

# Astra Member through Stripe, only when keys are given: the relay starts Checkout and the billing portal with the
# secret key, and checks Stripe's webhook events with the endpoint's signing secret. Both stay in Secret Manager.
locals {
  stripe_values = {
    STRIPE_SECRET_KEY     = var.stripe_secret_key
    STRIPE_WEBHOOK_SECRET = var.stripe_webhook_secret
  }
  stripe_secrets = toset([for k in keys(local.stripe_values) : k if nonsensitive(local.stripe_values[k] != "")])
}

resource "google_secret_manager_secret" "stripe" {
  for_each  = local.stripe_secrets
  secret_id = "${var.name}-${lower(replace(each.key, "_", "-"))}"
  labels    = local.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_version" "stripe" {
  for_each    = local.stripe_secrets
  secret      = google_secret_manager_secret.stripe[each.key].id
  secret_data = local.stripe_values[each.key]
}

# Astra credit, only when Astra's own Anthropic API key is given: the relay sends Claude requests with it and counts
# their cost against each account's credit. People's own agent keys never come here.
locals {
  astra_credit = nonsensitive(var.anthropic_api_key != "")
}

resource "google_secret_manager_secret" "anthropic_api_key" {
  count     = local.astra_credit ? 1 : 0
  secret_id = "${var.name}-anthropic-api-key"
  labels    = local.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_version" "anthropic_api_key" {
  count       = local.astra_credit ? 1 : 0
  secret      = google_secret_manager_secret.anthropic_api_key[0].id
  secret_data = var.anthropic_api_key
}

# Astra Agent on Astra Cloud, only when Astra's own Viorant run key is given: the relay runs the hosted Astra Agent
# with it (its address is fixed in the relay's code) for Astra Members and their free trial.
locals {
  astra_agent = nonsensitive(var.viorant_run_key != "")
}

resource "google_secret_manager_secret" "viorant_run_key" {
  count     = local.astra_agent ? 1 : 0
  secret_id = "${var.name}-viorant-run-key"
  labels    = local.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_version" "viorant_run_key" {
  count       = local.astra_agent ? 1 : 0
  secret      = google_secret_manager_secret.viorant_run_key[0].id
  secret_data = var.viorant_run_key
}

# Topology decisions on Astra Cloud, only when Astra's own OpenRouter key is given: the relay asks the decision
# model (its address is fixed in the relay's code) how to organise a mission, for Astra Members and their trial.
locals {
  decisions = nonsensitive(var.openrouter_api_key != "")
}

resource "google_secret_manager_secret" "openrouter_api_key" {
  count     = local.decisions ? 1 : 0
  secret_id = "${var.name}-openrouter-api-key"
  labels    = local.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_version" "openrouter_api_key" {
  count       = local.decisions ? 1 : 0
  secret      = google_secret_manager_secret.openrouter_api_key[0].id
  secret_data = var.openrouter_api_key
}
