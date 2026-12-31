# Offline plan checks with mocked providers: `terraform test` (no GCP credentials needed).

mock_provider "google" {
  mock_data "google_project" {
    defaults = { number = "123456789012" }
  }
  mock_resource "google_sql_database_instance" {
    defaults = { private_ip_address = "10.20.0.3", connection_name = "p:asia-east1:astra-pg" }
  }
  mock_resource "google_iam_workload_identity_pool" {
    defaults = { name = "projects/123456789012/locations/global/workloadIdentityPools/astra-github" }
  }
  mock_resource "google_compute_global_address" {
    defaults = { address = "203.0.113.10" }
  }
}

mock_provider "random" {}

variables {
  project_id  = "astra-test"
  web_domain  = "app.example.com"
  sync_domain = "sync.example.com"
}

run "secure_defaults" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.relay.ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
    error_message = "The relay must only be reachable through the load balancer (Cloud Armor in front)."
  }
  assert {
    condition     = google_cloud_run_v2_service.relay.template[0].scaling[0].max_instance_count == 1
    error_message = "Relay fan-out is in-process: one instance until NATS ships."
  }
  assert {
    condition     = google_cloud_run_v2_service.relay.template[0].timeout == "3600s"
    error_message = "WebSockets need the 60-minute request timeout."
  }
  assert {
    condition     = google_cloud_run_v2_service.relay.template[0].containers[0].resources[0].cpu_idle == false
    error_message = "CPU must stay allocated so keepalive pings run between requests."
  }
  assert {
    condition     = google_sql_database_instance.this.settings[0].ip_configuration[0].ipv4_enabled == false
    error_message = "Cloud SQL must have no public IP."
  }
  assert {
    condition     = google_sql_database_instance.this.settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY"
    error_message = "Database connections must use TLS."
  }
  assert {
    condition     = google_sql_database_instance.this.deletion_protection
    error_message = "Production database must be protected from destroy."
  }
  assert {
    condition     = strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "assertion.repository == 'mindify-ai/Astra'")
    error_message = "Only the Astra repository may deploy."
  }
  assert {
    condition     = strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "refs/heads/main")
    error_message = "Only main may deploy by default."
  }
  assert {
    condition     = toset(google_compute_managed_ssl_certificate.this[0].managed[0].domains) == toset(["app.example.com", "sync.example.com"])
    error_message = "One certificate covers both domains."
  }
  assert {
    condition     = length(google_dns_record_set.this) == 0
    error_message = "No DNS records unless a zone is given."
  }
  assert {
    condition     = length(google_secret_manager_secret.github_client_secret) == 0
    error_message = "No GitHub client secret unless one is given (the device flow only)."
  }
  assert {
    condition     = length(google_secret_manager_secret.clerk_secret_key) == 0 && length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if startswith(e.name, "CLERK_")]) == 0
    error_message = "No Clerk settings unless they are given (GitHub sign-in only)."
  }
  assert {
    condition     = length(google_secret_manager_secret.stripe) == 0 && length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if startswith(e.name, "STRIPE_")]) == 0
    error_message = "No Stripe settings unless they are given (no Astra Member billing)."
  }
  assert {
    condition     = length(google_secret_manager_secret.anthropic_api_key) == 0 && length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if startswith(e.name, "ASTRA_ANTHROPIC_") || startswith(e.name, "ASTRA_CREDIT_")]) == 0
    error_message = "No Anthropic key or credit settings unless they are given (no Astra credit)."
  }
  assert {
    condition     = length(google_secret_manager_secret.viorant_run_key) == 0 && length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if startswith(e.name, "ASTRA_VIORANT_") || startswith(e.name, "ASTRA_AGENT_")]) == 0
    error_message = "No Viorant run key or Astra Agent settings unless they are given (no Astra Agent on Astra Cloud)."
  }
  assert {
    condition     = length(google_cloud_run_v2_job.sandbox) == 0 && length(google_service_account.sandbox) == 0 && length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if startswith(e.name, "ASTRA_SANDBOX_")]) == 0 && output.github_actions_variables.GCP_SANDBOX_JOB == ""
    error_message = "No sandbox job, account or settings unless sandbox_enabled (no cloud sandbox)."
  }
  assert {
    condition     = length(google_secret_manager_secret.typesafe_api_key) == 0 && length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if startswith(e.name, "ASTRA_TYPESAFE_") || startswith(e.name, "ASTRA_DECISIONS_")]) == 0
    error_message = "No TypeSafe key or decision settings unless they are given (runner nodes decide by their rules)."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_PUBLIC_URL" && e.value == "https://sync.example.com"]) == 1
    error_message = "The relay must know its public URL for the GitHub callback."
  }
  assert {
    condition     = one(google_compute_url_map.https[0].host_rule).hosts == toset(["sync.example.com"]) && length(one(google_compute_url_map.https[0].path_matcher).path_rule) == 0
    error_message = "With two hostnames, everything on the sync hostname is the relay."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_WEB_URL" && e.value == "https://app.example.com"]) == 1
    error_message = "Invite links and billing returns point at the web app."
  }
  assert {
    condition     = length(google_dns_managed_zone.this) == 0
    error_message = "No DNS zone unless asked for."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_DEV_AUTH"]) == 0
    error_message = "Developer sign-in (ASTRA_DEV_AUTH) must never be set on the deployed relay."
  }
  assert {
    condition     = contains(google_compute_backend_bucket.web[0].custom_response_headers, "X-Frame-Options: DENY") && contains(google_compute_backend_bucket.web[0].custom_response_headers, "Content-Security-Policy: frame-ancestors 'none'")
    error_message = "No other site may frame the web app."
  }
  assert {
    condition     = contains(google_compute_backend_bucket.web[0].custom_response_headers, "Strict-Transport-Security: max-age=31536000; includeSubDomains")
    error_message = "The web app must send HSTS."
  }
}

