# Deploy Astra to Google Cloud

The short version. The Terraform module, its resources and day-2 operations are described in
[`infra/gcp/README.md`](../infra/gcp/README.md).

This deploys the **sync relay** (Cloud Run with Cloud SQL) and the **web app** (Cloud Storage with Cloud CDN)
behind one HTTPS load balancer. Agents and their keys never run here: they stay on desktops and `astrad` hosts.

## Before you start

- The `gcloud` CLI, signed in (`gcloud auth login` and `gcloud auth application-default login`).
- Terraform 1.9 or later.
- A GCP project with billing linked (`gcloud billing projects link YOUR_PROJECT --billing-account=XXXXXX-XXXXXX-XXXXXX`),
  and Owner (or equivalent) on it.
- Two hostnames whose DNS you control: one for the web app (`web_domain`, e.g. `app.example.com`) and one for the
  relay (`sync_domain`, e.g. `sync.example.com`).
- Admin on the GitHub repository, to set Actions variables. Deploying from a fork? Set `github_repository` to it.

## Steps

Run these from `infra/gcp`.

**1. Create a private state bucket** (once per project). State holds the generated database password and JWT secret.

```bash
gcloud storage buckets create gs://YOUR_PROJECT-astra-tfstate --project YOUR_PROJECT --location asia-east1 --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update gs://YOUR_PROJECT-astra-tfstate --versioning
```

**2. Configure.** Copy the examples, then set `bucket` in `backend.hcl` and `project_id`, `region`, `web_domain` and
`sync_domain` in `terraform.tfvars`. Both files are git-ignored.

```bash
cp backend.hcl.example backend.hcl && cp terraform.tfvars.example terraform.tfvars
```

**3. Apply.** The first apply runs the relay with a placeholder image until CI deploys the real one.

```bash
terraform init -backend-config=backend.hcl
terraform apply
```

**4. DNS and certificate.** Point A records for both domains at the load balancer. Terraform does this for you if you
set `dns_zone_name` to a Cloud DNS zone. The managed certificate turns active once DNS resolves, usually within 15–60
minutes.

```bash
terraform output load_balancer_ip
```

**5. GitHub variables.** Copy every entry of this output into the repository's **Settings → Secrets and variables →
Actions → Variables**: `GCP_PROJECT_ID`, `GCP_REGION`, `GCP_WIF_PROVIDER`, `GCP_DEPLOY_SA`, `GCP_IMAGE_REPO`,
`GCP_RELAY`, `GCP_WEB_BUCKET`, `GCP_URL_MAP` and `ASTRA_RELAY_URL`. None of them is a secret; deploys use Workload
Identity Federation, so no keys exist.

```bash
terraform output github_actions_variables
```

**6. Deploy.** Run **Deploy to GCP** by hand from the Actions tab, on `main`. After that, every push to `main` that
changes the app (`crates/`, `apps/web/`, `packages/`, `fixtures/`, `Cargo.*` or `pnpm-lock.yaml`) deploys on its own.
`.github/workflows/deploy-gcp.yml` builds the relay image, rolls it out to Cloud Run, builds the web app against
`ASTRA_RELAY_URL`, uploads it and invalidates the CDN.

## Optional: GitHub sign-in

1. Create a GitHub OAuth app. Set its **Authorization callback URL** to
   `https://<sync_domain>/v1/auth/redirect/callback` and tick **Enable Device Flow**.
2. Set `github_oauth_client_id` in `terraform.tfvars`.
3. For one-click sign-in, pass the client secret through the environment, not the file, then apply:

```bash
export TF_VAR_github_oauth_client_secret='…'
terraform apply
```

The secret goes to Secret Manager and only the relay reads it. Without it, sign-in uses GitHub's device flow.

## Check it works

```bash
curl -fsS https://<sync_domain>/healthz   # "ok": the relay is up
curl -fsS https://<sync_domain>/readyz    # "ok": and it can reach the database
```

Then open `https://<web_domain>` (`terraform output web_url`) and sign in.

## Roll back

**Relay.** List revisions and send all traffic to the last good one:

```bash
gcloud run revisions list --service astra-relay --project YOUR_PROJECT --region YOUR_REGION
gcloud run services update-traffic astra-relay --project YOUR_PROJECT --region YOUR_REGION --to-revisions REVISION_NAME=100
```

Traffic stays pinned to that revision, so later deploys won't receive any. Once the fix is on `main`, run
`gcloud run services update-traffic astra-relay --project YOUR_PROJECT --region YOUR_REGION --to-latest`. (The service is `<name>-relay`;
`terraform output relay_service` prints it.)

**Web app.** Revert the bad commit on `main` and push; the workflow rebuilds and re-uploads the previous version.

## Security checklist

- [ ] **Never set `ASTRA_DEV_AUTH` on the deployed relay.** It lets anyone mint a session. The relay refuses to start
      with it on Cloud Run, and `terraform test` asserts that Terraform never sets it.
- [ ] Keep the state bucket private (public access prevention on, versioning on). Never commit `backend.hcl`,
      `terraform.tfvars` or `*.tfstate`.
- [ ] Leave `relay_max_instances = 1`. Fan-out is in-process; more instances would split workspaces.
- [ ] Keep `github_deploy_ref = "refs/heads/main"`, so only `main` can deploy.
- [ ] Rotate the JWT secret when needed: `terraform apply -replace=random_password.jwt`, then rerun the deploy
      workflow so a new relay revision reads it. Everyone signs in again.
- [ ] For production, set `db_high_availability = true` and keep `deletion_protection = true`.
- [ ] Review [`docs/SECURITY-REVIEW.md`](SECURITY-REVIEW.md) for open items before inviting users.
