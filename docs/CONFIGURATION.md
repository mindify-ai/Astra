# Configuring sign-in and billing

How to configure accounts, sign-in, Astra Member billing and Astra credit on a relay you host. For the deployment itself, see
[DEPLOY-GCP.md](DEPLOY-GCP.md) and [`infra/gcp/README.md`](../infra/gcp/README.md). Back to the [README](../README.md).

## Web sign-in

_Continue with GitHub_ takes you to GitHub's own sign-in page and back into the app, signed in (the redirect
flow, run by the relay). When the relay has no client secret it falls back to the device flow: Astra shows a code
and you approve it on GitHub. Either way no password or GitHub token ever reaches the browser. GitLab is hidden for
now.

| Variable (build time)        | Effect                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_ASTRA_RELAY_URL`       | Relay base URL, e.g. `https://sync.example.com`. Unset: the in-browser demo workspace, no sign-in.                                     |
| `VITE_ASTRA_DEV_AUTH=1`      | Also shows a developer sign-in form (relay started with `ASTRA_DEV_AUTH=1`).                                                           |
| `VITE_CLERK_PUBLISHABLE_KEY` | Clerk publishable key: Astra accounts (SIGN UP / LOG IN) on the web, and the desktop's browser sign-in through it. Unset: GitHub only. |
| `VITE_POSTHOG_KEY`           | PostHog project API key (web and desktop). Unset: no usage data is sent. See docs/ARCHITECTURE.md, Security, and docs/ANALYTICS.md.    |
| `VITE_POSTHOG_HOST`          | PostHog ingestion host. Default `https://us.i.posthog.com` (use `https://eu.i.posthog.com` for EU).                                    |

- **Usage data (PostHog).** The deploy and release workflows read the key from the `POSTHOG_KEY` repository
  variable (and the host from `POSTHOG_HOST`); with it unset they warn on the run and ship a build that sends
  nothing. In PostHog, set the project's Authorized URLs to the web app's addresses with
  `POSTHOG_PERSONAL_API_KEY=phx_… pnpm posthog:urls --apply` (docs/ANALYTICS.md, "Setting up the project").

- **Astra accounts (Clerk).** Build the web app with `VITE_CLERK_PUBLISHABLE_KEY` and start the relay with the
  same `CLERK_PUBLISHABLE_KEY` (or `ASTRA_CLERK_ISSUER=<Frontend API URL>`). In Clerk, add the web app's origin as
  an allowed origin. Optionally give the relay `CLERK_SECRET_KEY`: it then shows each person's name and links a
  Clerk account that signed in with GitHub to that person's earlier GitHub sign-in. The desktop app signs in
  through the web app (`ASTRA_WEB_URL`, default the first `ASTRA_ALLOWED_ORIGINS` entry).