run "github_one_click_sign_in" {
  command = plan

  variables {
    github_oauth_client_id     = "Ov23liExample"
    github_oauth_client_secret = "not-a-real-secret"
  }

  assert {
    condition     = google_secret_manager_secret.github_client_secret[0].secret_id == "astra-github-client-secret"
    error_message = "The client secret is kept in Secret Manager."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "GITHUB_CLIENT_SECRET" && length(e.value_source) == 1]) == 1
    error_message = "The relay reads the client secret from Secret Manager, never from a plain env value."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "GITHUB_CLIENT_SECRET" && e.value != null && e.value != ""]) == 0
    error_message = "The client secret must not appear as a plain env value."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.relay_github) == 1
    error_message = "The relay's service account can read the client secret."
  }
}

run "clerk_accounts" {
  command = plan

  variables {
    clerk_publishable_key = "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k"
    clerk_secret_key      = "not-a-real-secret"
  }

  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "CLERK_PUBLISHABLE_KEY" && e.value == "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k"]) == 1
    error_message = "The relay gets the publishable key, to find the Clerk instance."
  }
  assert {
    condition     = google_secret_manager_secret.clerk_secret_key[0].secret_id == "astra-clerk-secret-key"
    error_message = "The Clerk secret key is kept in Secret Manager."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "CLERK_SECRET_KEY" && length(e.value_source) == 1 && (e.value == null || e.value == "")]) == 1
    error_message = "The relay reads the Clerk secret key from Secret Manager, never from a plain env value."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.relay_clerk) == 1
    error_message = "The relay's service account can read the Clerk secret key."
  }
}

