# Astra on Google Cloud (Terraform)

This module deploys the hosted parts of Astra:

- the **sync relay** (`crates/astra-server`);
- the **web app** (`apps/web`).

New here? [`docs/DEPLOY-GCP.md`](../../docs/DEPLOY-GCP.md) is the one-page version of the deploy below, with checks,
rollback and a security checklist. Open security items are tracked in
[`docs/SECURITY-REVIEW.md`](../../docs/SECURITY-REVIEW.md).

Desktop and phone apps ship through the release workflow. Agents never run here: they run on desktops or on
`astrad` hosts, and people's own agent keys stay there. The one provider key the relay can hold is Astra's own
Anthropic API key, and only with [Astra credit](#astra-credit) turned on.

```
                        ┌─────────────── Global external HTTPS load balancer ───────────────┐
  app.example.com  ───► │ managed TLS cert · HTTP→HTTPS redirect                            │
                        │   web_domain  → backend bucket (Cloud CDN) → GCS bucket (PWA)      │
  sync.example.com ───► │   sync_domain → Cloud Armor (per-IP rate limit) → serverless NEG  │
                        └──────────────────────────────────────┬────────────────────────────┘
                                                               ▼
                         Cloud Run "astra-relay" (WebSockets, 60 min timeout, always-on CPU)
                               │ Direct VPC egress (private ranges)        │ Secret Manager
                               ▼                                           │ DATABASE_URL, JWT secret
                         Cloud SQL Postgres 17 (private IP only, TLS, PITR backups)

  GitHub Actions ──(Workload Identity Federation, no keys)──► Artifact Registry · Cloud Run · GCS · CDN
```

## What it creates

| File          | Resources                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `main.tf`     | Required Google APIs                                                                                                                  |
| `network.tf`  | VPC, Cloud Run subnet, private services access for Cloud SQL                                                                          |
| `database.tf` | Cloud SQL Postgres 17: private IP, `ENCRYPTED_ONLY`, point-in-time recovery, 14 backups, optional HA                                  |
| `secrets.tf`  | Secret Manager: database URL and JWT signing secret (generated); GitHub, Clerk, Stripe and Anthropic secrets when given               |
| `registry.tf` | Artifact Registry for images, with a cleanup policy                                                                                   |
| `relay.tf`    | Cloud Run v2 service, its least-privilege service account, and health probes (`/readyz` startup, `/healthz` liveness)                 |
| `web.tf`      | Website bucket (SPA fallback to `index.html`), CDN backend bucket, security headers (HSTS, no framing)                                |
| `lb.tf`       | Global IP, managed certificate, URL map (one domain path-routed, or two hostnames), Cloud Armor throttle, HTTP redirect               |
| `dns.tf`      | A records in an existing zone (`dns_zone_name`), or a new public zone for the domain with a CAA record (`create_dns_zone`)            |
| `ci.tf`       | Workload Identity pool for this repo and a deployer account scoped to the registry, this service, the web bucket and CDN invalidation |

## One custom domain

Set only `domain` (for example `astra.example.com`) and one hostname serves everything:

| Path                           | Goes to                                                                |
| ------------------------------ | ---------------------------------------------------------------------- |
| `/v1/*`, `/healthz`, `/readyz` | the relay: sync socket, sign-in, invites, Astra Member billing, remote |
| everything else                | the web app (bucket + CDN, SPA fallback)                               |

The web app and the relay then share an origin, so the web app's service worker already leaves `/v1/` alone. Set
`web_domain` and `sync_domain` to split them across two hostnames instead.

You must control DNS for the domain: own it, or have its parent domain's owner delegate it to you. With
`create_dns_zone = true`, Terraform makes a public Cloud DNS zone for it; add the NS records from
`terraform output dns_name_servers` at the parent. Otherwise add an A record for the domain pointing at
`terraform output load_balancer_ip`.

## A Cloud Run custom URL (`NAME.cloud.run`)

`goastra.cloud.run` is not a domain anyone can delegate: it is a Cloud Run
[custom URL](https://docs.cloud.google.com/run/docs/custom-urls), which Google answers for and sends straight to
**one** Cloud Run service. It can't sit behind the load balancer, so with `domain = "NAME.cloud.run"` the module
switches layout (`local.cloud_run_url`):

- the relay serves the web app too: its image carries the web build (`ASTRA_WEB_DIR`, see
  `crates/astra-server/src/web.rs`), with the same caching and security headers the CDN sent;
- the relay's ingress is open (`INGRESS_TRAFFIC_ALL`); Cloud Armor is gone, and the relay's own per-IP limit
  (`ASTRA_RATE_LIMIT_PER_MIN`) keys on the address Google's front end appended;
- no load balancer, certificate, DNS zone or web bucket; leave `create_dns_zone` and `dns_zone_name` unset.

Terraform can't manage custom URLs, so the mapping is made once with gcloud (`run_url.tf`):

```bash
gcloud beta run domain-mappings create --region asia-east1 --service "$(terraform output -raw relay_service)" --domain NAME.cloud.run
```

The name is unique across Google Cloud, and **deleting the mapping releases it to anyone at once**; there is no
call to move it to another service. To put a different service behind it, keep the mapping and set
`relay_service_name` to the service that holds it. That is why the goastra deployment's relay is the service
`astra-cloud-service`.

## Members

Two things make up membership, and both run in the relay:

- **Workspace members.** Invites (`/v1/invites`) give a link to `<web URL>/#astraInvite=…`. The relay gets the web URL
  from `ASTRA_WEB_URL`, which Terraform sets to the web app's hostname.
- **Astra Member** (US$10 a month: syncing through the relay, remote access and monitoring) through Stripe. With these set, the relay syncs only for members. Set `stripe_secret_key`,
  `stripe_webhook_secret` and `stripe_pro_price_id` together, or none of them; a plan with only some fails. The
  keys go to Secret Manager. `terraform output member_setup` lists the webhook URL and the events Stripe must send,
  the GitHub callback URL, and the URL billing returns to. If the Stripe account sells other products, set
  `stripe_portal_configuration_id` to a billing portal made for Astra Member, so MANAGE BILLING doesn't open the
  account's default portal.

The hosted deployment's public settings (domain, relay service, Stripe price and portal) are in `environments/goastra.tfvars`:
`terraform apply -var-file=environments/goastra.tfvars`, with `project_id` in `terraform.tfvars` and the two Stripe
keys as `TF_VAR_stripe_secret_key` and `TF_VAR_stripe_webhook_secret`.

## Astra Agent on Astra Cloud

Optional, and off by default. With `viorant_run_key` set, the relay holds Astra's own Viorant run key and runs the
hosted Astra Agent with it for Astra Members and their free trial. The agent's address is fixed in the relay's code.
Pass the key as `TF_VAR_viorant_run_key`, never in a file; it goes to Secret Manager. `agent_daily_runs` caps the
runs all people together start in a UTC day.

## Cloud sandbox

Optional, and off by default. `sandbox_enabled = true` adds a Cloud Run job (`sandbox.tf`) that the relay runs once
per person who picks the cloud sandbox for a mission, with its own service account that holds no roles. It is
billed only while an execution runs. `sandbox_min_level` says which Astra Member levels get it, and
`sandbox_daily_mins`, `sandbox_idle_mins` and `sandbox_session_mins` bound what one person can use. Set the
`GCP_SANDBOX_JOB` output as a GitHub repository variable so deploys build the sandbox image.

## Topology decisions on Astra Cloud

Optional, and off by default. With `typesafe_api_key` set, the relay holds Astra's own TypeSafe key and asks the
decision model how to organise a mission's agents, for Astra Members and their free trial. The address is fixed in
the relay's code, and the relay writes the question itself, so the key can ask nothing else. Pass the key as
`TF_VAR_typesafe_api_key`, never in a file; it goes to Secret Manager. `decisions_daily` caps the decisions all
people together ask for in a UTC day. Without the key, every runner node decides by its own rules.

## Astra credit

Optional, and off by default. With `anthropic_api_key` set, the relay holds Astra's own Anthropic API key and sends
Claude requests with it, counting their cost against each account's credit. The key goes to Secret Manager: pass it
as `TF_VAR_anthropic_api_key`, never in a file. People's own agent keys are no part of this; they stay on their
machines.

Three amounts, in US dollars, tune it. Leave one unset and the relay uses its own default:

| Variable                    | What it sets                                                        | Unset  |
| --------------------------- | ------------------------------------------------------------------- | ------ |
| `credit_grant_usd`          | the credit each new account gets once                               | 5      |
| `credit_member_monthly_usd` | the credit an Astra Member gets each month                          | 5      |
| `credit_daily_budget_usd`   | the most free credit all accounts together may spend in one UTC day | no cap |

A plan with an amount but no key fails: without the key Astra credit is off, and the amount would do nothing.

## First deploy

You need `gcloud` and Terraform ≥ 1.9, plus Owner (or equivalent) on the project.

**1. State bucket (once per project).** State contains the generated database password, so keep this bucket private:

```bash
gcloud storage buckets create gs://YOUR_PROJECT-astra-tfstate --project YOUR_PROJECT --location asia-east1 --uniform-bucket-level-access --public-access-prevention
```

```bash
gcloud storage buckets update gs://YOUR_PROJECT-astra-tfstate --versioning
```

**2. Configure.** Copy the examples, then edit `backend.hcl` and `terraform.tfvars`:

```bash
cp backend.hcl.example backend.hcl && cp terraform.tfvars.example terraform.tfvars
```

**3. Apply:**

```bash
terraform init -backend-config=backend.hcl
```

```bash
terraform apply
```

The first apply runs the relay with a placeholder image. The first deploy (step 5) replaces it.

**4. DNS.**

- With `create_dns_zone`, delegate the domain to `terraform output dns_name_servers`.
- With neither `dns_zone_name` nor `create_dns_zone`, point the domain's A records (both hostnames, if split) at
  `terraform output load_balancer_ip`.
- The managed certificate becomes active once DNS resolves. That usually takes 15–60 minutes.

**5. Deploy.**

- `terraform output github_actions_variables` lists the values a deploy needs. None of them are secrets. Set them
  as GitHub repository variables.
- With those set, every push to `main` deploys (`.github/workflows/deploy.yml`): the relay image is built, pushed
  and rolled out to Cloud Run, and behind a load balancer the web app goes to its bucket. A deploy by hand is in
  [`docs/DEPLOY-GCP.md`](../../docs/DEPLOY-GCP.md) step 6.

## Operating

- **Scaling.**
  - The relay fans ops out in-process, so `relay_max_instances` stays at **1** until cross-instance fan-out
    (NATS) ships.
  - Scale up first: raise `relay_cpu` and `relay_memory`. One instance handles up to 1,000 concurrent WebSockets
    (`max_instance_request_concurrency`).
  - `relay_min_instances = 1` keeps it warm. Cloud Run ends each connection after 60 minutes, and clients
    reconnect and catch up from their cursor.
- **Database.**
  - Set `db_high_availability = true` for production failover.
  - Backups run daily, with 7 days of point-in-time recovery.
- **Secrets.**
  - To rotate the JWT secret, taint `random_password.jwt`, apply, then redeploy. Existing sessions sign in again.
  - Database credentials rotate the same way with `random_password.db`.
- **Logs.**
  - The relay logs JSON to Cloud Logging.
  - The load balancer samples 10% of requests.
  - Cloud SQL Query Insights is on.
- **Teardown (test environments).** Set `deletion_protection = false`, apply, then `terraform destroy`.

## Organisation-policy notes

- The web bucket grants `allUsers` read access. It only serves the static app shell, and all data goes through the
  relay. If _Domain restricted sharing_ or _public access prevention_ is enforced, exempt this bucket or serve
  the app from Firebase Hosting instead.
- The relay uses `invoker_iam_disabled`, so no `allUsers` IAM binding is needed. Every connection is
  authenticated by the relay's own JWT check, and ingress is limited to the load balancer.

## Checks

These run in CI without GCP credentials, using mocked providers in `tests/plan.tftest.hcl`:

```bash
terraform fmt -check -recursive && terraform init -backend=false && terraform validate && terraform test
```
