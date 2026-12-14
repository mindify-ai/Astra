// Screenshots every route on desktop (each OS title bar) and phones, for design review.
// Usage: pnpm --filter @astra/web build && node scripts/screenshots.mjs [outDir] [baseUrl]

import { execSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'

// Use the project's Playwright if installed, otherwise the machine-wide one.
async function loadPlaywright() {
  try {
    return await import('playwright')
  } catch {
    const globalRoot = execSync('npm root -g').toString().trim()
    return createRequire(`${globalRoot}/`)('playwright')
  }
}
const { chromium } = await loadPlaywright()

const out = process.argv[2] ?? 'screenshots'
const base = process.argv[3] ?? 'http://127.0.0.1:4173'
mkdirSync(out, { recursive: true })

const desktop = [
  ['01-welcome', '/welcome'],
  ['02-repo', '/setup/repo'],
  ['03-connect', '/setup/agents'],
  ['04-home', '/'],
  ['05-launch', '/missions/new'],
  ['06-thread', '/missions/m-014'],
  ['07-review', '/missions/m-015/review'],
  ['08-merged', '/missions/m-013/merged'],
  ['09-map', '/missions/m-014/map'],
  ['10-board', '/board'],
  ['11-git', '/git'],
  ['13-remotes', '/remotes'],
  ['14-settings', '/settings'],
  ['15-guide', '/guide'],
  ['16-robotics', '/robotics'],
  ['17-gpu', '/gpu'],
  ['18-thermal', '/thermal'],
]
const phone = [
  ['home', '/'],
  ['git', '/git'],
  ['thread', '/missions/m-014'],
  ['review', '/missions/m-015/review'],
  ['remotes', '/remotes'],
  ['settings', '/settings'],
  ['guide', '/guide'],
  ['robotics', '/robotics'],
  ['gpu', '/gpu'],
  ['thermal', '/thermal'],
]

// The thermal simulation starts its flow from rest: wait until it reads against the limit before the shot.
async function settled(page, path) {
  if (path === '/thermal')
    await page
      .getByText(/the limit$/)
      .first()
      .waitFor()
}

const browser = await chromium.launch()
const scale = Number(process.env.SCALE ?? 1)
for (const platform of process.env.PLATFORMS?.split(',') ?? ['mac']) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: scale })
  for (const [name, path] of desktop) {
    await page.goto(`${base}${path}?platform=${platform}&instant`)
    await page.waitForLoadState('networkidle')
    await settled(page, path)
    await page.screenshot({ path: `${out}/desktop-${platform}-${name}.png`, fullPage: true })
  }
  await page.goto(`${base}/missions/m-014?platform=${platform}&instant`)
  // SHARE is behind a feature flag (packages/app/src/features.ts); the people panel is shot only when it is on.
  const share = page.getByRole('button', { name: 'SHARE' })
  if ((await share.count()) > 0) {
    await share.click()
    await page.screenshot({ path: `${out}/desktop-${platform}-11-people.png` })
  }
  await page.goto(`${base}/missions/m-014?platform=${platform}&instant`)
  await page.getByRole('button', { name: 'Mini browser' }).click()
  await page.getByRole('button', { name: 'Isolated sandbox' }).click()
  await page.screenshot({ path: `${out}/desktop-${platform}-12-mini-browser.png` })
  // SSH hosts with live states (the demo's mock hosts), then the palette opened from the header indicator.
  await page.goto(`${base}/remotes?platform=${platform}&instant`)
  await page.getByRole('button', { name: 'Connect build-box' }).click()
  await page.getByRole('button', { name: 'Disconnect build-box' }).waitFor()
  await page.screenshot({ path: `${out}/desktop-${platform}-14-remotes-active.png`, fullPage: true })
  await page.getByRole('button', { name: /^SSH / }).click()
  await page.getByRole('option', { name: /Manage remote hosts/ }).waitFor()
  await page.screenshot({ path: `${out}/desktop-${platform}-15-palette-ssh.png` })
  // A first launch of the desktop app (`?firstrun`, a new workspace with mock sign-in, folder picker and credit):
  // Welcome before and after signing in, then the folder that leads to Home with the built-in agent connected.
  await page.goto(`${base}/?firstrun&platform=${platform}&instant`)
  await page.getByRole('link', { name: 'Start 7-day free trial →' }).waitFor()
  await page.screenshot({ path: `${out}/desktop-${platform}-20-first-welcome.png`, fullPage: true })
  await page.goto(`${base}/signin?firstrun&platform=${platform}&instant`)
  await page.getByRole('button', { name: /7-day free trial/ }).waitFor()
  await page.screenshot({ path: `${out}/desktop-${platform}-21-first-signin.png`, fullPage: true })
  await page.goto(`${base}/?firstrun=in&platform=${platform}&instant`)
  await page.getByText(/^Astra credit:/).waitFor()
  await page.screenshot({ path: `${out}/desktop-${platform}-22-first-signed-in.png`, fullPage: true })
  // The trial in Settings: days left, and the three plans to keep after it.
  await page.goto(`${base}/settings?firstrun=in&platform=${platform}&instant#membership`)
  await page.getByText('Pro trial').waitFor()
  await page.locator('#membership').scrollIntoViewIfNeeded()
  await page
    .locator('#membership')
    .screenshot({ path: `${out}/desktop-${platform}-25-first-trial-settings.png` })
  await page.goto(`${base}/?firstrun=in&platform=${platform}&instant`)
  await page.getByText(/^Astra credit:/).waitFor()
  await page.getByRole('button', { name: 'Open a local folder →' }).click()
  await page.getByRole('meter', { name: 'Astra credit' }).waitFor()
  await page.screenshot({ path: `${out}/desktop-${platform}-23-first-home.png`, fullPage: true })
  await page.getByRole('link', { name: '+ Connect an agent' }).click()
  await page.getByRole('heading', { name: 'Astra agent' }).waitFor()
  await page.screenshot({ path: `${out}/desktop-${platform}-24-first-connect.png`, fullPage: true })
  await page.close()
}
for (const platform of ['ios', 'android']) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: scale })
  for (const [name, path] of phone) {
    await page.goto(`${base}${path}?platform=${platform}&instant`)
    await page.waitForLoadState('networkidle')
    await settled(page, path)
    await page.screenshot({ path: `${out}/${platform}-${name}.png` })
  }
  // A first launch on the phone, signed out: the Astra Member account and its free trial come first.
  await page.goto(`${base}/?firstrun&platform=${platform}&instant`)
  await page.getByRole('link', { name: 'Start 7-day free trial →' }).waitFor()
  await page.screenshot({ path: `${out}/${platform}-first-home.png`, fullPage: true })
  await page.close()
}
await browser.close()
console.log(`screenshots → ${out}`)
