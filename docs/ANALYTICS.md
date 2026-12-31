# Usage data, cohorts and retention

Astra sends usage data to [PostHog](https://posthog.com) from builds that have a project key
(`VITE_POSTHOG_KEY`, see [CONFIGURATION.md](CONFIGURATION.md)). This page lists what is sent, and how to read
onboarding, trial conversion and retention from it. What is never sent, and how a person turns it off, is in
[ARCHITECTURE.md](ARCHITECTURE.md) under Security; the code is `packages/client/src/telemetry.ts` and
`packages/app/src/shell/TelemetryBridge.tsx`.

The rules every event follows: a name, plus enums, booleans and counts. Never code, goals, messages, file or
repository names, URLs, names, emails or keys. Each device can turn usage data off in Settings, and it is off by
default where the browser sends Do Not Track or Global Privacy Control, so the numbers undercount.

## The Usage screen

Beside PostHog, the sync server counts usage from its own database for its admins (`ASTRA_ADMINS`,
[CONFIGURATION.md](CONFIGURATION.md#usage-of-astra)): open **Usage of Astra** in the web app's account menu. The two
answer different questions and will not agree:

|               | Usage screen                                                       | PostHog                                                          |
| ------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Source        | Accounts, plans, the op log and the credit ledger in Postgres      | Events the apps send                                             |
| Covers        | Everyone signed in whose workspace syncs, or who spends credit     | Devices with usage data on, signed in or not                     |
| Good for      | Real counts of people, missions, merges, credit; who they are      | Screens, onboarding before sign-in, where people stop in the app |
| Does not know | Work while signed out or not syncing; which screens people look at | People who turned usage data off                                 |

"Active" there means a person wrote something (a mission, a message, a note), sent a command or spent credit that
day. Signing in is not activity, and neither is what a runner node or the relay writes. Days are UTC and are when the
work reached the relay, so work done offline counts on the day it synced. It reads kinds, ids, dates and enums out of
the op log, never goals, messages, notes or code; the code is `crates/astra-server/src/usage.rs`.

## Who an event belongs to

- Signed out, an event belongs to the device (PostHog's anonymous id). No person profile is made.
- Signed in to a sync server, events belong to the person: a truncated SHA-256 of their Astra person id, the same
  on every device they use. Signing out resets it.

A signed-in person has these properties and no others:

| Property        | Kind     | Meaning                                                                      |
| --------------- | -------- | ---------------------------------------------------------------------------- |
| `plan`          | set      | `free`, `trial`, `sync`, `pro` or `max`: how their plan stands now.          |
| `trial_ends_on` | set      | The day their no-card trial ends or ended (`2026-12-27`), when they had one. |
| `first_plan`    | set once | The plan they were on when first seen.                                       |
| `first_seen_on` | set once | The UTC day they were first seen signed in.                                  |

Every event also carries `app` (`web`, `desktop`), `platform` and `version`.

## Setting up the project

Nothing is sent until both of these are done; PostHog's health checks ("No live events", "No authorized URLs")
report each one that is missing.

1. **The key in the builds.** Set the repository variable `POSTHOG_KEY` (GitHub: Settings → Secrets and
   variables → Actions → Variables) to the project API key, `phc_…` (PostHog: Project settings → Project API key).
   It is public and write-only. Set `POSTHOG_HOST` too if the project is not on PostHog Cloud US. The deploy
   workflow builds the web app with them and the release workflow the desktop and phone apps; both warn on the run
   while the variable is empty. Then redeploy (or push to `main`) and cut a release: a build only has the key it
   was built with.
2. **Authorized URLs.** The addresses the web app is served from, so the toolbar can open there and Web
   analytics can filter by domain. They are the toolbar's redirect allowlist, so list only addresses we own:

   ```bash
   POSTHOG_PERSONAL_API_KEY=phx_… pnpm posthog:urls          # shows what would change
   POSTHOG_PERSONAL_API_KEY=phx_… pnpm posthog:urls --apply  # adds the missing ones, removes nothing
   ```

   The list (`https://goastra.cloud.run`, `http://localhost:5173`) is in `scripts/posthog-authorized-urls.mjs`;
   the personal key needs `project:read` and `project:write`. The same can be done by hand under Project settings →
   Authorized URLs. The desktop and phone apps need no entry.

To check: open the web app (with usage data on in Settings), then PostHog → Activity → Live events. A `$pageview`
whose `$pathname` is a route template such as `/missions/$missionId` appears within seconds; the desktop app sends
`$screen` with `$screen_name` set the same way.

## Web analytics and app views

- **Web.** Each screen is a `$pageview`, and every event the web app sends (including `$pageleave` and errors)
  carries `$current_url`, `$host` and `$pathname` built from the site's own origin and the route template. That is
  what PostHog's Web analytics dashboard counts visitors, sessions, entry paths, top pages and bounce rate from,
  while the address actually open (ids, query, referrer) is never sent.
- **Desktop and phones.** Each screen is a `$screen` with `$screen_name` set to the route template. The app has no
  web address, so none is sent; use the dashboard's app view, or product analytics on `$screen`.

An insight over both uses the `route` property, which every screen view carries on every app.

## Events

| Event                                      | Properties                                                  | Sent when                                                                             |
| ------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `app_opened`                               | `client`, `layout`                                          | The app starts.                                                                       |
| `app_active`                               | `client`, `layout`                                          | At most once a UTC day on a device: on start, or when the window is next looked at.   |
| `$pageview` (web) / `$screen` (apps)       | `route` (a template such as `/missions/$missionId`)         | A screen opens.                                                                       |
| `signin_viewed`                            | `first_run`                                                 | The sign-in screen opens (`first_run`: as step 1 of the way in).                      |
| `signup_started`                           | `method` (`astra`, `github`), `intent`                      | The sign-in button is pressed (`intent`: `signup`, `login`, or null where it is one). |
| `signed_in`                                | `app`, and `sync` (desktop) or `method` (web)               | Signing in succeeded.                                                                 |
| `onboarding_account_skipped`               |                                                             | "Use Astra without an account" is pressed.                                            |
| `project_step_viewed`                      | `can_open`                                                  | Step 2 opens (`can_open`: this app can open a folder or clone).                       |
| `project_source_chosen`                    | `source` (`folder`, `github`), `connected`                  | One of the two project cards is pressed.                                              |
| `github_connected`                         | `from`                                                      | GitHub's device code was approved.                                                    |
| `project_added`                            | `source`, `first`, `anyway`                                 | A repository was added (`first`: the workspace had none).                             |
| `project_blocked`                          | `reason` (`notGit`, `noCommits`)                            | The chosen folder cannot take a mission as it is.                                     |
| `project_clone_failed`                     | `reason`                                                    | A clone from GitHub failed.                                                           |
| `onboarding_agent_connected`               | `agent`, `ok`                                               | Astra Agent was connected on the way to the first mission.                            |
| `example_goal_used`                        | `index`                                                     | One of the ideas under the prompt was picked.                                         |
| `mission_created`                          | `mode`                                                      | A mission starts. The first one is activation.                                        |
| `message_sent`                             | `side`                                                      | A person writes in a thread.                                                          |
| `command_sent`                             | `command`                                                   | A command goes to a runner node (approve, merge, …).                                  |
| `trial_started`                            |                                                             | A device first sees its person on the trial.                                          |
| `trial_reminder_shown`                     | `stage` (`soon`, `last`), `days_left`                       | The reminder to set up billing appears, once per stage on a device.                   |
| `trial_reminder_dismissed`                 | `stage`                                                     | "Later" is pressed.                                                                   |
| `billing_opened`                           | `action`, `from`, `level`, `days_left` or `trial_ended`     | Stripe's checkout or portal is opened (`from`: `trialReminder`, `syncPaused`, …).     |
| `plan_changed`                             | `from`, `to`                                                | A device sees its person's plan differ from what it last saw.                         |
| `update_available`                         | `kind` (`install`, `reload`), `version`, `from_version`     | A newer Astra is found, once per version a session (docs/UPDATES.md).                 |
| `update_started`                           | `kind`, `version`, `from` (`banner`, `settings`, `palette`) | "Update now" (or "Reload") is pressed.                                                |
| `update_failed`                            | `kind`, `code`                                              | Installing an update failed (`network`, `signature`, `permission`, …).                |
| `update_dismissed`                         | `kind`, `version`                                           | "Later" is pressed on the update banner.                                              |
| `setting_changed`                          | `setting`, `value`                                          | A setting is changed.                                                                 |
| `signed_out`                               |                                                             | Signing out.                                                                          |
| `telemetry_enabled` / `telemetry_disabled` |                                                             | Usage data is turned on or off (the opt-out itself is the last event sent).           |

`trial_started` and `plan_changed` are seen per device, so a person with two devices sends each twice. Count them
by unique persons, or as "first time for user".

## Reading it in PostHog

Make these under **Product analytics → New insight**. Each query below can also be pasted into an insight's
source editor, or run through PostHog's query API (`POST /api/projects/:project_id/query/` with a personal API key
that has the Query Read scope).

### Weekly cohort retention

Of the people who signed in for the first time in a week, how many used Astra again in each week after.

- Insight type: **Retention**
- Cohortizing event: `signed_in`, **first time**
- Returning event: `app_active`
- Period: **Week**, 8 intervals
- Breakdown (optional): person property `first_plan` or `plan`

```json
{
  "kind": "RetentionQuery",
  "dateRange": { "date_from": "-8w" },
  "retentionFilter": {
    "targetEntity": { "id": "signed_in", "type": "events" },
    "returningEntity": { "id": "app_active", "type": "events" },
    "retentionType": "retention_first_time",
    "period": "Week",
    "totalIntervals": 8
  }
}
```

For retention of people who got value, not only came back, use `mission_created` as the returning event. For
daily retention during the trial, set the period to **Day** with 8 intervals: day 7 is the day the trial ends.

### Onboarding funnel

Where new people stop on the way to a first mission.

```json
{
  "kind": "FunnelsQuery",
  "dateRange": { "date_from": "-30d" },
  "series": [
    { "kind": "EventsNode", "event": "signin_viewed" },
    { "kind": "EventsNode", "event": "signup_started" },
    { "kind": "EventsNode", "event": "signed_in" },
    { "kind": "EventsNode", "event": "project_added" },
    { "kind": "EventsNode", "event": "mission_created" }
  ],
  "funnelsFilter": {
    "funnelWindowInterval": 7,
    "funnelWindowIntervalUnit": "day"
  }
}
```

The first two steps happen before there is a person, on the device's anonymous id; PostHog joins them to the
person when `signed_in` identifies them on the same device. On the desktop app the account page opens in the
browser, so those steps and `signed_in` are the app's own.

### Trial to paid

```json
{
  "kind": "FunnelsQuery",
  "dateRange": { "date_from": "-60d" },
  "series": [
    { "kind": "EventsNode", "event": "trial_started" },
    { "kind": "EventsNode", "event": "trial_reminder_shown" },
    { "kind": "EventsNode", "event": "billing_opened" },
    { "kind": "EventsNode", "event": "plan_changed" }
  ],
  "funnelsFilter": {
    "funnelWindowInterval": 14,
    "funnelWindowIntervalUnit": "day"
  }
}
```

Filter the last step to `from = trial` and `to` any of `sync`, `pro`, `max` for conversions; `to = free` is a
trial that ended without one.

### Cohorts

Under **People → Cohorts**, by person property:

- **On trial**: `plan` = `trial`
- **Paying**: `plan` is any of `sync`, `pro`, `max`
- **Trial ended, not paying**: `plan` = `free` and `trial_ends_on` is set
- **Trial ending this week**: `plan` = `trial` and `trial_ends_on` within the next 7 days

Use a cohort as a filter on the retention insight to compare, for example, how people who converted and people
who did not came back in their first week.
