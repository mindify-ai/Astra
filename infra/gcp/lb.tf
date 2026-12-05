# One global HTTPS load balancer: the web app → bucket + CDN, the relay → Cloud Run. On one custom domain the relay
# is path-routed (/v1/*, /healthz, /readyz); on two hostnames, the sync hostname goes to the relay.

resource "google_compute_global_address" "lb" {
  count = local.use_lb ? 1 : 0

  name = "${var.name}-lb"
}

resource "google_compute_region_network_endpoint_group" "relay" {
  count = local.use_lb ? 1 : 0

  name                  = "${var.name}-relay-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"
  cloud_run {
    service = google_cloud_run_v2_service.relay.name
  }
}

resource "google_compute_security_policy" "relay" {
  count = local.use_lb ? 1 : 0

  name        = "${var.name}-relay"
  description = "Throttle abusive clients before they reach the relay."
  type        = "CLOUD_ARMOR"

  rule {
    action      = "throttle"
    priority    = 1000
    description = "Per-IP request rate"
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = var.rate_limit_per_minute
        interval_sec = 60
      }
    }
  }

  rule {
    action   = "allow"
    priority = 2147483647
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
    description = "Default allow"
  }
}

resource "google_compute_backend_service" "relay" {
  count = local.use_lb ? 1 : 0

  name                  = "${var.name}-relay"
  protocol              = "HTTPS"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  security_policy       = google_compute_security_policy.relay[0].id

  backend {
    group = google_compute_region_network_endpoint_group.relay[0].id
  }

  log_config {
    enable      = true
    sample_rate = 0.1
  }
}

resource "google_compute_url_map" "https" {
  count = local.use_lb ? 1 : 0

  name            = "${var.name}-lb"
  default_service = google_compute_backend_bucket.web[0].id

  # Two hostnames: everything on the sync hostname is the relay.
  dynamic "host_rule" {
    for_each = local.single_host ? [] : [local.sync_domain]
    content {
      hosts        = [host_rule.value]
      path_matcher = "relay"
    }
  }

  dynamic "path_matcher" {
    for_each = local.single_host ? [] : ["relay"]
    content {
      name            = path_matcher.value
      default_service = google_compute_backend_service.relay[0].id
    }
  }

  # One hostname: the relay's paths go to the relay, the rest to the web app.
  dynamic "host_rule" {
    for_each = local.single_host ? [local.web_domain] : []
    content {
      hosts        = [host_rule.value]
      path_matcher = "app"
    }
  }

  dynamic "path_matcher" {
    for_each = local.single_host ? ["app"] : []
    content {
      name            = path_matcher.value
      default_service = google_compute_backend_bucket.web[0].id

      path_rule {
        paths   = local.relay_paths
        service = google_compute_backend_service.relay[0].id
      }
    }
  }
}

resource "google_compute_managed_ssl_certificate" "this" {
  count = local.use_lb ? 1 : 0

  name = "${var.name}-cert-${substr(sha1(join(",", local.domains)), 0, 6)}"

  managed {
    domains = local.domains
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_compute_target_https_proxy" "this" {
  count = local.use_lb ? 1 : 0

  name             = "${var.name}-https"
  url_map          = google_compute_url_map.https[0].id
  ssl_certificates = [google_compute_managed_ssl_certificate.this[0].id]
}

resource "google_compute_global_forwarding_rule" "https" {
  count = local.use_lb ? 1 : 0

  name                  = "${var.name}-https"
  target                = google_compute_target_https_proxy.this[0].id
  ip_address            = google_compute_global_address.lb[0].id
  port_range            = "443"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  labels                = local.labels
}

# Plain HTTP only redirects to HTTPS.
resource "google_compute_url_map" "http_redirect" {
  count = local.use_lb ? 1 : 0

  name = "${var.name}-http-redirect"
  default_url_redirect {
    https_redirect         = true
    redirect_response_code = "MOVED_PERMANENTLY_DEFAULT"
    strip_query            = false
  }
}

resource "google_compute_target_http_proxy" "redirect" {
  count = local.use_lb ? 1 : 0

  name    = "${var.name}-http"
  url_map = google_compute_url_map.http_redirect[0].id
}

resource "google_compute_global_forwarding_rule" "http" {
  count = local.use_lb ? 1 : 0

  name                  = "${var.name}-http"
  target                = google_compute_target_http_proxy.redirect[0].id
  ip_address            = google_compute_global_address.lb[0].id
  port_range            = "80"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  labels                = local.labels
}