- **Astra Member (Stripe: Sync US$10, Pro US$20, Max US$100 a month).** Syncing through the sync server, remote access and monitoring, in every level: with these set, the relay refuses to sync for anyone who is not a member (signing in and billing stay open). In Stripe, create recurring
  monthly USD prices of exactly $10, $20 and $100, one product per plan, named as the apps name them:
  **Astra Member Sync**, **Astra Member Pro** and **Astra Member Max**, with the price nicknames
  `Astra Member Pro · $20 a month (USD)` and lookup keys `astra_member_pro_monthly` (and so on;
  `fixtures/member-plans.json` lists all three). The relay refuses a level whose Stripe price is another amount,
  currency or interval, or archived, and warns when the product is named otherwise. Add a webhook endpoint at `https://<relay>/v1/billing/webhook` for
  `checkout.session.completed` and `customer.subscription.*`. Start the relay with `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET` (that endpoint's own `whsec_…`; another endpoint's fails as `badSignature`) and `STRIPE_PRO_PRICE_ID` (the $10 Sync price; the variable keeps
  its old name), plus `STRIPE_MEMBER_PRO_PRICE_ID` (the $20 Pro price) and `STRIPE_MEMBER_MAX_PRICE_ID` (the $100
  Max price); a level whose price is unset is not sold (Terraform: `stripe_pro_price_id`,
  `stripe_member_pro_price_id`, `stripe_member_max_price_id`). The webhook turns a membership on at once; if it doesn't arrive, the relay reads the person's
  subscriptions from Stripe when their app next tries to sync, so someone who paid or is on the trial still syncs. Signing in then says what the free trial includes, Settings shows the three plans (CHOOSE SYNC, CHOOSE PRO, CHOOSE MAX) and MANAGE BILLING, and remote access opens for members. For local testing, `stripe listen
--forward-to localhost:8787/v1/billing/webhook` prints a signing secret to use.
  - **Invoices.** Checkout asks for a billing address and an optional tax ID, so every payment's invoice is
    complete. Stripe emails them once you turn on, in the Dashboard, **Settings → Business → Customer emails →
    Successful payments** (the receipt, with the invoice to download) and **Settings → Billing → Subscriptions and
    emails → Send finalized invoices to customers** (plus failed-payment and expiring-card emails). The billing
    portal (MANAGE BILLING) lists past invoices; give it a configuration with invoice history on. On an account
    that sells other products, create one for Astra Member and start the relay with
    `STRIPE_PORTAL_CONFIGURATION_ID=bpc_…` (Terraform: `stripe_portal_configuration_id`), so members aren't offered
    the other products' plans.
  - **Tax.** Give the product a tax code and the price a tax behavior, complete **Settings → Tax** (head office and
    registrations), then start the relay with `STRIPE_AUTOMATIC_TAX=true` (Terraform: `stripe_automatic_tax`).
    Checkout fails if it is on before the tax settings are complete.
  - **Free trial and promotion codes.** Signing up starts a 7-day free trial of Sync at once, with no card (Sync has every feature; Pro and Max add credit): the
    relay records it and nothing is asked of Stripe. Someone who chooses a plan during it pays from the day it ends;
    otherwise it ends by itself. Change the length with `STRIPE_TRIAL_DAYS` (`0` turns it off; Terraform:
    `stripe_trial_days`). Checkout has an "Add promotion code" field: make codes in the Stripe Dashboard under
    **Product catalog → Coupons**, then add a promotion code to the coupon (limit it to the membership prices,
    first-time customers, a number of redemptions or an expiry date as you like).
  - **Changing plans.** A paying member who picks another plan in Settings lands on the billing portal's page to
    switch to exactly that plan, with the new price and the proration shown. That needs the portal configuration
    to allow it: **Subscriptions → Customers can switch plans** on, with all three products and their prices
    listed. Without it the relay opens the portal's home instead and logs a warning.
