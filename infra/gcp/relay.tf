# The sync relay (crates/astra-server) on Cloud Run.
# Long-lived WebSockets: 60-minute request timeout (clients reconnect with backoff), always-allocated CPU so
# keepalive pings run, session affinity. Ingress only through the load balancer, except with a *.cloud.run custom
# URL, which reaches the service directly (the relay rate-limits each IP itself either way).

resource "google_service_account" "relay" {
  account_id   = "${var.name}-relay"
  display_name = "Astra relay (Cloud Run runtime)"
}

resource "google_secret_manager_secret_iam_member" "relay" {
  for_each  = google_secret_manager_secret.this
  secret_id = each.value.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.relay.member
}

resource "google_secret_manager_secret_iam_member" "relay_github" {
  count     = local.github_redirect_flow ? 1 : 0
  secret_id = google_secret_manager_secret.github_client_secret[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.relay.member
}

resource "google_secret_manager_secret_iam_member" "relay_clerk" {
  count     = local.clerk_backend_api ? 1 : 0
  secret_id = google_secret_manager_secret.clerk_secret_key[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.relay.member
}

resource "google_secret_manager_secret_iam_member" "relay_stripe" {
  for_each  = local.stripe_secrets
  secret_id = google_secret_manager_secret.stripe[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.relay.member
}

resource "google_secret_manager_secret_iam_member" "relay_anthropic" {
  count     = local.astra_credit ? 1 : 0
  secret_id = google_secret_manager_secret.anthropic_api_key[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.relay.member
}

resource "google_secret_manager_secret_iam_member" "relay_viorant" {
  count     = local.astra_agent ? 1 : 0
  secret_id = google_secret_manager_secret.viorant_run_key[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.relay.member
}

resource "google_secret_manager_secret_iam_member" "relay_typesafe" {
  count     = local.decisions ? 1 : 0
  secret_id = google_secret_manager_secret.typesafe_api_key[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.relay.member
}

resource "google_project_iam_member" "relay" {
  for_each = toset(["roles/logging.logWriter", "roles/monitoring.metricWriter", "roles/cloudtrace.agent"])
  project  = var.project_id
  role     = each.value
  member   = google_service_account.relay.member
}

resource "google_cloud_run_v2_service" "relay" {
  name                 = local.relay_service
  location             = var.region
  ingress              = local.use_lb ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : "INGRESS_TRAFFIC_ALL"
  deletion_protection  = var.deletion_protection
  invoker_iam_disabled = true # public endpoint; the relay authenticates every connection with its own JWT
  labels               = local.labels

  template {
    service_account                  = google_service_account.relay.email
    timeout                          = "3600s"
    session_affinity                 = true
    max_instance_request_concurrency = 1000
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"

    scaling {
      min_instance_count = var.relay_min_instances
      max_instance_count = var.relay_max_instances
    }

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.this.id
        subnetwork = google_compute_subnetwork.run.id
      }
    }

    containers {
      image = var.relay_image

      ports {
        container_port = 8080
      }

      resources {
        limits            = { cpu = var.relay_cpu, memory = var.relay_memory }
        cpu_idle          = false
        startup_cpu_boost = true
      }

      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.this["database-url"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "ASTRA_JWT_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.this["jwt-secret"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name  = "ASTRA_ALLOWED_ORIGINS"
        value = local.web_url
      }

      # GitHub sends sign-ins back to <this>/v1/auth/redirect/callback.
      env {
        name  = "ASTRA_PUBLIC_URL"
        value = local.relay_url
      }

      # Members: workspace invite links (<this>/#astraInvite=…), and where Stripe Checkout and the billing portal return.
      env {
        name  = "ASTRA_WEB_URL"
        value = local.web_url
      }

      dynamic "env" {
        for_each = local.clerk_backend_api ? ["CLERK_SECRET_KEY"] : []
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.clerk_secret_key[0].secret_id
              version = "latest"
            }
          }
        }
      }

      # Astra Member: Stripe's keys, from Secret Manager.
      dynamic "env" {
        for_each = local.stripe_secrets
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.stripe[env.value].secret_id
              version = "latest"
            }
          }
        }
      }

      # Astra credit: Astra's own Anthropic API key, from Secret Manager.
      dynamic "env" {
        for_each = local.astra_credit ? ["ASTRA_ANTHROPIC_API_KEY"] : []
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.anthropic_api_key[0].secret_id
              version = "latest"
            }
          }
        }
      }

      # Astra Agent on Astra Cloud: Astra's own Viorant run key, from Secret Manager.
      dynamic "env" {
        for_each = local.astra_agent ? ["ASTRA_VIORANT_RUN_KEY"] : []
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.viorant_run_key[0].secret_id
              version = "latest"
            }
          }
        }
      }

      # Topology decisions: Astra's own TypeSafe key, from Secret Manager.
      dynamic "env" {
        for_each = local.decisions ? ["ASTRA_TYPESAFE_API_KEY"] : []
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.typesafe_api_key[0].secret_id
              version = "latest"
            }
          }
        }
      }

      dynamic "env" {
        for_each = local.github_redirect_flow ? ["GITHUB_CLIENT_SECRET"] : []
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.github_client_secret[0].secret_id
              version = "latest"
            }
          }
        }
      }

      env {
        name  = "ASTRA_LOG_FORMAT"
        value = "json"
      }

      env {
        name  = "RUST_LOG"
        value = "info"
      }

      dynamic "env" {
        for_each = { for k, v in {
          GITHUB_CLIENT_ID               = var.github_oauth_client_id
          GITLAB_CLIENT_ID               = var.gitlab_oauth_client_id
          CLERK_PUBLISHABLE_KEY          = var.clerk_publishable_key
          STRIPE_PRO_PRICE_ID            = var.stripe_pro_price_id
          STRIPE_MEMBER_PRO_PRICE_ID     = var.stripe_member_pro_price_id
          STRIPE_MEMBER_MAX_PRICE_ID     = var.stripe_member_max_price_id
          STRIPE_AUTOMATIC_TAX           = var.stripe_automatic_tax ? "true" : ""
          STRIPE_PORTAL_CONFIGURATION_ID = var.stripe_portal_configuration_id
          # New accounts' no-card trial, only with Astra Member on (no Stripe settings at all otherwise).
          STRIPE_TRIAL_DAYS = var.stripe_pro_price_id != "" ? tostring(var.stripe_trial_days) : ""
          # Astra credit amounts, in US dollars. Unset: the relay's own defaults (and no daily cap).
          ASTRA_CREDIT_GRANT_USD          = var.credit_grant_usd == null ? "" : tostring(var.credit_grant_usd)
          ASTRA_CREDIT_MEMBER_MONTHLY_USD = var.credit_member_monthly_usd == null ? "" : tostring(var.credit_member_monthly_usd)
          ASTRA_CREDIT_PRO_MONTHLY_USD    = var.credit_pro_monthly_usd == null ? "" : tostring(var.credit_pro_monthly_usd)
          ASTRA_CREDIT_MAX_MONTHLY_USD    = var.credit_max_monthly_usd == null ? "" : tostring(var.credit_max_monthly_usd)
          ASTRA_CREDIT_DAILY_BUDGET_USD   = var.credit_daily_budget_usd == null ? "" : tostring(var.credit_daily_budget_usd)
          ASTRA_AGENT_DAILY_RUNS          = var.agent_daily_runs == null ? "" : tostring(var.agent_daily_runs)
          ASTRA_DECISIONS_DAILY           = var.decisions_daily == null ? "" : tostring(var.decisions_daily)
          ASTRA_DECISIONS_MODEL           = var.decisions_model == null ? "" : var.decisions_model
          # Who may open the Usage screen. Nobody unless named.
          ASTRA_ADMINS = join(",", var.admins)
          # The cloud sandbox: which job to run, and how much of it each plan gets. Nothing without sandbox_enabled.
          ASTRA_SANDBOX_JOB              = var.sandbox_enabled ? "projects/${var.project_id}/locations/${var.region}/jobs/${local.sandbox_job}" : ""
          ASTRA_SANDBOX_MIN_LEVEL        = var.sandbox_enabled ? var.sandbox_min_level : ""
          ASTRA_SANDBOX_DAILY_MINS       = var.sandbox_enabled ? join(",", [for m in var.sandbox_daily_mins : tostring(m)]) : ""
          ASTRA_SANDBOX_TRIAL_DAILY_MINS = var.sandbox_enabled ? tostring(var.sandbox_trial_daily_mins) : ""
          ASTRA_SANDBOX_IDLE_MINS        = var.sandbox_enabled ? tostring(var.sandbox_idle_mins) : ""
          ASTRA_SANDBOX_SESSION_MINS     = var.sandbox_enabled ? tostring(var.sandbox_session_mins) : ""
          # The load balancer adds its own X-Forwarded-For entry after the client's (the rate limiter's key).
          ASTRA_PROXY_HOPS = local.use_lb ? "2" : ""
        } : k => v if v != "" }
        content {
          name  = env.key
          value = env.value
        }
      }

      startup_probe {
        initial_delay_seconds = 2
        period_seconds        = 3
        timeout_seconds       = 2
        failure_threshold     = 20
        http_get {
          path = "/readyz"
        }
      }

      liveness_probe {
        period_seconds    = 15
        timeout_seconds   = 3
        failure_threshold = 3
        http_get {
          path = "/healthz"
        }
      }
    }
  }

  lifecycle {
    # Astra Member needs all three Stripe settings: Checkout needs the key and the price, and without the webhook
    # secret no subscription would ever turn a member on.
    precondition {
      condition     = length(local.stripe_secrets) == 0 && var.stripe_pro_price_id == "" || length(local.stripe_secrets) == 2 && var.stripe_pro_price_id != ""
      error_message = "Astra Member: set stripe_secret_key, stripe_webhook_secret and stripe_pro_price_id together, or none of them."
    }

    # Pro and Max are sold on top of Sync: their prices alone would sell nothing.
    precondition {
      condition     = var.stripe_pro_price_id != "" || var.stripe_member_pro_price_id == "" && var.stripe_member_max_price_id == ""
      error_message = "Astra Member: stripe_member_pro_price_id and stripe_member_max_price_id need stripe_pro_price_id (Sync) and the Stripe secrets."
    }

    # Each plan has its own Stripe price: one price for two plans would sell one at the other's price.
    precondition {
      condition     = length(compact([var.stripe_pro_price_id, var.stripe_member_pro_price_id, var.stripe_member_max_price_id])) == length(distinct(compact([var.stripe_pro_price_id, var.stripe_member_pro_price_id, var.stripe_member_max_price_id])))
      error_message = "Astra Member: stripe_pro_price_id, stripe_member_pro_price_id and stripe_member_max_price_id must be three different Stripe prices (US$10, US$20 and US$100 a month)."
    }

    # Astra credit is off without the key, so an amount set without it would quietly do nothing.
    precondition {
      condition     = local.astra_credit || var.credit_grant_usd == null && var.credit_member_monthly_usd == null && var.credit_daily_budget_usd == null
      error_message = "Astra credit: credit_grant_usd, credit_member_monthly_usd and credit_daily_budget_usd need anthropic_api_key. Set the key, or leave the amounts unset."
    }

    # Pro and Max allowances pay for the Claude gateway: without its key they do nothing.
    precondition {
      condition     = local.astra_credit || var.credit_pro_monthly_usd == null && var.credit_max_monthly_usd == null
      error_message = "Astra credit: credit_pro_monthly_usd and credit_max_monthly_usd need anthropic_api_key. Set the key, or leave the amounts unset."
    }

    # Astra Agent is off without the run key, so a cap set without it would quietly do nothing.
    precondition {
      condition     = local.astra_agent || var.agent_daily_runs == null
      error_message = "Astra Agent: agent_daily_runs needs viorant_run_key. Set the key, or leave the cap unset."
    }

    # Decisions are off without the key, so a cap or a model set without it would quietly do nothing.
    precondition {
      condition     = local.decisions || var.decisions_daily == null && var.decisions_model == null
      error_message = "Topology decisions: decisions_daily and decisions_model need typesafe_api_key. Set the key, or leave them unset."
    }

    # CI deploys new images (gcloud run deploy); Terraform owns everything else.
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
    ]
  }

  # A revision reads its secrets as it starts: each one needs its value and the relay's access first.
  depends_on = [
    google_secret_manager_secret_iam_member.relay,
    google_secret_manager_secret_iam_member.relay_github,
    google_secret_manager_secret_iam_member.relay_clerk,
    google_secret_manager_secret_iam_member.relay_stripe,
    google_secret_manager_secret_iam_member.relay_anthropic,
    google_secret_manager_secret_iam_member.relay_viorant,
    google_secret_manager_secret_iam_member.relay_typesafe,
    google_secret_manager_secret_version.this,
    google_secret_manager_secret_version.github_client_secret,
    google_secret_manager_secret_version.clerk_secret_key,
    google_secret_manager_secret_version.stripe,
    google_secret_manager_secret_version.anthropic_api_key,
    google_secret_manager_secret_version.viorant_run_key,
    google_secret_manager_secret_version.typesafe_api_key,
  ]
}
