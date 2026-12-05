locals {
  labels = merge({ app = "astra", managed-by = "terraform" }, var.labels)

  # Hostnames. One custom domain (var.domain) serves both the web app and the relay, path-routed; web_domain and
  # sync_domain split them.
  web_domain  = var.web_domain != "" ? var.web_domain : var.domain
  sync_domain = var.sync_domain != "" ? var.sync_domain : local.web_domain
  single_host = local.web_domain == local.sync_domain
  domains     = distinct([local.web_domain, local.sync_domain])
  web_url     = "https://${local.web_domain}"
  relay_url   = "https://${local.sync_domain}"

  # Relay paths when it shares the web app's hostname. Everything else is the web app.
  relay_paths = ["/v1/*", "/healthz", "/readyz"]

  services = concat(var.create_dns_zone || var.dns_zone_name != "" ? ["dns.googleapis.com"] : [], [
    "artifactregistry.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "compute.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com",
    "sts.googleapis.com",
  ])
}

resource "google_project_service" "this" {
  for_each           = toset(local.services)
  service            = each.value
  disable_on_destroy = false
}

data "google_project" "this" {
  project_id = var.project_id
}