- The relay needs a GitHub OAuth app (GitHub → Settings → Developer settings → OAuth Apps):
  - `GITHUB_CLIENT_ID`, and **Enable Device Flow** ticked (the fallback, and the desktop's local sign-in).
  - For one-click sign-in, also `GITHUB_CLIENT_SECRET`, and the app's **Authorization callback URL** set to
    `https://<relay>/v1/auth/redirect/callback`. Set `ASTRA_PUBLIC_URL=https://<relay>` when the relay can't tell
    its public address from the request. The secret stays on the relay.
  - With Terraform these are `github_oauth_client_id` and `github_oauth_client_secret` (kept in Secret Manager).
  - The relay only sends browsers back to `ASTRA_ALLOWED_ORIGINS` or a loopback address (the desktop app).
  - If anything is wrong, sign-in says so and the relay logs it.
- Add `?signin` to the demo URL to try the sign-in screen without a relay.
- The desktop app has two separate sign-ins, and neither signs in to the other:
  - **Sign in to sync** (the first screen of a first launch, Settings, the account menu at the foot of the sidebar; one button, **Get started** on
    a first launch and **Sign up or log in** after it, which says what the free trial includes on a sync server
    that sells memberships): your Astra account, on a sync server, by default
    `https://goastra.cloud.run` (override at build time with `VITE_ASTRA_RELAY_URL`, or type another address).
    The button opens the Astra account page in your default browser; when you finish, the browser comes
    back to a loopback port the app listens on, and Astra returns to the front on that workspace. GitHub is not
    offered here. (Only a self-hosted server without Astra accounts falls back to GitHub through the relay.)
  - **Continue with GitHub** (GitHub on this machine, to list and clone repositories): it talks to GitHub itself,
    with the OAuth app client id built into `apps/desktop/src-tauri/src/github.rs` (override at build time with
    `ASTRA_GITHUB_CLIENT_ID`; that app needs **Enable Device Flow** too). GitHub's redirect flow needs a client
    secret, and none can ship in an app, so this route uses a code: GitHub opens with the code already copied, and
    Astra comes back to the front once you approve. Then the Repo screen lists your GitHub repositories and clones
    one into `~/Astra` in one click.

## Astra credit

Astra credit is Claude usage that Astra pays for: every Astra account gets an amount once, and Astra Members get an
amount each calendar month that depends on their plan. The relay sends the requests with Astra's own Anthropic key
and counts their cost at Anthropic's list price. It is optional and off by default. No agent in the apps spends it
today. The endpoints, limits and prices are in [PROTOCOL.md](PROTOCOL.md), "Credit and the
Claude gateway".

| Variable (relay)                  | Effect                                                                                                                                                                                                                                                                |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ASTRA_ANTHROPIC_API_KEY`         | Astra's own Anthropic API key. A secret: it stays on the relay (Terraform: `anthropic_api_key`, kept in Secret Manager). Unset: no Astra credit. `GET /v1/credit` and `POST /v1/llm/token` answer `503 notConfigured`, and the apps do not offer credit.              |
| `ASTRA_CREDIT_GRANT_USD`          | US dollars each new account gets, once. Default `5`; `0` gives none. Terraform: `credit_grant_usd`.                                                                                                                                                                   |
| `ASTRA_CREDIT_MEMBER_MONTHLY_USD` | US dollars an Astra Member gets each calendar month (UTC). It is spent before the one-time grant and does not carry over. Default `5`; `0` gives none. Terraform: `credit_member_monthly_usd`.                                                                        |
| `ASTRA_CREDIT_PRO_MONTHLY_USD`    | The same for Pro members. Default `15`. Terraform: `credit_pro_monthly_usd`.                                                                                                                                                                                          |
| `ASTRA_CREDIT_MAX_MONTHLY_USD`    | The same for Max members. Default `90`. Terraform: `credit_max_monthly_usd`.                                                                                                                                                                                          |
| `ASTRA_CREDIT_DAILY_BUDGET_USD`   | The most all one-time grants together may spend in one UTC day. Past it, requests that would draw on a grant are refused until the next day; members' allowances are not capped by it. Unset: no cap. `0` stops grant spending. Terraform: `credit_daily_budget_usd`. |
| `ASTRA_ANTHROPIC_API_BASE`        | Where the gateway sends requests. Default `https://api.anthropic.com`. For tests only.                                                                                                                                                                                |
| `POSTHOG_PROJECT_TOKEN`           | PostHog's public project token. Set: each gateway request sends one `$ai_generation` event (model, token counts, latency, status; never the prompt or the reply) to PostHog AI Observability, tied to the person's id. Unset: nothing is sent.                        |
| `POSTHOG_HOST`                    | Where those events go. Default `https://us.i.posthog.com`.                                                                                                                                                                                                            |

- An account's grant is set when its credit is first read. Changing `ASTRA_CREDIT_GRANT_USD` later changes what
  new accounts get, not what existing ones have.
- A member is whoever Astra Member billing (above) says is one, so the monthly allowance needs Stripe set up. The
  no-card trial adds no allowance: it spends the one-time grant.
- Set a daily budget on a relay anyone can sign up to. It bounds what accounts made only to collect free credit
  can cost in a day.

## Astra Agent on Astra Cloud

Mindify AI hosts Astra Agent; the relay runs it for Astra Members, the free trial included, with Astra's own Viorant
run key. Its address is fixed in the relay's code, so nobody configures it. Optional and off by default. The
endpoints and limits are in [PROTOCOL.md](PROTOCOL.md), "Astra Agent on Astra Cloud".

| Variable (relay)         | Effect                                                                                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ASTRA_VIORANT_RUN_KEY`  | Astra's own Viorant run key (`vio run-key <agent id>`). A secret: it stays on the relay (Terraform: `viorant_run_key`, kept in Secret Manager). Unset: no Astra Agent here. |
| `ASTRA_AGENT_DAILY_RUNS` | The most Astra Agent runs all people together may start in one UTC day. Unset: no cap. Terraform: `agent_daily_runs`.                                                       |

- The money set aside for running requests is kept in the relay process, so run one relay instance
  (`relay_max_instances = 1` in Terraform).

On a runner node, Astra Agent uses the person's own Anthropic or OpenAI key when there is one (and Astra local
the Anthropic one); with neither, Astra Agent runs on the signed-in person's Astra credit:

| Setting (runner node)                       | Effect                                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `ASTRA_SECRET_ANTHROPIC_API_KEY` (`astrad`) | The person's own Anthropic API key on that machine. In the desktop app it is saved in the OS keychain as `anthropic_api_key`. |
| `ASTRA_SECRET_OPENAI_API_KEY` (`astrad`)    | The person's own OpenAI API key on that machine. In the desktop app it is saved in the OS keychain as `openai_api_key`.       |
| `ASTRA_OPENAI_MODEL`                        | The OpenAI model Astra Agent uses when its setup names none. Default `gpt-5`.                                                 |

A key saved in the keychain comes first, then `ASTRA_SECRET_…`, then the vendor's own `ANTHROPIC_API_KEY` or
`OPENAI_API_KEY` if the node's environment has one. Keys never leave the runner node. Which provider Astra Agent
uses, and its model, is chosen on its setup on the Agents screen ("Astra Agent" in [PROTOCOL.md](PROTOCOL.md)).

## Cloud sandbox

A mission can run on a cloud sandbox instead of the person's own computer: the relay starts `astrad` as one
execution of a Cloud Run job, which is billed only while it runs. Optional and off by default. The endpoints and
the rules are in [PROTOCOL.md](PROTOCOL.md), "Cloud sandbox". With Terraform, `sandbox_enabled = true` sets all of
this.

| Variable (relay)                 | Effect                                                                                                                                                         |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ASTRA_SANDBOX_JOB`              | The Cloud Run job, `projects/<p>/locations/<r>/jobs/<name>`. Unset: no cloud sandbox here. The relay's service account needs `roles/run.developer` on the job. |
| `ASTRA_SANDBOX_RELAY_URL`        | The relay's own public address (`https://…`), which the sandbox syncs with. Required with the job.                                                             |
| `ASTRA_SANDBOX_MIN_LEVEL`        | The lowest Astra Member level that gets the sandbox: `sync` (default), `pro` or `max`. Terraform: `sandbox_min_level`.                                         |
| `ASTRA_SANDBOX_DAILY_MINS`       | Minutes a person may use in a UTC day, as `sync,pro,max`. Default `60,180,720`. Terraform: `sandbox_daily_mins`.                                               |
| `ASTRA_SANDBOX_TRIAL_DAILY_MINS` | The same for someone on the free trial. Default 30; 0 keeps the trial out. Terraform: `sandbox_trial_daily_mins`.                                              |
| `ASTRA_SANDBOX_IDLE_MINS`        | The sandbox exits after this long with nothing to do. Default 15. Terraform: `sandbox_idle_mins`.                                                              |
| `ASTRA_SANDBOX_SESSION_MINS`     | The longest one sandbox may run. Default 240. Terraform: `sandbox_session_mins`.                                                                               |

| Setting (`astrad`)                                    | Effect                                                                                                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--exit-when-idle-mins` (`ASTRA_EXIT_WHEN_IDLE_MINS`) | Exit after this many minutes with no mission working, queued or waiting on someone. Posts a reminder while waiting. Unset: run on.        |
| `--max-runtime-secs` (`ASTRA_SANDBOX_MAX_SECS`)       | Stop gracefully after this many seconds (set by the relay 60 s below Cloud Run's timeout), flushing streams and posting a stop notice.    |
| `--clone-root` (`ASTRA_CLONE_ROOT`)                   | Clone a repository whose path is under this folder from its `remoteUrl` when it is not there yet, and fetch the mission branch if pushed. |

## Computer use

A runner node can be linked to one desktop that Astra Agent may see and operate, through an NVIDIA NOCA computer
controller on that machine. It is off until the node has `ASTRA_COMPUTER_URL` and `ASTRA_SECRET_COMPUTER_TOKEN`
(and usually `ASTRA_COMPUTER_CA`); `ASTRA_COMPUTER_AUTO=1` lets agents on _auto_ act without asking. The settings,
and what each protects, are in [COMPUTER-USE.md](COMPUTER-USE.md).

## Topology decisions on Astra Cloud

The relay asks a decision model (TypeSafe's Jev, on TypeSafe's own API) how to organise a mission's agents, for
Astra Members, the free trial included, with Astra's own TypeSafe key from TypeSafe's API console. Optional and off by default: without it every
runner node decides by its own rules, and missions start the same way. The endpoint and limits are in
[PROTOCOL.md](PROTOCOL.md), "Decisions".

| Variable (relay)         | Effect                                                                                                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ASTRA_TYPESAFE_API_KEY` | Astra's own TypeSafe API key. A secret: it stays on the relay (Terraform: `typesafe_api_key`, kept in Secret Manager). Unset: no decision model here.          |
| `ASTRA_DECISIONS_MODEL`  | The decision model to ask, as TypeSafe names it (a release such as `jev-1.14.0`). Unset: the release pinned in the relay's code. Terraform: `decisions_model`. |
| `ASTRA_DECISIONS_DAILY`  | The most decisions all people together may ask for in one UTC day. Unset: no cap. Terraform: `decisions_daily`.                                                |

The same key answers Astra Agent's model router (which Claude model runs each step) and context manager (when
to compact): `POST /v1/agent/model` and `POST /v1/agent/compact`, each counted as one decision.

