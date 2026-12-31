# Deploy Astra to Google Cloud

The short version. The Terraform module, its resources and day-2 operations are described in
[`infra/gcp/README.md`](../infra/gcp/README.md).

This deploys the **sync relay** (Cloud Run with Cloud SQL) and the **web app** (Cloud Storage with Cloud CDN)
behind one HTTPS load balancer. Agents never run here, and people's own keys never come here: they stay on
desktops and `astrad` hosts. The one provider key the relay can hold is Astra's own Anthropic API key, and only
with [Astra credit](#optional-astra-credit) turned on.

## Before you start

- The `gcloud` CLI, signed in (`gcloud auth login` and `gcloud auth application-default login`).
- Terraform 1.9 or later.
- A GCP project with billing linked (`gcloud billing projects link YOUR_PROJECT --billing-account=XXXXXX-XXXXXX-XXXXXX`),
  and Owner (or equivalent) on it.
- A domain whose DNS you control, e.g. `astra.example.com` (`domain`): the web app is served at its root and the
  relay at `/v1` on the same hostname. Or two hostnames, `web_domain` and `sync_domain`, to split them.
- Or a Cloud Run custom URL, `NAME.cloud.run` (the hosted deployment is `goastra.cloud.run`): one service serves
  everything, with no load balancer or DNS. See "A Cloud Run custom URL" in
  [`infra/gcp/README.md`](../infra/gcp/README.md); the deploy below marks where it differs.
- Admin on the GitHub repository, to set Actions variables. Deploying from a fork? Set `github_repository` to it.

## Steps

Run these from `infra/gcp`.

**1. Create a private state bucket** (once per project). State holds the generated database password and JWT secret.

```bash
gcloud storage buckets create gs://astra-516706-astra-tfstate --project astra-516706 --location asia-east1 --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update gs://astra-516706-astra-tfstate --versioning
```

**2. Configure.** Copy the examples, then set `bucket` in `backend.hcl` and `project_id`, `region` and `domain` (or
`web_domain` and `sync_domain`) in `terraform.tfvars`. Both files are git-ignored.

```bash
cp backend.hcl.example backend.hcl && cp terraform.tfvars.example terraform.tfvars
```

**3. Apply.** The first apply runs the relay with a placeholder image until the first deploy (step 6) replaces it.

```bash
terraform init -backend-config=backend.hcl
terraform apply
```

**4. DNS and certificate.** With a `*.cloud.run` custom URL, skip this: map the name to the relay once instead
(`gcloud beta run domain-mappings create --region "$GCP_REGION" --service "$GCP_RELAY" --domain NAME.cloud.run`), and
never delete that mapping, since the name is released at once. Otherwise, point the domain's A record at the load balancer. Terraform does this for you if you set
`dns_zone_name` to a Cloud DNS zone, or `create_dns_zone = true` (then delegate the domain to
`terraform output dns_name_servers`). The managed certificate turns active once DNS resolves, usually within 15–60
minutes.

```bash
terraform output load_balancer_ip
```

**5. Deploy values.** Deploys read the project, region, image repository, relay service, web bucket, URL map, relay
URL and the keyless deploy identity from this output (`GCP_PROJECT_ID`, `GCP_REGION`, `GCP_IMAGE_REPO`, `GCP_RELAY`,
`GCP_WEB_BUCKET`, `GCP_URL_MAP`, `ASTRA_RELAY_URL`, `GCP_WIF_PROVIDER`, `GCP_DEPLOY_SA`). None of them is a secret.
Set each one as a GitHub repository variable (**Settings → Secrets and variables → Actions → Variables**); leave out
the ones that are empty.

```bash
terraform output github_actions_variables
```

**6. Deploy.** Deploys are continuous: [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) runs on
every push to `main` that changes the relay, the web app or their dependencies, and on demand (**Actions → Deploy →
Run workflow**, on `main`).

- It signs in to Google Cloud without keys (Workload Identity Federation, as the deployer account), builds the relay
  image on the runner, pushes it to the image repository as `astra-server:<commit>` and rolls it out with
  `gcloud run deploy`. Cloud Run moves traffic only once the new revision answers `/readyz`; if it never does, the
  run fails and the previous revision keeps serving.
- The image carries the web app, built for `ASTRA_RELAY_URL` and for the Clerk key the relay itself runs with (read
  from the service, so it follows `clerk_publishable_key` in Terraform; a `CLERK_PUBLISHABLE_KEY` repository variable
  overrides it). Optional `POSTHOG_KEY` and `POSTHOG_HOST` variables turn on analytics.
- Behind a load balancer (`GCP_WEB_BUCKET` set) a second job uploads the web app to its bucket and invalidates the
  CDN.
- Each run's summary names the revision and how much traffic it serves, and the repository's **Deployments** list
  (environment `production`) shows what is live. Without the variables from step 5 the run deploys nothing and says
  so in a warning.
- It is not gated on the CI workflow: a commit that doesn't build never ships, and one that doesn't start never
  takes traffic, but a failing test doesn't stop a rollout. Require the CI checks on `main` (branch protection) for
  that.

To roll out by hand instead (a first deploy before the variables are set, or from a branch), use a machine signed in
with `gcloud`, at the repository root, with the values above exported as shell variables. The relay image carries the
web app as well, so it takes the web app's public build values (`terraform output image_build_args`). It builds on
Cloud Build as its own account (`GCP_BUILD_SA`), so no local Docker or cross-compiling is needed:

```bash
# Relay (and, with a *.cloud.run custom URL, the web app) → Cloud Run
tag="$GCP_IMAGE_REPO/astra-server:$(git rev-parse --short HEAD)"
gcloud builds submit --region "$GCP_REGION" --config infra/gcp/cloudbuild.relay.yaml \
  --service-account "projects/$GCP_PROJECT_ID/serviceAccounts/$GCP_BUILD_SA" \
  --gcs-source-staging-dir "gs://$GCP_BUILD_BUCKET/source" \
  --substitutions "_IMAGE=$tag,_RELAY_URL=$ASTRA_RELAY_URL,_CLERK_PUBLISHABLE_KEY=$CLERK_PUBLISHABLE_KEY" .
gcloud run deploy "$GCP_RELAY" --image "$tag" --region "$GCP_REGION" --project "$GCP_PROJECT_ID" --quiet

# With a *.cloud.run custom URL, that's all: stop here. Otherwise the web app goes to the bucket behind the CDN:

# Web → Cloud Storage + CDN
VITE_ASTRA_RELAY_URL="$ASTRA_RELAY_URL" pnpm --filter @astra/web build
(cd apps/web/dist && gcloud storage rsync . "gs://$GCP_WEB_BUCKET" --recursive \
  --delete-unmatched-destination-objects --cache-control="public, max-age=31536000, immutable")
for f in index.html sw.js manifest.webmanifest favicon.svg favicon.ico; do
  gcloud storage objects update "gs://$GCP_WEB_BUCKET/$f" --cache-control="no-cache"
done
gcloud compute url-maps invalidate-cdn-cache "$GCP_URL_MAP" --path "/*" --async --project "$GCP_PROJECT_ID"
```

Hashed assets are immutable; the shell, service worker and manifest must always revalidate.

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

## Optional: Astra Member (Stripe)

1. In Stripe, create a product with a recurring US$10/month price.
2. Add one webhook endpoint at the `stripe_webhook_url` from `terraform output member_setup`, sending the events
   listed there. Every endpoint has its own signing secret: `stripe_webhook_secret` must be the secret of the
   endpoint that sends these events. With two endpoints on the same address, or another endpoint's secret, the
   relay answers `400 badSignature` and Stripe's Workbench shows the deliveries failing; the relay then learns of
   a payment only when the member's app next tries to sync (it asks Stripe itself), not at once.
3. Set `stripe_pro_price_id` in `terraform.tfvars`, pass both keys through the environment, then apply:

```bash
export TF_VAR_stripe_secret_key='sk_live_…' TF_VAR_stripe_webhook_secret='whsec_…'
terraform apply
```

All three settings go together: a plan with only some of them fails.

## Optional: Astra credit

Astra credit is Claude usage that Astra pays for: the relay sends a person's Claude requests to Anthropic with
Astra's own key and counts the cost against that account's credit. No agent in the apps spends it today. It is
off unless you set the key. The endpoints, limits and prices are in [`docs/PROTOCOL.md`](PROTOCOL.md), "Credit and
the Claude gateway".

1. Create an Anthropic API key for the relay. It is Astra's own key, never a person's.
2. Pass it through the environment, not the file, then apply:

```bash
export TF_VAR_anthropic_api_key='sk-ant-…'
terraform apply
```

3. Optionally set the amounts in `terraform.tfvars`, in US dollars. Leave one out and the relay uses its default:

| Variable                    | What it sets                                                                        | Unset  |
| --------------------------- | ----------------------------------------------------------------------------------- | ------ |
| `credit_grant_usd`          | The credit each new account gets, once                                              | 5      |
| `credit_member_monthly_usd` | The credit an Astra Member gets each calendar month (UTC), with no carry-over       | 5      |
| `credit_daily_budget_usd`   | The most free credit (one-time grants) all accounts together may spend in a UTC day | No cap |

The key goes to Secret Manager and only the relay reads it. A plan with an amount but no key fails. The monthly
allowance needs Astra Member (above), since that is how the relay knows who is a member.

- **Set a daily budget.** Every new account can spend its grant, so without a cap the cost of free credit grows
  with sign-ups, including accounts made only to collect it. `credit_daily_budget_usd` limits what one day can
  cost: past it, requests that would draw on a one-time grant are refused until the next UTC day. Members'
  monthly allowances are not capped by it and still pay. `0` stops grants being spent at all.
- **Leave `relay_max_instances = 1`.** While a request runs, the relay sets aside what it could cost, and that
  reservation lives in the relay process. With more instances, parallel requests could each spend the same
  balance.

To check, `curl -fsS https://<domain>/v1/credit/offer` answers with `"enabled":true` and the amounts.

## Optional: Astra Agent on Astra Cloud

Astra Agent is Astra's own agent, hosted by Mindify AI. The relay runs it with Astra's own Viorant run key for Astra
Members, the free trial included, so nobody sets up an address or a key. The address is fixed in the relay's code;
only the key is configured. The endpoints and limits are in [`docs/PROTOCOL.md`](PROTOCOL.md), "Astra Agent on Astra
Cloud".

1. Issue a run key for the hosted agent with `vio run-key <agent id>`.
2. Pass it through the environment, not the file, together with every other secret the deployment uses, then
   plan and apply:

```bash
export TF_VAR_viorant_run_key='…'
terraform apply
```

3. Optionally cap the runs all people together may start in a UTC day with `agent_daily_runs` in
   `terraform.tfvars`.

The key goes to Secret Manager and only the relay reads it. A plan with `agent_daily_runs` but no key fails.

## Optional: cloud sandbox

People on Astra Member can run a mission on a cloud sandbox instead of their own computer: the composer's **Runs
on** choice. The relay starts `astrad` as one execution of a Cloud Run job for that person; it clones the
repository, runs Astra Agent and exits after 15 minutes with nothing to do. The rules are in
[`docs/PROTOCOL.md`](PROTOCOL.md), "Cloud sandbox".

1. In `terraform.tfvars` set `sandbox_enabled = true`, then plan and apply. This adds the job, a service account
   with no roles for it, and lets the relay and the deploy workflow run and update the job.
2. Copy the `GCP_SANDBOX_JOB` output into the GitHub repository variable of the same name. The next deploy builds
   `crates/astrad/Dockerfile` and points the job at it. Until then the job holds a placeholder image and a
   sandbox does not start.

What it costs: a job execution is billed per second while it runs and nothing while it does not, so the bill
follows use. The defaults (1 vCPU and 2 GiB: `sandbox_cpu`, `sandbox_memory`) come to roughly ten cents an hour or less
at Cloud Run's list prices when this was written; check the current ones for your region. What bounds it per person is
`sandbox_daily_mins` (`sync,pro,max` minutes a day, default `60,180,720`), `sandbox_trial_daily_mins` (default
30; 0 keeps the trial out), `sandbox_idle_mins` and `sandbox_session_mins`. `sandbox_min_level` (`sync`, `pro`
or `max`) says which plans get it; the default is every paid level.

A first version: the sandbox clones public `https://` repositories only, its disk goes when it stops, and usage
counters start again when the relay restarts. The relay sets `ASTRA_SANDBOX_MAX_SECS` 60 seconds below the job
execution's timeout so `astrad` warns active missions, flushes streams and posts a stop notice before Cloud Run
ends the execution.

## Optional: topology decisions (the decision model)

When a mission starts on **Auto**, Astra decides how to organise its agents. With this on, the relay asks a
decision model (TypeSafe's Jev, on TypeSafe's own API) for Astra Members, the free trial included.
Without it, every runner node decides by its own rules and nothing else changes. The address is fixed in the
relay's code; only the key is configured. The endpoint and limits are in [`docs/PROTOCOL.md`](PROTOCOL.md),
"Decisions".

1. Create an API key in TypeSafe's API console, in an organisation that belongs to the deployment and is used
   for nothing else. The console sets that organisation's rate limits; `decisions_daily` below is Astra's own cap.
2. Read TypeSafe's data processing agreement before you turn this on: the relay sends mission prompts with this
   key, and TypeSafe's terms are what govern them. TypeSafe says Jev is not trained on customer requests; how long
   requests are kept is in that agreement, and zero retention is something to ask TypeSafe for.
3. Pass the key through the environment, not the file, together with every other secret the deployment uses, then
   plan and apply:

```bash
export TF_VAR_typesafe_api_key='…'
terraform apply
```

4. Optionally cap the decisions all people together may ask for in a UTC day with `decisions_daily` in
   `terraform.tfvars`. `decisions_model` names another release of the decision model; leave it unset to use the
   one pinned in the relay.

The key goes to Secret Manager and only the relay reads it. A plan with `decisions_daily` or `decisions_model` but
no key fails. To check, `curl -fsS https://<domain>/v1/credit/offer` answers with `"decisions":true`.

## Optional: who may see usage

Set `admins = ["p-gh-<your GitHub login>"]` in the environment's tfvars and apply: those people get **Usage of
Astra** in the web app's account menu ([CONFIGURATION.md](CONFIGURATION.md#usage-of-astra)).

## Check it works

```bash
curl -fsS https://<domain>/healthz   # "ok": the relay is up
curl -fsS https://<domain>/readyz    # "ok": and it can reach the database
```

Then open `https://<web_domain>` (`terraform output web_url`) and sign in.

## Roll back

**Relay.** List revisions and send all traffic to the last good one:

```bash
gcloud run revisions list --service astra-relay --project YOUR_PROJECT --region YOUR_REGION
gcloud run services update-traffic astra-relay --project YOUR_PROJECT --region YOUR_REGION --to-revisions REVISION_NAME=100
```

Traffic stays pinned to that revision, so later deploys won't receive any (the deploy workflow warns when that is
the case). Once the fix is on `main`, run
`gcloud run services update-traffic astra-relay --project YOUR_PROJECT --region YOUR_REGION --to-latest`. (The service is `<name>-relay`;
`terraform output relay_service` prints it.)

