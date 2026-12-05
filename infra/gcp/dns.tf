# DNS for the custom domain, optional:
# - dns_zone_name: A records in an existing Cloud DNS zone;
# - create_dns_zone: a new public zone for the domain, then delegate it with output `dns_name_servers`;
# - neither: point every hostname at output `load_balancer_ip` wherever the domain's DNS lives.
# A *.cloud.run custom URL needs none of this: Google answers for it (run_url.tf).

resource "google_dns_managed_zone" "this" {
  count       = local.use_lb && var.create_dns_zone ? 1 : 0
  name        = "${var.name}-${substr(sha1(local.web_domain), 0, 6)}"
  dns_name    = "${local.web_domain}."
  description = "Astra: ${local.web_domain}"
  visibility  = "public"
  labels      = local.labels

  depends_on = [google_project_service.this]
}

data "google_dns_managed_zone" "this" {
  count = var.dns_zone_name == "" ? 0 : 1
  name  = var.dns_zone_name
}

locals {
  dns_zone = var.create_dns_zone ? google_dns_managed_zone.this[0].name : (var.dns_zone_name == "" ? "" : data.google_dns_managed_zone.this[0].name)
  # Hostnames the zone holds: all of them for an existing zone; for a new zone, those inside the domain.
  dns_hosts = var.create_dns_zone ? [for d in local.domains : d if d == local.web_domain || endswith(d, ".${local.web_domain}")] : local.domains
}

resource "google_dns_record_set" "this" {
  for_each     = local.use_lb && (var.create_dns_zone || var.dns_zone_name != "") ? toset(local.dns_hosts) : toset([])
  managed_zone = local.dns_zone
  name         = "${each.value}."
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_global_address.lb[0].address]
}

# Only Google may issue certificates for the domain (the load balancer's managed certificate).
resource "google_dns_record_set" "caa" {
  count        = local.use_lb && var.create_dns_zone ? 1 : 0
  managed_zone = local.dns_zone
  name         = "${local.web_domain}."
  type         = "CAA"
  ttl          = 3600
  rrdatas      = ["0 issue \"pki.goog\"", "0 issue \"letsencrypt.org\""]
}