A device chooses who decides in the mission composer: **Jev on Astra Cloud** (the prompt is sent to the decision
model) or **on this computer** (the rules; nothing leaves the machine). The choice is kept per device.

## Usage of Astra

The web app has a Usage screen (account menu → **Usage of Astra**, or `/usage`) for the people who run the sync
server: how many people use Astra, how active they are, what they do and what credit they spend. Nobody can open it
until they are named:

| Variable (relay) | Effect                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ASTRA_ADMINS`   | Comma-separated person ids who may read usage. Unset: nobody. Terraform: `admins`, a list. Needs `DATABASE_URL`. |

A person id is `p-gh-<GitHub login, lowercase>` for an account with a verified GitHub login, else
`p-ck-<Clerk user id>`. What is counted, and what is never read, is in [ANALYTICS.md](ANALYTICS.md#the-usage-screen)
and [PROTOCOL.md](PROTOCOL.md#usage-relay-http-api).

## Workspace invites

The workspace owner can create a single-use link and revoke unused links in Settings → Workspaces.
A link expires after seven days. See [Shared workspaces](PROTOCOL.md#shared-workspaces-relay-http-api).

For an upgrade, disable invitations on all relay instances with `ASTRA_DISABLE_INVITES=1`. Update the relay
and clients together before enabling invitations again. The relay runs migration `0005_invites` at startup.
Links issued by earlier relays must be replaced. Old relays do not enforce the new checks. Disabling invites
leaves existing members connected.

Set `astrad run --me <person-id>` or `ASTRA_ME` to the runner owner's signed-in person ID. A mission must
be started by the person who owns both the runner and the mission. Shared configurations still affect what
runs on that computer. Share only with people you trust to run commands there (see
[SECURITY-REVIEW.md](SECURITY-REVIEW.md), LR-01).
