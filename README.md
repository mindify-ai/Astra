# Astra

**Every agent. One workspace.** A multi-agent development environment by Mindify AI.

Connect coding agents from any vendor or harness (Claude Code, Codex, Gemini CLI, LangGraph, the hosted Astra
agent on Viorant, or your own command) to a repository. Give them one goal, split the work or race them, steer
them with your team, approve what they run, and merge the result.

- **Platforms:** desktop (macOS, Windows, Linux), web, iOS and Android, from one React UI.
- **Runner nodes:** agents run on your machine or your server, and keys never leave it.
- **Local first:** works offline with local models (Ollama, LM Studio, llama.cpp), and syncs when connected.
- **Simulations:** agents can model a question as a reaction network (biochemistry, gene circuits, epidemics), run
  it on the runner node with nothing to install, and show the run as a chart on Review. See
  [docs/SIMULATION.md](docs/SIMULATION.md).
- **Robotics and GPUs:** read a robot description (URDF, MJCF), pose it, open it in a simulator, and start
  simulation and training missions; rent a GPU from Lambda, Google Cloud or Glows.AI and attach it as a runner node.
- **Thermal design:** a small fluid and heat solver for lightweight parts, for people (a screen) and for agents
  (a tool). See [docs/THERMAL.md](docs/THERMAL.md).

New here? Start with [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md), a step-by-step tour from first launch
to your first merge (the app has the same guide built in). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design, [docs/PROTOCOL.md](docs/PROTOCOL.md) for the sync
contract and [docs/ROADMAP.md](docs/ROADMAP.md) for what's next. To host the relay and web app yourself, follow
[docs/DEPLOY-GCP.md](docs/DEPLOY-GCP.md); the latest security review is [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

## License

Astra is available under the [PolyForm Noncommercial License 1.0.0](LICENSE). Personal and other noncommercial
use is permitted; commercial use requires a separate license from Mindify AI. The license also permits use by
specified noncommercial organizations, including educational institutions and public research organizations.
This is not an OSI-approved open-source license. Developers using Astra for work or with an anticipated commercial
application need a commercial license.

## Quick start

Requirements: Node 22+, pnpm 10, Rust 1.88+. The desktop shell also needs the platform webview: on Linux,
`libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev`.

```bash
pnpm install
```

The web app runs on an in-browser demo workspace when no relay is configured:

```bash
pnpm dev
```

To run the desktop app (a local runner node with SQLite, agents and git):

```bash
pnpm --filter @astra/desktop app:dev
```

To run the tests:

```bash
pnpm test && cargo test --workspace
```

Append `?platform=mac|windows|linux|ios|android` to a web URL to preview another platform's chrome.

### Full stack locally

This runs the relay, a runner node and the hosted web app. Agents run on your machine, in git worktrees.

```bash
cargo build -p astra-server -p astrad
```

```bash
ASTRA_DEV_AUTH=1 PORT=8787 ASTRA_ALLOWED_ORIGINS=http://127.0.0.1:5173 ./target/debug/astra-server
```

`ASTRA_DEV_AUTH=1` lets anyone sign in under any name, so it is for local use only: the relay refuses to start with
it when `DATABASE_URL` is set or when running on Cloud Run.

Get a session, then start a runner signed in as that person:

```bash
curl -s -X POST localhost:8787/v1/auth/dev-token -H 'content-type: application/json' -d '{"name":"Mark"}'
```

```bash
ASTRA_TOKEN=<token> ./target/debug/astrad run --workspace ws-dev --me p-dev-mark --node-id n-desk --relay-url http://127.0.0.1:8787
```

The runner announces itself to the workspace (as `--name`, else its host name). On _Connect agents_, pick it under
_Runs on_ to run an agent there. Start `astrad` the same way on a server to attach agents that run on that box.

```bash
VITE_ASTRA_RELAY_URL=http://127.0.0.1:8787 VITE_ASTRA_DEV_AUTH=1 pnpm dev
```

`pnpm e2e` automates all of this. It signs in, adds a repository and agents, races two builders, merges the
reviewer's pick, and checks the git result.

### Browser mode: open a computer from another one

Remote access also works from the web app, so any browser can open the workspace on one of your computers,
local-only workspaces included. On the computer, turn on _Settings, Remote access_ in the desktop app and choose
_Pair a device_. In the web app, signed in to the same account, open _Settings, Your computers_, pick the
computer and type the pairing key. The tab then shows that computer's missions, threads and approvals (_ON
<computer>_ in the header); agents keep running there, and its files, terminal and keys stay there. The relay
only passes encrypted traffic between the two.

A headless machine offers itself the same way. Its workspace stays on that machine:

```bash
ASTRA_TOKEN=<token> ./target/debug/astrad run --workspace ws-box --me p-me --node-id n-box --name "Build box" --remote-access http://127.0.0.1:8787
./target/debug/astrad pair --remote   # prints a pairing key, valid once for ten minutes
```

`pnpm e2e` covers this too: a browser pairs with `astrad` through the relay, starts a mission there and merges it.

### Web sign-in

_Continue with GitHub_ takes you to GitHub's own sign-in page and back into the app, signed in (the redirect
flow, run by the relay). When the relay has no client secret it falls back to the device flow: Astra shows a code
and you approve it on GitHub. Either way no password or GitHub token ever reaches the browser. GitLab is hidden for
now.

