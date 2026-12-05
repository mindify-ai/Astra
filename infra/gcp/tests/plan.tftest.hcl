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
    condition     = toset(google_compute_managed_ssl_certificate.this.managed[0].domains) == toset(["app.example.com", "sync.example.com"])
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
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if e.name == "ASTRA_PUBLIC_URL" && e.value == "https://sync.example.com"]) == 1
    error_message = "The relay must know its public URL for the GitHub callback."
  }
  assert {
    condition     = one(google_compute_url_map.https.host_rule).hosts == toset(["sync.example.com"]) && length(one(google_compute_url_map.https.path_matcher).path_rule) == 0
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
    condition     = contains(google_compute_backend_bucket.web.custom_response_headers, "X-Frame-Options: DENY") && contains(google_compute_backend_bucket.web.custom_response_headers, "Content-Security-Policy: frame-ancestors 'none'")
    error_message = "No other site may frame the web app."
  }
  assert {
    condition     = contains(google_compute_backend_bucket.web.custom_response_headers, "Strict-Transport-Security: max-age=31536000; includeSubDomains")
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
    condition     = length(google_secret_manager_secret_iam_member.relay_stripe) == 2
    error_message = "The relay's service account can read both Stripe secrets."
  }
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
    domain          = "goastra.cloud.run"
    web_domain      = ""
    sync_domain     = ""
    create_dns_zone = true
  }

  assert {
    condition     = google_compute_managed_ssl_certificate.this.managed[0].domains == tolist(["goastra.cloud.run"])
    error_message = "One hostname, one certificate domain."
  }
  assert {
    condition     = length(google_compute_url_map.https.host_rule) == 1 && one(google_compute_url_map.https.host_rule).hosts == toset(["goastra.cloud.run"])
    error_message = "The custom domain is the only host rule."
  }
  assert {
    condition     = toset(one(one(google_compute_url_map.https.path_matcher).path_rule).paths) == toset(["/v1/*", "/healthz", "/readyz"])
    error_message = "The relay's API, sync socket and health checks are path-routed to it on the shared hostname."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if contains(["ASTRA_ALLOWED_ORIGINS", "ASTRA_PUBLIC_URL", "ASTRA_WEB_URL"], e.name) && e.value == "https://goastra.cloud.run"]) == 3
    error_message = "Origins, the relay's public URL and the web URL (invites, billing returns) are all the custom domain."
  }
  assert {
    condition     = google_dns_managed_zone.this[0].dns_name == "goastra.cloud.run." && google_dns_managed_zone.this[0].visibility == "public"
    error_message = "create_dns_zone makes a public zone for the domain."
  }
  assert {
    condition     = keys(google_dns_record_set.this) == ["goastra.cloud.run"] && google_dns_record_set.this["goastra.cloud.run"].type == "A"
    error_message = "The domain gets an A record (to the load balancer)."
  }
  assert {
    condition     = google_dns_record_set.caa[0].type == "CAA"
    error_message = "Only the managed certificate's CAs may issue for the domain."
  }
  assert {
    condition     = output.relay_url == "https://goastra.cloud.run" && output.member_setup.stripe_webhook_url == "https://goastra.cloud.run/v1/billing/webhook"
    error_message = "The web app and Stripe reach the relay on the custom domain."
  }
  assert {
    condition     = output.member_setup.github_oauth_callback_url == "https://goastra.cloud.run/v1/auth/redirect/callback"
    error_message = "GitHub's callback is on the custom domain."
  }
}

# The values in environments/goastra.tfvars, with stand-in keys.
run "goastra_deployment" {
  command = plan

  variables {
    domain                         = "goastra.cloud.run"
    web_domain                     = ""
    sync_domain                    = ""
    create_dns_zone                = true
    stripe_pro_price_id            = "price_1UjBcNJhtf8ntAD8kI3jiBiC"
    stripe_portal_configuration_id = "bpc_1UjBcaJhtf8ntAD8dvQJCR2W"
    stripe_secret_key              = "not-a-real-secret"
    stripe_webhook_secret          = "not-a-real-secret-either"
  }

  assert {
    condition     = output.member_setup.member_billing_enabled && output.member_setup.stripe_webhook_url == "https://goastra.cloud.run/v1/billing/webhook"
    error_message = "Astra Member is on, with Stripe's webhook on the custom domain."
  }
  assert {
    condition     = length([for e in google_cloud_run_v2_service.relay.template[0].containers[0].env : e if contains(["STRIPE_PRO_PRICE_ID", "STRIPE_PORTAL_CONFIGURATION_ID"], e.name)]) == 2
    error_message = "The relay gets the price and the portal configuration."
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
