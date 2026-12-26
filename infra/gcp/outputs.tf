output "load_balancer_ip" {
  description = "Point the domain's A records here (done for you with dns_zone_name or create_dns_zone). Null with a *.cloud.run custom URL."
  value       = local.use_lb ? google_compute_global_address.lb[0].address : null
}

output "web_url" {
  value = local.web_url
}

output "relay_url" {
  description = "Build the web app with VITE_ASTRA_RELAY_URL set to this."
  value       = local.relay_url
}

output "web_bucket" {
  description = "Upload the web build here. Null with a *.cloud.run custom URL: the relay image carries the web app."
  value       = local.use_lb ? google_storage_bucket.web[0].name : null
}

output "image_build_args" {
  description = "Build arguments for the relay image (crates/astra-server/Dockerfile), which carries the web app. Public values."
  value = {
    VITE_ASTRA_RELAY_URL       = local.relay_url
    VITE_CLERK_PUBLISHABLE_KEY = var.clerk_publishable_key
  }
}

output "image_repository" {
  description = "Push relay images here."
  value       = "${google_artifact_registry_repository.this.location}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.this.repository_id}"
}

output "relay_service" {
  value = google_cloud_run_v2_service.relay.name
}

output "url_map" {
  description = "For CDN invalidation after web deploys. Null with a *.cloud.run custom URL."
  value       = local.use_lb ? google_compute_url_map.https[0].name : null
}

output "database_instance" {
  value = google_sql_database_instance.this.connection_name
}

output "github_actions_variables" {
  description = "Set these as GitHub repository variables (Settings → Secrets and variables → Actions → Variables)."
  value = {
    GCP_PROJECT_ID   = var.project_id
    GCP_REGION       = var.region
    GCP_WIF_PROVIDER = google_iam_workload_identity_pool_provider.github.name
    GCP_DEPLOY_SA    = google_service_account.deployer.email
    GCP_IMAGE_REPO   = "${google_artifact_registry_repository.this.location}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.this.repository_id}"
    GCP_RELAY        = google_cloud_run_v2_service.relay.name
    GCP_WEB_BUCKET   = local.use_lb ? google_storage_bucket.web[0].name : ""
    GCP_URL_MAP      = local.use_lb ? google_compute_url_map.https[0].name : ""
    GCP_BUILD_SA     = google_service_account.builder.email
    GCP_BUILD_BUCKET = google_storage_bucket.build.name
    ASTRA_RELAY_URL  = local.relay_url
    # Empty without sandbox_enabled: the deploy then builds no sandbox image.
    GCP_SANDBOX_JOB = var.sandbox_enabled ? google_cloud_run_v2_job.sandbox[0].name : ""
  }
}

output "dns_name_servers" {
  description = "With create_dns_zone: add these as NS records for the domain where its parent domain's DNS is run."
  value       = local.use_lb && var.create_dns_zone ? google_dns_managed_zone.this[0].name_servers : []
}

output "member_setup" {
  description = "Where to point GitHub, Stripe and Clerk so sign-in, invites and Astra Member work on this domain."
  value = {
    github_oauth_callback_url = "${local.relay_url}/v1/auth/redirect/callback"
    stripe_webhook_url        = "${local.relay_url}/v1/billing/webhook"
    stripe_webhook_events     = ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "customer.subscription.paused", "customer.subscription.resumed"]
    invite_link_base          = "${local.web_url}/#astraInvite="
    billing_return_url        = "${local.web_url}/settings"
    clerk_allowed_origin      = local.web_url
    member_billing_enabled    = length(local.stripe_secrets) == 2 && var.stripe_pro_price_id != ""
    member_levels_sold        = length(local.stripe_secrets) == 2 && var.stripe_pro_price_id != "" ? concat(["sync"], var.stripe_member_pro_price_id != "" ? ["pro"] : [], var.stripe_member_max_price_id != "" ? ["max"] : []) : []
  }
}

output "cloud_run_url" {
  description = "With a *.cloud.run custom URL: the URL and the service its mapping must point at (run_url.tf). Null otherwise."
  value       = local.cloud_run_url ? { url = local.web_url, service = google_cloud_run_v2_service.relay.name } : null
}
