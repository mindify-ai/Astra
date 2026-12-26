# The cloud sandbox (crates/astra-server/src/sandbox.rs): a Cloud Run job whose container is astrad. The relay
# runs one execution of it for one Astra Member at a time, signed in as that person, and nothing is billed
# while none runs. An execution ends by itself: astrad exits after sandbox_idle_mins with nothing working, and
# Cloud Run stops it at the timeout the relay sets (the person's daily allowance, at most sandbox_session_mins).
#
# It is a sandbox in the plain sense: its service account has no role at all, it is not on the VPC (so it cannot
# reach the database or anything private), it holds no secret, and its disk is gone when it stops. It reaches the
# relay the way any runner node does, over the public address.

locals {
  sandbox_job = "${var.name}-sandbox"
}

resource "google_service_account" "sandbox" {
  count        = var.sandbox_enabled ? 1 : 0
  account_id   = "${var.name}-sandbox"
  display_name = "Astra cloud sandbox (no roles)"
}

resource "google_cloud_run_v2_job" "sandbox" {
  count               = var.sandbox_enabled ? 1 : 0
  name                = local.sandbox_job
  location            = var.region
  deletion_protection = false
  labels              = local.labels

  template {
    task_count  = 1
    parallelism = 1

    template {
      service_account       = google_service_account.sandbox[0].email
      execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
      # A sandbox that stops is not started again: its disk is gone, and the person starts the next one.
      max_retries = 0
      # The relay sets a shorter timeout on each execution; this is only the ceiling.
      timeout = "${var.sandbox_session_mins * 60}s"

      containers {
        image = var.sandbox_image

        resources {
          limits = { cpu = var.sandbox_cpu, memory = var.sandbox_memory }
        }
      }
    }
  }

  lifecycle {
    # CI pushes new images (gcloud run jobs update); Terraform owns everything else.
    ignore_changes = [
      template[0].template[0].containers[0].image,
      client,
      client_version,
    ]
  }

  depends_on = [google_project_service.this]
}

# The relay runs executions with its own settings for each person (run.jobs.runWithOverrides) and cancels them:
# on this job only.
resource "google_cloud_run_v2_job_iam_member" "relay_runs_sandbox" {
  count    = var.sandbox_enabled ? 1 : 0
  name     = google_cloud_run_v2_job.sandbox[0].name
  location = google_cloud_run_v2_job.sandbox[0].location
  role     = "roles/run.developer"
  member   = google_service_account.relay.member
}

# Running the job means acting as its account, which can do nothing.
resource "google_service_account_iam_member" "relay_act_as_sandbox" {
  count              = var.sandbox_enabled ? 1 : 0
  service_account_id = google_service_account.sandbox[0].name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.relay.member
}

# CI puts new sandbox images on the job (only this job).
resource "google_cloud_run_v2_job_iam_member" "deployer_sandbox" {
  count    = var.sandbox_enabled ? 1 : 0
  name     = google_cloud_run_v2_job.sandbox[0].name
  location = google_cloud_run_v2_job.sandbox[0].location
  role     = "roles/run.developer"
  member   = google_service_account.deployer.member
}

resource "google_service_account_iam_member" "deployer_act_as_sandbox" {
  count              = var.sandbox_enabled ? 1 : 0
  service_account_id = google_service_account.sandbox[0].name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.deployer.member
}