run "astra_pro_billing" {
  command = plan

  variables {
    stripe_secret_key              = "not-a-real-secret"
    stripe_webhook_secret          = "not-a-real-secret-either"
    stripe_pro_price_id            = "price_example"
    stripe_portal_configuration_id = "bpc_example"
  }

  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "STRIPE_PORTAL_CONFIGURATION_ID" && e.value == "bpc_example"]) == 1
    error_message = "MANAGE BILLING opens Astra Member's own billing portal."
  }

  assert {
    condition     = toset([for s in google_secret_manager_secret.stripe : s.secret_id]) == toset(["astra-stripe-secret-key", "astra-stripe-webhook-secret"])
    error_message = "Both Stripe secrets are kept in Secret Manager."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if startswith(e.name, "STRIPE_") && e.name != "STRIPE_PRO_PRICE_ID" && length(e.value_source) == 1 && (e.value == null || e.value == "")]) == 2
    error_message = "The relay reads the Stripe keys from Secret Manager, never from plain env values."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "STRIPE_PRO_PRICE_ID" && e.value == "price_example"]) == 1
    error_message = "The relay gets the Astra Member price."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "STRIPE_TRIAL_DAYS" && e.value == "7"]) == 1
    error_message = "First-time members get a 7-day free trial by default."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.relay_stripe) == 2
    error_message = "The relay's service account can read both Stripe secrets."
  }
}

# Three levels: Sync ($10), Pro ($20) and Max ($100), with the no-card trial new accounts start at sign-up.
run "astra_member_levels" {
  command = plan

  variables {
    stripe_secret_key          = "not-a-real-secret"
    stripe_webhook_secret      = "not-a-real-secret-either"
    stripe_pro_price_id        = "price_sync"
    stripe_member_pro_price_id = "price_pro"
    stripe_member_max_price_id = "price_max"
  }

  assert {
    condition     = { for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e.name => e.value if endswith(e.name, "_PRICE_ID") } == { STRIPE_PRO_PRICE_ID = "price_sync", STRIPE_MEMBER_PRO_PRICE_ID = "price_pro", STRIPE_MEMBER_MAX_PRICE_ID = "price_max" }
    error_message = "The relay gets each level's price."
  }
  assert {
    condition     = output.member_setup.member_levels_sold == tolist(["sync", "pro", "max"])
    error_message = "All three levels are sold."
  }
}

run "each_level_has_its_own_price" {
  command = plan

  variables {
    stripe_secret_key          = "not-a-real-secret"
    stripe_webhook_secret      = "not-a-real-secret-either"
    stripe_pro_price_id        = "price_sync"
    stripe_member_pro_price_id = "price_sync"
  }

  expect_failures = [google_cloud_run_v2_service.relay]
}

run "pro_and_max_need_sync" {
  command = plan

  variables {
    stripe_member_max_price_id = "price_max"
  }

  expect_failures = [google_cloud_run_v2_service.relay]
}

# Pro and Max members get larger monthly allowances of Astra credit.
run "plan_allowances" {
  command = plan

  variables {
    anthropic_api_key      = "sk-ant-test"
    credit_pro_monthly_usd = 20
    credit_max_monthly_usd = 120
  }

  assert {
    condition     = { for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e.name => e.value if contains(["ASTRA_CREDIT_PRO_MONTHLY_USD", "ASTRA_CREDIT_MAX_MONTHLY_USD"], e.name) } == { ASTRA_CREDIT_PRO_MONTHLY_USD = "20", ASTRA_CREDIT_MAX_MONTHLY_USD = "120" }
    error_message = "The relay gets the Pro and Max allowances."
  }
}

run "plan_allowances_need_the_anthropic_key" {
  command = plan

  variables {
    credit_pro_monthly_usd = 20
  }

  expect_failures = [google_cloud_run_v2_service.relay]
}

