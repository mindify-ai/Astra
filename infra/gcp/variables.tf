variable "project_id" {
  description = "GCP project that hosts Astra."
  type        = string
}

variable "region" {
  description = "Region for Cloud Run, Cloud SQL and Artifact Registry. Pick the one closest to your users."
  type        = string
  default     = "asia-east1"
}

variable "name" {
  description = "Prefix for every resource name."
  type        = string
  default     = "astra"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name))
    error_message = "Use 3-20 lowercase letters, digits or hyphens, starting with a letter."
  }
}

variable "domain" {
  description = <<-EOT
    The custom domain Astra is served on, e.g. astra.example.com. With only this set, one hostname serves
    everything: the web app at its root and the relay at /v1/*, /healthz and /readyz (path routing on the load
    balancer). Set web_domain or sync_domain to split them across hostnames instead.
    A Cloud Run custom URL (NAME.cloud.run, e.g. goastra.cloud.run) maps straight to the relay, which then serves
    the web app itself: no load balancer, certificate or DNS. It must be the one domain, with no DNS settings.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.domain == "" || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$", var.domain))
    error_message = "Use a lowercase hostname without a scheme or path, e.g. goastra.cloud.run."
  }
}

variable "web_domain" {
  description = "Hostname for the web app, e.g. app.example.com. Empty: domain."
  type        = string
  default     = ""

  validation {
    condition     = var.web_domain != "" || var.domain != ""
    error_message = "Set domain (one hostname for everything), or web_domain."
  }
}

variable "sync_domain" {
  description = "Hostname for the sync relay (WebSocket), e.g. sync.example.com. Empty: the web app's hostname, with the relay under /v1."
  type        = string
  default     = ""

  validation {
    condition = !(
      (endswith(var.sync_domain, ".cloud.run") || endswith(coalesce(var.web_domain, var.domain, "-"), ".cloud.run")) &&
      var.sync_domain != "" && var.sync_domain != coalesce(var.web_domain, var.domain, "-")
    )
    error_message = "A *.cloud.run custom URL serves both the web app and the relay: use it as the one domain, not split."
  }
}

variable "dns_zone_name" {
  description = "Existing Cloud DNS managed zone to create A records in. Leave empty to manage DNS elsewhere (or set create_dns_zone)."
  type        = string
  default     = ""
}

variable "create_dns_zone" {
  description = <<-EOT
    Create a public Cloud DNS zone for `domain` (or web_domain) and its A records. Then delegate the domain to the
    zone: add the NS records from output `dns_name_servers` at whoever runs the parent domain.
  EOT
  type        = bool
  default     = false

  validation {
    condition     = !(var.create_dns_zone && var.dns_zone_name != "")
    error_message = "Use either create_dns_zone or dns_zone_name, not both."
  }

  validation {
    condition     = !((var.create_dns_zone || var.dns_zone_name != "") && endswith(coalesce(var.web_domain, var.domain, "-"), ".cloud.run"))
    error_message = "A *.cloud.run custom URL is answered by Google: leave create_dns_zone and dns_zone_name unset."
  }
}

variable "github_repository" {
  description = "owner/repo allowed to deploy through Workload Identity Federation."
  type        = string
  default     = "mindify-ai/Astra"
}

variable "github_deploy_ref" {
  description = "Git ref allowed to deploy (empty allows any ref of the repository)."
  type        = string
  default     = "refs/heads/main"
}

variable "relay_service_name" {
  description = <<-EOT
    The relay's Cloud Run service name. Empty: <name>-relay. Set it to adopt a service that already holds a
    *.cloud.run custom URL: the URL can't move between services without being released (run_url.tf).
  EOT
  type        = string
  default     = ""
}

variable "relay_image" {
  description = "Initial relay image. CI deploys new revisions afterwards; Terraform ignores later image changes."
  type        = string
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "relay_min_instances" {
  description = "Always-on relay instances. Keep >= 1 so WebSocket clients never wait for a cold start."
  type        = number
  default     = 1
}

variable "relay_max_instances" {
  description = <<-EOT
    Maximum relay instances. The relay fans ops out in-process, so every client of a workspace must reach the
    same instance: keep this at 1 until cross-instance fan-out (NATS) ships, then raise it.
  EOT
  type        = number
  default     = 1
}

variable "relay_cpu" {
  description = "vCPU per relay instance."
  type        = string
  default     = "1"
}

variable "relay_memory" {
  description = "Memory per relay instance."
  type        = string
  default     = "512Mi"
}

variable "github_oauth_client_id" {
  description = "GitHub OAuth app client id for sign-in (public value; empty disables GitHub sign-in). The app needs Enable Device Flow for the device-flow fallback."
  type        = string
  default     = ""
}

variable "github_oauth_client_secret" {
  description = "GitHub OAuth app client secret: enables one-click sign-in (the redirect flow). Set the OAuth app's callback URL to https://<sync_domain>/v1/auth/redirect/callback. Kept in Secret Manager. Empty: device flow only."
  type        = string
  default     = ""
  sensitive   = true
}

variable "clerk_publishable_key" {
  description = "Clerk publishable key (public, pk_live_… or pk_test_…): turns on Astra accounts (sign up and log in). The relay derives the Clerk instance from it. Build the web app with the same key as VITE_CLERK_PUBLISHABLE_KEY. Empty: GitHub sign-in only."
  type        = string
  default     = ""
}

variable "clerk_secret_key" {
  description = "Clerk secret key (sk_…), optional: the relay reads each account's name and verified GitHub account, so people who signed in with GitHub before keep their workspace. Kept in Secret Manager."
  type        = string
  default     = ""
  sensitive   = true
}

variable "stripe_secret_key" {
  description = "Stripe secret key (sk_live_… or sk_test_…, or a restricted key with Checkout, billing portal and subscription read access): turns on Astra Member (US$10 a month: syncing through the relay, remote access and monitoring); with it and the price set, the relay syncs only for members. Kept in Secret Manager. Empty: no billing."
  type        = string
  default     = ""
  sensitive   = true
}

variable "stripe_webhook_secret" {
  description = "Signing secret (whsec_…) of the Stripe webhook endpoint https://<sync_domain>/v1/billing/webhook, sending checkout.session.completed and customer.subscription.*. Kept in Secret Manager."
  type        = string
  default     = ""
  sensitive   = true
}

variable "stripe_pro_price_id" {
  description = "The Astra Member Sync price in Stripe (price_…): US$10 a month, recurring. The base membership: Pro and Max need it."
  type        = string
  default     = ""

  validation {
    condition     = var.stripe_pro_price_id == "" || startswith(var.stripe_pro_price_id, "price_")
    error_message = "A Stripe price id starts with price_."
  }
}

variable "stripe_member_pro_price_id" {
  description = "The Astra Member Pro price in Stripe (price_…): US$20 a month, recurring. Empty: Pro is not sold."
  type        = string
  default     = ""

  validation {
    condition     = var.stripe_member_pro_price_id == "" || startswith(var.stripe_member_pro_price_id, "price_")
    error_message = "A Stripe price id starts with price_."
  }
}

variable "stripe_member_max_price_id" {
  description = "The Astra Member Max price in Stripe (price_…): US$100 a month, recurring. Empty: Max is not sold."
  type        = string
  default     = ""

  validation {
    condition     = var.stripe_member_max_price_id == "" || startswith(var.stripe_member_max_price_id, "price_")
    error_message = "A Stripe price id starts with price_."
  }
}

variable "stripe_portal_configuration_id" {
  description = "The billing portal settings for Astra Member (bpc_…). Empty: the Stripe account's default portal. Set it when the account sells other products."
  type        = string
  default     = ""

  validation {
    condition     = var.stripe_portal_configuration_id == "" || startswith(var.stripe_portal_configuration_id, "bpc_")
    error_message = "A billing portal configuration id starts with bpc_."
  }
}


variable "stripe_trial_days" {
  description = "The no-card free trial of Sync, in days, that a new account starts when it signs up. Choosing a plan during it pays from the day it ends. 0 turns the trial off."
  type        = number
  default     = 7

  validation {
    condition     = var.stripe_trial_days >= 0 && var.stripe_trial_days <= 730 && floor(var.stripe_trial_days) == var.stripe_trial_days
    error_message = "A trial is a whole number of days from 0 (off) to 730, Stripe's limit."
  }
}

variable "stripe_automatic_tax" {
  description = "Stripe Tax on Astra Member (Checkout and renewals). Turn on only once the Stripe account's tax settings are complete."
  type        = bool
  default     = false
}

variable "anthropic_api_key" {
  description = "Astra's own Anthropic API key (sk-ant-…): turns on Astra credit, where the relay sends Claude requests with this key and counts their cost against each account's credit. Never a person's own agent key: those stay on their machines. Empty: no Astra credit. Kept in Secret Manager."
  type        = string
  default     = ""
  sensitive   = true
}

variable "viorant_run_key" {
  description = "Astra's own Viorant run key (`vio run-key <agent id>`): turns on Astra Agent on Astra Cloud, which the relay runs with this key for Astra Members and their free trial. The agent's address is fixed in the relay. Empty: no Astra Agent on Astra Cloud. Kept in Secret Manager."
  type        = string
  default     = ""
  sensitive   = true
}

variable "agent_daily_runs" {
  description = "The most Astra Agent runs all people together may start in one UTC day. Unset: no cap. Needs viorant_run_key."
  type        = number
  default     = null

  validation {
    condition     = var.agent_daily_runs == null ? true : var.agent_daily_runs >= 0 && floor(var.agent_daily_runs) == var.agent_daily_runs
    error_message = "A run cap is a whole number, and can't be negative."
  }
}

variable "typesafe_api_key" {
  description = "Astra's own TypeSafe API key, made in TypeSafe's API console: turns on topology decisions on Astra Cloud, where the relay asks the decision model how to organise a mission's agents, for Astra Members and their free trial. The address is fixed in the relay, and the key can only ask that one question. Empty: runner nodes decide by their own rules. Kept in Secret Manager."
  type        = string
  default     = ""
  sensitive   = true
}

variable "decisions_daily" {
  description = "The most topology decisions all people together may ask for in one UTC day. Unset: no cap. Needs typesafe_api_key."
  type        = number
  default     = null

  validation {
    condition     = var.decisions_daily == null ? true : var.decisions_daily >= 0 && floor(var.decisions_daily) == var.decisions_daily
    error_message = "A decision cap is a whole number, and can't be negative."
  }
}

variable "decisions_model" {
  description = "The decision model the relay asks, as TypeSafe names it (a release such as jev-1.14.0). Unset: the one pinned in the relay's code."
  type        = string
  default     = null
}

variable "admins" {
  description = "Person ids that may read how Astra is used (the web app's Usage screen): p-gh-<GitHub login, lowercase> for an account with a verified GitHub login, else p-ck-<Clerk user id>. Empty: nobody."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for a in var.admins : can(regex("^p-(gh|ck|gl)-[A-Za-z0-9_-]+$", a))])
    error_message = "An admin is a person id, such as p-gh-octocat."
  }
}

variable "credit_grant_usd" {
  description = "Astra credit each new account gets once, in US dollars. Unset: the relay's default (5). Needs anthropic_api_key."
  type        = number
  default     = null

  validation {
    condition     = var.credit_grant_usd == null ? true : var.credit_grant_usd >= 0
    error_message = "A credit amount is in US dollars and can't be negative."
  }
}

variable "credit_member_monthly_usd" {
  description = "Astra credit an Astra Member gets each month, in US dollars. Unset: the relay's default (5). Needs anthropic_api_key."
  type        = number
  default     = null

  validation {
    condition     = var.credit_member_monthly_usd == null ? true : var.credit_member_monthly_usd >= 0
    error_message = "A credit amount is in US dollars and can't be negative."
  }
}

variable "credit_pro_monthly_usd" {
  description = "Astra credit a Pro member gets each month, in US dollars. Unset: the relay's default (15). Needs anthropic_api_key."
  type        = number
  default     = null

  validation {
    condition     = var.credit_pro_monthly_usd == null ? true : var.credit_pro_monthly_usd >= 0
    error_message = "A credit amount is in US dollars and can't be negative."
  }
}

variable "credit_max_monthly_usd" {
  description = "Astra credit a Max member gets each month, in US dollars. Unset: the relay's default (90). Needs anthropic_api_key."
  type        = number
  default     = null

  validation {
    condition     = var.credit_max_monthly_usd == null ? true : var.credit_max_monthly_usd >= 0
    error_message = "A credit amount is in US dollars and can't be negative."
  }
}

variable "credit_daily_budget_usd" {
  description = "The most free Astra credit all accounts together may spend in one UTC day, in US dollars. Unset: no cap. Needs anthropic_api_key."
  type        = number
  default     = null

  validation {
    condition     = var.credit_daily_budget_usd == null ? true : var.credit_daily_budget_usd >= 0
    error_message = "A credit amount is in US dollars and can't be negative."
  }
}

variable "gitlab_oauth_client_id" {
  description = "GitLab OAuth app client id for device-flow sign-in (empty disables GitLab sign-in)."
  type        = string
  default     = ""
}

variable "db_tier" {
  description = "Cloud SQL machine tier."
  type        = string
  default     = "db-custom-1-3840"
}

variable "sandbox_enabled" {
  description = "The cloud sandbox: a Cloud Run job the relay runs for one Astra Member at a time, so missions run off their computer. Nothing is billed while no sandbox runs."
  type        = bool
  default     = false
}

variable "sandbox_image" {
  description = "Initial sandbox image (crates/astrad/Dockerfile). CI pushes new ones afterwards; Terraform ignores later image changes."
  type        = string
  default     = "us-docker.pkg.dev/cloudrun/container/job"
}

variable "sandbox_cpu" {
  description = "vCPU per sandbox."
  type        = string
  default     = "1"
}

variable "sandbox_memory" {
  description = "Memory per sandbox. Its disk is memory too: a cloned repository and its build count against this."
  type        = string
  default     = "2Gi"
}

variable "sandbox_min_level" {
  description = "The lowest Astra Member plan that includes the sandbox: sync (US$10), pro or max."
  type        = string
  default     = "sync"

  validation {
    condition     = contains(["sync", "pro", "max"], var.sandbox_min_level)
    error_message = "sandbox_min_level must be sync, pro or max."
  }
}

variable "sandbox_daily_mins" {
  description = "Sandbox minutes a UTC day for Sync, Pro and Max. This is what bounds the cost of a member."
  type        = list(number)
  default     = [60, 180, 720]

  validation {
    condition     = length(var.sandbox_daily_mins) == 3 && alltrue([for m in var.sandbox_daily_mins : m >= 0 && floor(m) == m]) && var.sandbox_daily_mins[0] <= var.sandbox_daily_mins[1] && var.sandbox_daily_mins[1] <= var.sandbox_daily_mins[2]
    error_message = "sandbox_daily_mins must be three whole numbers that never go down: Sync, Pro, Max."
  }
}

variable "sandbox_trial_daily_mins" {
  description = "Sandbox minutes a day on the no-card trial; 0 leaves the trial out."
  type        = number
  default     = 30

  validation {
    condition     = var.sandbox_trial_daily_mins >= 0 && floor(var.sandbox_trial_daily_mins) == var.sandbox_trial_daily_mins
    error_message = "sandbox_trial_daily_mins must be a whole number of minutes, 0 or more."
  }
}

variable "sandbox_idle_mins" {
  description = "A sandbox stops itself after this many minutes with nothing working."
  type        = number
  default     = 15

  validation {
    condition     = var.sandbox_idle_mins >= 1 && floor(var.sandbox_idle_mins) == var.sandbox_idle_mins
    error_message = "sandbox_idle_mins must be a whole number of minutes, 1 or more."
  }
}

variable "sandbox_session_mins" {
  description = "The longest one sandbox run lasts, in minutes (at most 1440: a Cloud Run job task's limit is 24 hours)."
  type        = number
  default     = 240

  validation {
    condition     = var.sandbox_session_mins >= 5 && var.sandbox_session_mins <= 1440 && floor(var.sandbox_session_mins) == var.sandbox_session_mins
    error_message = "sandbox_session_mins must be a whole number of minutes from 5 to 1440."
  }
}

variable "db_high_availability" {
  description = "Regional (failover) Cloud SQL instance. Recommended for production; doubles database cost."
  type        = bool
  default     = false
}

variable "db_disk_gb" {
  description = "Initial Cloud SQL disk size; it grows automatically."
  type        = number
  default     = 20
}

variable "rate_limit_per_minute" {
  description = "Requests per minute allowed from one IP before Cloud Armor throttles it (behind the load balancer; the relay also limits each IP itself)."
  type        = number
  default     = 600
}

variable "deletion_protection" {
  description = "Protect the database and relay from accidental destroy. Turn off only to tear down a test environment."
  type        = bool
  default     = true
}

variable "labels" {
  description = "Labels added to every resource that supports them."
  type        = map(string)
  default     = {}
}