**Web app.** Revert the bad commit on `main` and push; the workflow rebuilds and re-uploads the previous version.

## Security checklist

- [ ] **Never set `ASTRA_DEV_AUTH` on the deployed relay.** It lets anyone mint a session. The relay refuses to start
      with it on Cloud Run, and `terraform test` asserts that Terraform never sets it.
- [ ] Keep the state bucket private (public access prevention on, versioning on). Never commit `backend.hcl`,
      `terraform.tfvars` or `*.tfstate`.
- [ ] Leave `relay_max_instances = 1`. Fan-out is in-process; more instances would split workspaces. Astra
      credit's reservations for running requests are in-process too.
- [ ] With Astra credit on, set `credit_daily_budget_usd`, and pass the key only as `TF_VAR_anthropic_api_key`.
- [ ] With Astra Agent on, set `agent_daily_runs`, and pass the run key only as `TF_VAR_viorant_run_key`.
- [ ] With topology decisions on, set `decisions_daily`, keep the TypeSafe key in an organisation of its own, and
      pass it only as `TF_VAR_typesafe_api_key`.
- [ ] Keep `github_deploy_ref = "refs/heads/main"`, so only `main` can deploy.
- [ ] Rotate the JWT secret when needed: `terraform apply -replace=random_password.jwt`, then rerun the deploy
      workflow so a new relay revision reads it. Everyone signs in again.
- [ ] For production, set `db_high_availability = true` and keep `deletion_protection = true`.
- [ ] Review [`docs/SECURITY-REVIEW.md`](SECURITY-REVIEW.md) for open items before inviting users.