run "astra_credit" {
  command = plan

  variables {
    anthropic_api_key         = "sk-ant-test"
    credit_grant_usd          = 5
    credit_member_monthly_usd = 7.5
    credit_daily_budget_usd   = 200
  }

  assert {
    condition     = google_secret_manager_secret.anthropic_api_key[0].secret_id == "astra-anthropic-api-key"
    error_message = "Astra's Anthropic API key is kept in Secret Manager."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_ANTHROPIC_API_KEY"]) == 1 && length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_ANTHROPIC_API_KEY" && length(e.value_source) == 1 && (e.value == null || e.value == "")]) == 1
    error_message = "The relay reads the Anthropic API key from Secret Manager, never from plain env values."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.relay_anthropic) == 1
    error_message = "The relay's service account can read the Anthropic API key."
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e.name => e.value if startswith(e.name, "ASTRA_CREDIT_") } == { ASTRA_CREDIT_GRANT_USD = "5", ASTRA_CREDIT_MEMBER_MONTHLY_USD = "7.5", ASTRA_CREDIT_DAILY_BUDGET_USD = "200" }
    error_message = "The relay gets the credit amounts as plain values, in US dollars."
  }
}

run "cloud_sandbox" {
  command = plan

  variables {
    sandbox_enabled    = true
    sandbox_min_level  = "pro"
    sandbox_daily_mins = [0, 120, 600]
  }

  assert {
    condition     = google_cloud_run_v2_job.sandbox[0].name == "astra-sandbox" && google_cloud_run_v2_job.sandbox[0].template[0].template[0].max_retries == 0
    error_message = "The sandbox is one Cloud Run job, and an execution that stops is not started again."
  }
  assert {
    condition     = length(google_cloud_run_v2_job.sandbox[0].template[0].template[0].vpc_access) == 0 && length(google_cloud_run_v2_job.sandbox[0].template[0].template[0].containers[0].env) == 0
    error_message = "A sandbox is not on the VPC (no database, nothing private) and is given no secret or setting by Terraform."
  }
  assert {
    condition     = google_service_account.sandbox[0].account_id == "astra-sandbox" && google_service_account.sandbox[0].account_id != google_service_account.relay.account_id
    error_message = "A sandbox runs as its own account, never as the relay."
  }
  assert {
    condition     = google_cloud_run_v2_job_iam_member.relay_runs_sandbox[0].role == "roles/run.developer" && google_cloud_run_v2_job_iam_member.relay_runs_sandbox[0].name == "astra-sandbox"
    error_message = "The relay may run and cancel executions of the sandbox job only."
  }
  assert {
    condition = { for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e.name => e.value if startswith(e.name, "ASTRA_SANDBOX_") } == {
      ASTRA_SANDBOX_JOB              = "projects/astra-test/locations/asia-east1/jobs/astra-sandbox"
      ASTRA_SANDBOX_MIN_LEVEL        = "pro"
      ASTRA_SANDBOX_DAILY_MINS       = "0,120,600"
      ASTRA_SANDBOX_TRIAL_DAILY_MINS = "30"
      ASTRA_SANDBOX_IDLE_MINS        = "15"
      ASTRA_SANDBOX_SESSION_MINS     = "240"
    }
    error_message = "The relay is told which job to run and each plan's daily minutes."
  }
  assert {
    condition     = output.github_actions_variables.GCP_SANDBOX_JOB == "astra-sandbox"
    error_message = "CI learns the job's name, to put new sandbox images on it."
  }
}

run "astra_agent" {
  command = plan

  variables {
    viorant_run_key  = "vio-test"
    agent_daily_runs = 500
  }

  assert {
    condition     = google_secret_manager_secret.viorant_run_key[0].secret_id == "astra-viorant-run-key"
    error_message = "Astra's Viorant run key is kept in Secret Manager."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_VIORANT_RUN_KEY" && length(e.value_source) == 1 && (e.value == null || e.value == "")]) == 1
    error_message = "The relay reads the Viorant run key from Secret Manager, never from plain env values."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.relay_viorant) == 1
    error_message = "The relay's service account can read the Viorant run key."
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e.name => e.value if startswith(e.name, "ASTRA_AGENT_") } == { ASTRA_AGENT_DAILY_RUNS = "500" }
    error_message = "The relay gets the daily run cap as a plain value, and no agent address: that is fixed in its code."
  }
}

