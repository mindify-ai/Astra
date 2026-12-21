#!/usr/bin/env node
// Sets the PostHog project's Authorized URLs (app URLs) to the addresses the Astra web app is served from.
//
// PostHog's toolbar launches only on these, Web analytics offers them as its domain filter, and the toolbar uses
// them as the allowlist of where it may redirect, so they must only ever name addresses Mindify AI owns. The
// desktop and phone apps have no web address (tauri://localhost is not one PostHog accepts) and need no entry:
// they send `$screen` events, which PostHog counts without one.
//
//   POSTHOG_PERSONAL_API_KEY=phx_... node scripts/posthog-authorized-urls.mjs          # show what would change
//   POSTHOG_PERSONAL_API_KEY=phx_... node scripts/posthog-authorized-urls.mjs --apply  # change it
//
// The key is a personal API key with the `project:read` and `project:write` scopes (PostHog: Settings > Personal
// API keys). It is used for this one request and never stored. The project and host come from apps/web/posthog.json.
// Entries already set in PostHog are kept: this adds what is missing and never removes anything.

import { readFileSync } from 'node:fs'

/** Where the web app runs: the hosted app, and the local dev server. */
const AUTHORIZED_URLS = ['https://goastra.cloud.run', 'http://localhost:5173']

const config = JSON.parse(readFileSync(new URL('../apps/web/posthog.json', import.meta.url), 'utf8'))
const host = (process.env.POSTHOG_API_HOST || config.host).replace(/\/+$/, '')
const project = process.env.POSTHOG_PROJECT_ID || String(config.projectId)
const key = process.env.POSTHOG_PERSONAL_API_KEY
const apply = process.argv.includes('--apply')

if (!key) {
  console.error('Set POSTHOG_PERSONAL_API_KEY to a personal API key with project:read and project:write.')
  process.exit(2)
}

const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }

/** The environment endpoint, or the older project one on instances that don't have it. */
async function endpoint() {
  for (const path of [`/api/environments/${project}/`, `/api/projects/${project}/`]) {
    const res = await fetch(`${host}${path}`, { headers })
    if (res.ok) return { path, current: await res.json() }
    if (res.status !== 404) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`)
  }
  throw new Error(`Project ${project} not found on ${host}`)
}

const { path, current } = await endpoint()
const before = Array.isArray(current.app_urls) ? current.app_urls.filter(Boolean) : []
const missing = AUTHORIZED_URLS.filter((u) => !before.includes(u))
const after = [...before, ...missing]

console.log(`Project ${project} (${current.name ?? 'unnamed'}) on ${host}`)
console.log(`Authorized URLs now: ${before.length ? before.join(', ') : '(none)'}`)
if (missing.length === 0) {
  console.log('Nothing to add.')
  process.exit(0)
}
console.log(`To add: ${missing.join(', ')}`)
if (!apply) {
  console.log('Run again with --apply to save.')
  process.exit(0)
}

const res = await fetch(`${host}${path}`, {
  method: 'PATCH',
  headers,
  body: JSON.stringify({ app_urls: after }),
})
if (!res.ok) throw new Error(`PATCH ${path}: ${res.status} ${await res.text()}`)
const saved = await res.json()
console.log(`Saved. Authorized URLs: ${(saved.app_urls ?? after).join(', ')}`)