| Variable (build time)        | Effect                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_ASTRA_RELAY_URL`       | Relay base URL, e.g. `https://sync.example.com`. Unset: the in-browser demo workspace, no sign-in.                                     |
| `VITE_ASTRA_DEV_AUTH=1`      | Also shows a developer sign-in form (relay started with `ASTRA_DEV_AUTH=1`).                                                           |
| `VITE_CLERK_PUBLISHABLE_KEY` | Clerk publishable key: Astra accounts (SIGN UP / LOG IN) on the web, and the desktop's browser sign-in through it. Unset: GitHub only. |
| `VITE_POSTHOG_KEY`           | PostHog project API key (web and desktop). Unset: no usage data is sent. See docs/ARCHITECTURE.md, Security.                           |
| `VITE_POSTHOG_HOST`          | PostHog ingestion host. Default `https://us.i.posthog.com` (use `https://eu.i.posthog.com` for EU).                                    |

- **Astra accounts (Clerk).** Build the web app with `VITE_CLERK_PUBLISHABLE_KEY` and start the relay with the
  same `CLERK_PUBLISHABLE_KEY` (or `ASTRA_CLERK_ISSUER=<Frontend API URL>`). In Clerk, add the web app's origin as
  an allowed origin. Optionally give the relay `CLERK_SECRET_KEY`: it then shows each person's name and links a
  Clerk account that signed in with GitHub to that person's earlier GitHub sign-in. The desktop app signs in
  through the web app (`ASTRA_WEB_URL`, default the first `ASTRA_ALLOWED_ORIGINS` entry).
- **Astra Member (Stripe, US$10 a month).** Syncing through the sync server, remote access and monitoring: with these set, the relay refuses to sync for anyone who is not a member (signing in and billing stay open). In Stripe, create a recurring
  $10/month USD price and a webhook endpoint at `https://<relay>/v1/billing/webhook` for
  `checkout.session.completed` and `customer.subscription.*`. Start the relay with `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET` (the endpoint's `whsec_…`) and `STRIPE_PRO_PRICE_ID` (the $10 price; the variable keeps
  its old name). Settings then offers BECOME A MEMBER and MANAGE BILLING, and remote access opens for members. For local testing, `stripe listen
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
  - **Sign in to sync** (Welcome, Settings, the app menu): your Astra account, on a sync server, by default
    `https://goastra.cloud.run` (override at build time with `VITE_ASTRA_RELAY_URL`, or type another address).
    _Sign up or log in_ opens the Astra account page in your default browser; when you finish, the browser comes
    back to a loopback port the app listens on, and Astra returns to the front on that workspace. GitHub is not
    offered here. (Only a self-hosted server without Astra accounts falls back to GitHub through the relay.)
  - **Continue with GitHub** (GitHub on this machine, to list and clone repositories): it talks to GitHub itself,
    with the OAuth app client id built into `apps/desktop/src-tauri/src/github.rs` (override at build time with
    `ASTRA_GITHUB_CLIENT_ID`; that app needs **Enable Device Flow** too). GitHub's redirect flow needs a client
    secret, and none can ship in an app, so this route uses a code: GitHub opens with the code already copied, and
    Astra comes back to the front once you approve. Then the Repo screen lists your GitHub repositories and clones
    one into `~/Astra` in one click.

## Layout

| Path                                        | What                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `apps/web`                                  | Web SaaS (Vite, offline app shell)                                                          |
| `apps/desktop`                              | Tauri 2 app: desktop, iOS and Android                                                       |
| `packages/tokens` · `ui` · `client` · `app` | Design tokens, UI primitives, sync client, screens                                          |
| `packages/thermal`                          | The fluid and heat solver as WebAssembly, for the Thermal design screen                     |
| `crates/*`                                  | Rust core: protocol, store, sync, runtime, LLM providers, node, `astrad`, `astra-server`    |
| `crates/astra-thermal{,-wasm}`              | Fluid and heat solver with lightening; its `astra-thermal` command and browser build        |
| `infra/gcp`                                 | Terraform for Google Cloud: Cloud Run relay, Cloud SQL, CDN-hosted web app, keyless deploys |
| `docs/DEPLOY-GCP.md`                        | One-page guide to deploying on Google Cloud                                                 |
| `docs/SECURITY-REVIEW.md`                   | Security review: findings, their status, and what was checked                               |
| `fixtures/`                                 | Demo workspace, conformance cases (reducer, thermal solver) and example models, Rust and TS |

## Phones

The Tauri project generates native iOS and Android projects (needs Xcode or the Android SDK/NDK):

```bash
pnpm --filter @astra/desktop ios:init
```

```bash
pnpm --filter @astra/desktop android:init
```

Release builds for every platform run in `.github/workflows/release.yml`. Every pull request runs
`.github/workflows/ci.yml` (lint, types, tests, Terraform, end to end) and `.github/workflows/security.yml`
(cargo audit, pnpm audit, TruffleHog, zizmor, CodeQL, dependency review). Rust is pinned in `rust-toolchain.toml`.

### macOS: "Astra.app is damaged and can't be opened"

macOS says this when a downloaded app's bundle signature is missing or broken. Release builds are now always
signed: with the Developer ID and notarized when the `APPLE_*` repository secrets are set
(`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, plus `APPLE_ID`, `APPLE_PASSWORD`
and `APPLE_TEAM_ID` for notarization), and ad-hoc otherwise. The release job fails if `codesign --verify` rejects
the app.

The quickest way to install is the one-line installer from the landing page. It downloads with curl, which
doesn't quarantine the app, so macOS opens it without a prompt (and it repairs builds made before this fix):

```bash
curl -fsSL https://astra.mindifyai.dev/install.sh | sh
```

A `.dmg` downloaded in a browser and ad-hoc signed opens after you allow it once: **System Settings → Privacy &
Security → Open Anyway**. For a build downloaded before this fix, re-sign it locally and clear the quarantine flag:

```bash
codesign --force --deep --sign - /Applications/Astra.app
xattr -dr com.apple.quarantine /Applications/Astra.app
```