run "decisions" {
  command = plan

  variables {
    typesafe_api_key = "ts-test"
    decisions_daily  = 2000
  }

  assert {
    condition     = google_secret_manager_secret.typesafe_api_key[0].secret_id == "astra-typesafe-api-key"
    error_message = "Astra's TypeSafe key is kept in Secret Manager."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_TYPESAFE_API_KEY" && length(e.value_source) == 1 && (e.value == null || e.value == "")]) == 1
    error_message = "The relay reads the TypeSafe key from Secret Manager, never from plain env values."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.relay_typesafe) == 1
    error_message = "The relay's service account can read the TypeSafe key."
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e.name => e.value if startswith(e.name, "ASTRA_DECISIONS_") } == { ASTRA_DECISIONS_DAILY = "2000" }
    error_message = "The relay gets the daily decision cap as a plain value, and no model or address unless one is set: both are fixed in its code."
  }
}

run "admins" {
  command = plan

  variables {
    admins = ["p-gh-octocat", "p-ck-user_1"]
  }

  assert {
    condition     = [for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e.value if e.name == "ASTRA_ADMINS"] == ["p-gh-octocat,p-ck-user_1"]
    error_message = "The relay is told who may read usage."
  }
}

run "no_admins_by_default" {
  command = plan

  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_ADMINS"]) == 0
    error_message = "Nobody may read usage unless named."
  }
}

run "an_admin_is_a_person_id" {
  command = plan

  variables {
    admins = ["octocat"]
  }

  expect_failures = [var.admins]
}

run "decision_cap_needs_the_key" {
  command = plan

  variables {
    decisions_daily = 100
  }

  expect_failures = [google_cloud_run_v2_service.relay]
}

run "astra_agent_cap_needs_the_key" {
  command = plan

  variables {
    agent_daily_runs = 500
  }

  expect_failures = [google_cloud_run_v2_service.relay]
}

# The key alone turns Astra credit on: the relay keeps its own default amounts, and there is no daily cap.
run "astra_credit_with_the_relays_defaults" {
  command = plan

  variables {
    anthropic_api_key = "sk-ant-test"
  }

  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_ANTHROPIC_API_KEY"]) == 1 && length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if startswith(e.name, "ASTRA_CREDIT_")]) == 0
    error_message = "An unset credit amount is not sent, so the relay uses its default."
  }
}

run "astra_credit_amounts_need_the_key" {
  command = plan

  variables {
    credit_daily_budget_usd = 200
  }

  expect_failures = [google_cloud_run_v2_service.relay]
}

run "rejects_a_negative_credit_amount" {
  command = plan
  variables {
    anthropic_api_key = "sk-ant-test"
    credit_grant_usd  = -1
  }
  expect_failures = [var.credit_grant_usd]
}

run "dns_and_scale_out" {
  command = plan

  variables {
    dns_zone_name        = "example-com"
    relay_max_instances  = 4
    db_high_availability = true
    github_deploy_ref    = ""
  }

  override_data {
    target = data.google_dns_managed_zone.this[0]
    values = { name = "example-com" }
  }

  assert {
    condition     = length(google_dns_record_set.this) == 2
    error_message = "Both domains get A records."
  }
  assert {
    condition     = google_sql_database_instance.this.settings[0].availability_type == "REGIONAL"
    error_message = "HA switches the database to regional."
  }
  assert {
    condition     = !strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "assertion.ref")
    error_message = "An empty deploy ref allows any ref."
  }
}

