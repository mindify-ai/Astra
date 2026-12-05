# Load-balancer resources gained `count` (none with a *.cloud.run custom URL): keep existing deployments in place.

moved {
  from = google_compute_global_address.lb
  to   = google_compute_global_address.lb[0]
}

moved {
  from = google_compute_region_network_endpoint_group.relay
  to   = google_compute_region_network_endpoint_group.relay[0]
}

moved {
  from = google_compute_security_policy.relay
  to   = google_compute_security_policy.relay[0]
}

moved {
  from = google_compute_backend_service.relay
  to   = google_compute_backend_service.relay[0]
}

moved {
  from = google_compute_url_map.https
  to   = google_compute_url_map.https[0]
}

moved {
  from = google_compute_managed_ssl_certificate.this
  to   = google_compute_managed_ssl_certificate.this[0]
}

moved {
  from = google_compute_target_https_proxy.this
  to   = google_compute_target_https_proxy.this[0]
}

moved {
  from = google_compute_global_forwarding_rule.https
  to   = google_compute_global_forwarding_rule.https[0]
}

moved {
  from = google_compute_url_map.http_redirect
  to   = google_compute_url_map.http_redirect[0]
}

moved {
  from = google_compute_target_http_proxy.redirect
  to   = google_compute_target_http_proxy.redirect[0]
}

moved {
  from = google_compute_global_forwarding_rule.http
  to   = google_compute_global_forwarding_rule.http[0]
}

moved {
  from = google_storage_bucket.web
  to   = google_storage_bucket.web[0]
}

moved {
  from = google_storage_bucket_iam_member.web_public
  to   = google_storage_bucket_iam_member.web_public[0]
}

moved {
  from = google_compute_backend_bucket.web
  to   = google_compute_backend_bucket.web[0]
}

moved {
  from = google_storage_bucket_iam_member.deployer
  to   = google_storage_bucket_iam_member.deployer[0]
}

moved {
  from = google_project_iam_custom_role.cdn_invalidator
  to   = google_project_iam_custom_role.cdn_invalidator[0]
}

moved {
  from = google_project_iam_member.deployer_cdn
  to   = google_project_iam_member.deployer_cdn[0]
}
