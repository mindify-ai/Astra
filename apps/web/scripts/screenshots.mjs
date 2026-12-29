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
  ['19-control', '/control'],
  ['28-skills', '/skills'],
  ['29-mcp', '/skills?tab=mcp'],
]
const phone = [
  ['home', '/'],
  ['missions', '/board'],
  ['control', '/control'],
  ['git', '/git'],
  ['thread', '/missions/m-014'],
  ['review', '/missions/m-015/review'],
  ['remotes', '/remotes'],
  ['settings', '/settings'],
  ['settings-features', '/settings#features'],
  ['guide', '/guide'],
  ['robotics', '/robotics'],
  ['gpu', '/gpu'],
  ['thermal', '/thermal'],
  ['skills', '/skills'],
  ['mcp', '/skills?tab=mcp'],
]

// The thermal simulation starts its flow from rest: wait until it reads against the limit before the shot.
async function settled(page, path) {
  if (path === '/thermal')
    await page
      .getByText(/the limit$/)
      .first()
      .waitFor()
}

// Desktop screens scroll inside the window, so a full-length shot makes the window as tall as its content first.
async function whole(page, path) {
  const size = page.viewportSize()
  const more = await page.evaluate(() => {
    const el = document.querySelector('#astra-screen')
    return el ? el.scrollHeight - el.clientHeight : 0
  })
  if (more > 0) await page.setViewportSize({ width: size.width, height: size.height + more })
  await page.screenshot({ path, fullPage: true })
  if (more > 0) await page.setViewportSize(size)
}

const browser = await chromium.launch()
const scale = Number(process.env.SCALE ?? 1)
for (const platform of process.env.PLATFORMS?.split(',') ?? ['mac']) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: scale })
  for (const [name, path] of desktop) {
    await page.goto(`${base}${path}${path.includes('?') ? '&' : '?'}platform=${platform}&instant`)
    await page.waitForLoadState('networkidle')
    await settled(page, path)
    await whole(page, `${out}/desktop-${platform}-${name}.png`)
  }
  await page.goto(`${base}/missions/m-014?platform=${platform}&instant`)
  // Share is behind a feature flag (packages/app/src/features.ts); the people panel is shot only when it is on.
  const share = page.getByRole('button', { name: 'Share' })
  if ((await share.count()) > 0) {
    await share.click()
    await page.screenshot({ path: `${out}/desktop-${platform}-11-people.png` })
  }
  await page.goto(`${base}/missions/m-014?platform=${platform}&instant`)
  await page.getByRole('button', { name: 'More tools' }).click()
  await page.getByRole('button', { name: 'Mini browser' }).click()
  await page.getByRole('button', { name: 'Isolated sandbox' }).click()
  await page.screenshot({ path: `${out}/desktop-${platform}-12-mini-browser.png` })
  // SSH hosts with live states (the demo's mock hosts), then the palette opened from the header indicator.
  await page.goto(`${base}/remotes?platform=${platform}&instant`)
  await page.getByRole('button', { name: 'Connect build-box' }).click()
  await page.getByRole('button', { name: 'Disconnect build-box' }).waitFor()
  await whole(page, `${out}/desktop-${platform}-14-remotes-active.png`)
  await page.getByRole('button', { name: /^SSH / }).click()
  await page.getByRole('option', { name: /Manage remote hosts/ }).waitFor()
  await page.screenshot({ path: `${out}/desktop-${platform}-15-palette-ssh.png` })
  // A first launch of the desktop app (`?firstrun`, a new workspace with mock sign-in, GitHub and folder picker),
  // step by step: the account, the project (its two choices, then GitHub in place), and Home's goal box, where
  // the trial has connected Astra Agent on the way.
  await page.goto(`${base}/?firstrun&platform=${platform}&instant`)
  await page.getByRole('button', { name: 'Get started →' }).waitFor()
  await page.getByText('Astra Agent works on your code right away').waitFor()
  await whole(page, `${out}/desktop-${platform}-20-first-account.png`)
  await page.getByRole('button', { name: 'Get started →' }).click()
  await page.getByRole('button', { name: /Open a folder/ }).waitFor()
  await page.getByText('Sync trial, 7 days left').waitFor()
  await whole(page, `${out}/desktop-${platform}-21-first-project.png`)
  await page.getByRole('button', { name: /Clone from GitHub/ }).click()
  await page.getByLabel('Your code').waitFor()
  await whole(page, `${out}/desktop-${platform}-22-first-github-code.png`)
  await page.getByRole('list', { name: 'GitHub repositories' }).waitFor()
  await whole(page, `${out}/desktop-${platform}-23-first-github-repos.png`)
  await page.getByRole('button', { name: '← Back' }).click()
  await page.getByRole('button', { name: /Open a folder/ }).click()
  await page.getByRole('heading', { name: 'Start your first mission.' }).waitFor()
  await whole(page, `${out}/desktop-${platform}-24-first-mission.png`)
  // A goal picked from the ideas under the prompt, ready to start with Enter.
  await page.getByRole('button', { name: /Find a function with no tests/ }).click()
  await whole(page, `${out}/desktop-${platform}-26-first-mission-goal.png`)
  // The trial in Settings: days left, and the three plans to keep after it.
  await page.goto(`${base}/settings?firstrun=in&platform=${platform}&instant#membership`)
  await page.getByText('Astra Member Sync trial').waitFor()
  await page.setViewportSize({ width: 1440, height: 1600 })
  await page.locator('#membership').scrollIntoViewIfNeeded()
  await page
    .locator('#membership')
    .screenshot({ path: `${out}/desktop-${platform}-25-first-trial-settings.png` })
  await page.setViewportSize({ width: 1440, height: 960 })
  // Three days before the trial ends, and on its last day: the reminder to set up billing, under the header.
  for (const left of [3, 1]) {
    await page.goto(`${base}/?firstrun=in&trial=${left}&platform=${platform}&instant`)
    await page.getByRole('button', { name: 'Set up billing →' }).waitFor()
    await page.screenshot({ path: `${out}/desktop-${platform}-27-trial-reminder-${left}.png` })
  }
  await page.close()
}
for (const platform of ['ios', 'android']) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: scale })
  for (const [name, path] of phone) {
    const [route, hash] = path.split('#')
    const query = route.includes('?') ? '&' : '?'
    await page.goto(`${base}${route}${query}platform=${platform}&instant${hash ? `#${hash}` : ''}`)
    await page.waitForLoadState('networkidle')
    await settled(page, path)
    await page.screenshot({ path: `${out}/${platform}-${name}.png` })
    if (name === 'home') {
      await page.getByRole('button', { name: 'Open sidebar' }).click()
      await page.getByRole('dialog', { name: 'Astra sidebar' }).waitFor()
      await page.screenshot({ path: `${out}/${platform}-sidebar.png` })
    }
  }
  // A first launch on the phone, signed out: the Astra account and its free trial come first, then the sign-in.
  await page.goto(`${base}/?firstrun&platform=${platform}&instant`)
  await page.getByRole('link', { name: 'Start 7-day free trial →' }).waitFor()
  await page.screenshot({ path: `${out}/${platform}-first-home.png`, fullPage: true })
  await page.getByRole('link', { name: 'Start 7-day free trial →' }).click()
  await page.getByRole('button', { name: 'Sign up or log in →' }).waitFor()
  await page.screenshot({ path: `${out}/${platform}-first-signin.png`, fullPage: true })
  await page.close()
}
await browser.close()
console.log(`screenshots → ${out}`)