run "one_custom_domain" {
  command = plan

  variables {
    domain          = "astra.example.com"
    web_domain      = ""
    sync_domain     = ""
    create_dns_zone = true
  }

  assert {
    condition     = google_compute_managed_ssl_certificate.this[0].managed[0].domains == tolist(["astra.example.com"])
    error_message = "One hostname, one certificate domain."
  }
  assert {
    condition     = length(google_compute_url_map.https[0].host_rule) == 1 && one(google_compute_url_map.https[0].host_rule).hosts == toset(["astra.example.com"])
    error_message = "The custom domain is the only host rule."
  }
  assert {
    condition     = toset(one(one(google_compute_url_map.https[0].path_matcher).path_rule).paths) == toset(["/v1/*", "/healthz", "/readyz"])
    error_message = "The relay's API, sync socket and health checks are path-routed to it on the shared hostname."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if contains(["ASTRA_ALLOWED_ORIGINS", "ASTRA_PUBLIC_URL", "ASTRA_WEB_URL"], e.name) && e.value == "https://astra.example.com"]) == 3
    error_message = "Origins, the relay's public URL and the web URL (invites, billing returns) are all the custom domain."
  }
  assert {
    condition     = google_dns_managed_zone.this[0].dns_name == "astra.example.com." && google_dns_managed_zone.this[0].visibility == "public"
    error_message = "create_dns_zone makes a public zone for the domain."
  }
  assert {
    condition     = keys(google_dns_record_set.this) == ["astra.example.com"] && google_dns_record_set.this["astra.example.com"].type == "A"
    error_message = "The domain gets an A record (to the load balancer)."
  }
  assert {
    condition     = google_dns_record_set.caa[0].type == "CAA"
    error_message = "Only the managed certificate's CAs may issue for the domain."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_PROXY_HOPS" && e.value == "2"]) == 1
    error_message = "Behind the load balancer, the rate limiter skips the balancer's own X-Forwarded-For entry."
  }
}

# A Cloud Run custom URL: straight to the relay, which serves the web app; no load balancer, certificate or DNS.
run "cloud_run_custom_url" {
  command = plan

  variables {
    domain      = "goastra.cloud.run"
    web_domain  = ""
    sync_domain = ""
  }

  assert {
    condition     = output.cloud_run_url.url == "https://goastra.cloud.run" && output.cloud_run_url.service == "astra-relay"
    error_message = "The custom URL is reported with the service its mapping must point at."
  }
  assert {
    condition     = google_cloud_run_v2_service.relay.ingress == "INGRESS_TRAFFIC_ALL"
    error_message = "A custom URL reaches the service directly, so ingress is open (the relay rate-limits each IP)."
  }
  assert {
    condition     = length(google_compute_global_address.lb) == 0 && length(google_compute_url_map.https) == 0 && length(google_compute_managed_ssl_certificate.this) == 0 && length(google_compute_backend_service.relay) == 0
    error_message = "No load balancer or certificate: Google answers for the name."
  }
  assert {
    condition     = length(google_storage_bucket.web) == 0 && length(google_compute_backend_bucket.web) == 0
    error_message = "No web bucket: the relay image carries the web app."
  }
  assert {
    condition     = length(google_dns_managed_zone.this) == 0 && length(google_dns_record_set.this) == 0
    error_message = "No DNS: the name is Google's to answer."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_PROXY_HOPS"]) == 0
    error_message = "Cloud Run directly: one X-Forwarded-For hop, the relay's default."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if contains(["ASTRA_ALLOWED_ORIGINS", "ASTRA_PUBLIC_URL", "ASTRA_WEB_URL"], e.name) && e.value == "https://goastra.cloud.run"]) == 3
    error_message = "Origins, the relay's public URL and the web URL are all the custom URL."
  }
  assert {
    condition     = output.relay_url == "https://goastra.cloud.run" && output.member_setup.github_oauth_callback_url == "https://goastra.cloud.run/v1/auth/redirect/callback"
    error_message = "The web app, desktop and GitHub reach the relay on the custom URL."
  }
  assert {
    condition     = output.load_balancer_ip == null && output.web_bucket == null && output.image_build_args.VITE_ASTRA_RELAY_URL == "https://goastra.cloud.run"
    error_message = "Outputs describe a deployment without a load balancer, and the image's web build points at the custom URL."
  }
}

run "cloud_run_custom_url_takes_no_dns" {
  command = plan
  variables {
    domain          = "goastra.cloud.run"
    web_domain      = ""
    sync_domain     = ""
    create_dns_zone = true
  }
  expect_failures = [var.create_dns_zone]
}

run "cloud_run_custom_url_is_not_split" {
  command = plan
  variables {
    web_domain  = "app.example.com"
    sync_domain = "goastra.cloud.run"
  }
  expect_failures = [var.sync_domain]
}

# The values in environments/goastra.tfvars, with stand-in keys.
run "goastra_deployment" {
  command = plan

  variables {
    domain                         = "goastra.cloud.run"
    web_domain                     = ""
    sync_domain                    = ""
    stripe_pro_price_id            = "price_1UjBcNJhtf8ntAD8kI3jiBiC"
    stripe_member_pro_price_id     = "price_1UmmUdJhtf8ntAD8MGlMf6A7"
    stripe_member_max_price_id     = "price_1UmmUjJhtf8ntAD8GFtcBWcu"
    stripe_portal_configuration_id = "bpc_1UjBcaJhtf8ntAD8dvQJCR2W"
    stripe_secret_key              = "not-a-real-secret"
    stripe_webhook_secret          = "not-a-real-secret-either"
    relay_service_name             = "astra-cloud-service"
    clerk_publishable_key          = "pk_test_aGVscGZ1bC1icmVhbS0zMTIwLmNsZXJrLmFjY291bnRzLmRldiQ"
    clerk_secret_key               = "not-a-real-secret"
  }

  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "CLERK_PUBLISHABLE_KEY"]) == 1 && output.image_build_args.VITE_CLERK_PUBLISHABLE_KEY == "pk_test_aGVscGZ1bC1icmVhbS0zMTIwLmNsZXJrLmFjY291bnRzLmRldiQ"
    error_message = "Astra accounts are on: the relay and the web build share the publishable key."
  }

  assert {
    condition     = output.member_setup.member_billing_enabled && output.member_setup.stripe_webhook_url == "https://goastra.cloud.run/v1/billing/webhook"
    error_message = "Astra Member is on, with Stripe's webhook on the custom URL."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if contains(["STRIPE_PRO_PRICE_ID", "STRIPE_PORTAL_CONFIGURATION_ID"], e.name)]) == 2
    error_message = "The relay gets the price and the portal configuration."
  }
  assert {
    condition     = output.member_setup.member_levels_sold == tolist(["sync", "pro", "max"])
    error_message = "goastra.cloud.run sells Sync, Pro and Max."
  }
  assert {
    condition     = google_cloud_run_v2_service.relay.name == "astra-cloud-service" && google_cloud_run_v2_service.relay.ingress == "INGRESS_TRAFFIC_ALL"
    error_message = "The relay is the service goastra.cloud.run is mapped to, open to it."
  }
}

run "member_billing_needs_every_stripe_setting" {
  command = plan

  variables {
    stripe_secret_key   = "not-a-real-secret"
    stripe_pro_price_id = "price_example"
  }

  expect_failures = [google_cloud_run_v2_service.relay]
}

run "rejects_a_non_price_id" {
  command = plan
  variables {
    stripe_pro_price_id = "prod_Vkh0ZwRyQQIWS0"
  }
  expect_failures = [var.stripe_pro_price_id]
}

run "requires_a_domain" {
  command = plan
  variables {
    web_domain  = ""
    sync_domain = ""
  }
  expect_failures = [var.web_domain]
}

run "rejects_bad_name" {
  command = plan
  variables {
    name = "Astra_Prod"
  }
  expect_failures = [var.name]
}
