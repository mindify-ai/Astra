// End-to-end test of remote access from a browser, with no mocks:
//   browser (hosted web build) → astra-server relay → astrad offering its own local workspace.
// A computer keeps a workspace that never syncs to the relay. Its owner signs in to the web app on another
// computer, pairs with the key `astrad pair --remote` prints, and works in that workspace: what they write
// reaches the computer and a second browser. The key works once, another account sees no computers, and going
// back shows the browser's own hosted workspace again.
//
// Prereqs: `cargo build -p astra-server -p astrad` and `pnpm install`. Playwright (project or global).
// Usage: node scripts/e2e-remote.mjs [--keep] [--shots <dir>]
import { execFileSync, execSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const tmp = mkdtempSync(join(tmpdir(), 'astra-e2e-remote-'))
const RELAY = 'http://127.0.0.1:8797'
const WEB = 'http://127.0.0.1:4184'
const COMPUTER = 'Studio laptop'
const astrad = join(root, 'target/debug/astrad')
const dataDir = join(tmp, 'node')
const children = []
const keep = process.argv.includes('--keep')
const shotsAt = process.argv.indexOf('--shots')
const shots = shotsAt > 0 ? process.argv[shotsAt + 1] : undefined

async function loadPlaywright() {
  try {
    return await import('playwright')
  } catch {
    return createRequire(`${execSync('npm root -g').toString().trim()}/`)('playwright')
  }
}

function start(name, cmd, args, env = {}) {
  const child = spawn(cmd, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const log = []
  child.stdout.on('data', (d) => log.push(String(d)))
  child.stderr.on('data', (d) => log.push(String(d)))
  children.push({ name, child, log })
  return child
}

async function waitFor(url, what, headers = {}) {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(url, { headers })).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`${what} did not start (${url})`)
}

function check(cond, msg) {
  if (!cond) throw new Error(`FAILED: ${msg}`)
  console.log(`  ✓ ${msg}`)
}

/** A one-time pairing key, as the person reads it off the computer. */
const pairingKey = () =>
  JSON.parse(
    execFileSync(astrad, ['pair', '--remote', '--json', '--data-dir', dataDir], { encoding: 'utf8' }),
  ).key

async function devSession(name) {
  const res = await fetch(`${RELAY}/v1/auth/dev-token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  })
  return (await res.json()).session
}

/** A browser on some other computer: its own storage, signed in to the web app as `name`. */
async function signedIn(browser, name) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    deviceScaleFactor: shots ? 2 : 1,
  })
  const page = await context.newPage()
  await page.addInitScript(() => {
    localStorage.setItem('astra.repo', 'r-e2e')
    // One of the agents is named Claude Code, which would otherwise seat it in every role.
    localStorage.setItem('astra.claudeCodeOnly', 'off')
  })
  await page.goto(`${WEB}/?platform=mac`)
  await page.getByLabel('Developer name').fill(name)
  await page.getByRole('button', { name: 'Dev sign-in' }).click()
  await page.getByText(`Signed in as ${name}`).waitFor()
  return page
}

/** Settings, Your computers. */
async function computers(page) {
  await page.goto(`${WEB}/settings?platform=mac`)
  const section = page.getByRole('region', { name: 'Your computers' })
  await section.waitFor()
  return section
}

const shot = async (page, name) => {
  if (!shots) return
  mkdirSync(shots, { recursive: true })
  await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true })
}

const state = (page) =>
  page.evaluate(() => {
    const s = window.astra.getState()
    return { workspaceId: s.workspaceId, me: s.me, missions: Object.keys(s.missions).length }
  })

async function main() {
  // A repository on the computer, for its agents to work on.
  const repo = join(tmp, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  writeFileSync(join(repo, 'README.md'), '# pricing\n')
  execFileSync('git', ['-C', repo, 'add', '.'])
  execFileSync('git', [
    '-C',
    repo,
    '-c',
    'user.name=e2e',
    '-c',
    'user.email=e2e@example.com',
    'commit',
    '-qm',
    'init',
  ])

  // Relay (in-memory backend, dev sign-in; no billing, so remote access is open to every account).
  start('astra-server', join(root, 'target/debug/astra-server'), [], {
    DATABASE_URL: undefined,
    ASTRA_DEV_AUTH: '1',
    PORT: '8797',
    ASTRA_ALLOWED_ORIGINS: WEB,
    RUST_LOG: 'warn',
  })
  await waitFor(`${RELAY}/healthz`, 'astra-server')
  const mark = await devSession('Mark')

  // The computer: a workspace of its own, not synced to the relay, offered through it.
  const startComputer = () =>
    start(
      'astrad',
      astrad,
      [
        'run',
        '--data-dir',
        dataDir,
        '--node-id',
        'n-laptop',
        '--workspace',
        'ws-laptop',
        '--me',
        'p-mark-laptop',
        '--name',
        COMPUTER,
        '--remote-access',
        RELAY,
        '--no-mdns',
      ],
      { ASTRA_TOKEN: mark.token, RUST_LOG: 'info' },
    )
  startComputer()

  const out = join(tmp, 'web')
  execSync(`pnpm --filter @astra/web exec vite build --outDir ${out}`, {
    cwd: root,
    env: { ...process.env, VITE_ASTRA_RELAY_URL: RELAY, VITE_ASTRA_DEV_AUTH: '1' },
    stdio: 'ignore',
  })
  start('web', 'pnpm', [
    '--filter',
    '@astra/web',
    'exec',
    'vite',
    'preview',
    '--outDir',
    out,
    '--port',
    '4184',
    '--strictPort',
  ])
  await waitFor(WEB, 'web preview')

  const { chromium } = await loadPlaywright()
  const browser = await chromium.launch()
  try {
    const page = await signedIn(browser, 'Mark')
    const own = await state(page)
    check(
      own.workspaceId === mark.workspaceId && own.missions === 0,
      'the browser starts on its own workspace',
    )

    // The relay lists the computer; nothing is paired yet.
    let section = await computers(page)
    const row = section.getByRole('listitem').filter({ hasText: COMPUTER })
    await row.getByText('Not paired').waitFor()
    check(true, 'Settings lists the computer offering remote access')
    await shot(page, 'remote-browser-computers')

    // A key for some other computer is refused in the page; the computer's own key opens it.
    await row.getByRole('button', { name: 'Pair' }).click()
    const field = section.getByLabel(new RegExp(`Pairing key from ${COMPUTER}`))
    await field.fill('K7QM-2XRD · 9F3A 81C2 77E0 4B1D 9F3A')
    await section.getByRole('button', { name: 'Pair and open' }).click()
    await section.getByText(/belongs to another computer/).waitFor()
    check(true, "another computer's key is refused before dialling")

    const first = pairingKey()
    await field.fill(first)
    await shot(page, 'remote-browser-pairing')
    await section.getByRole('button', { name: 'Pair and open' }).click()
    await page.getByRole('link', { name: `ON ${COMPUTER}` }).waitFor()
    await page.waitForFunction(() => window.astra.getState().workspaceId === 'ws-laptop')
    const remote = await state(page)
    check(
      remote.workspaceId === 'ws-laptop' && remote.me === 'p-mark-laptop',
      "paired with the key, and showing the computer's workspace",
    )
    // The computer has no project yet, so its workspace opens on choosing one.
    await page.getByRole('heading', { name: 'Choose a project.' }).waitFor()
    check(new URL(page.url()).pathname === '/welcome', 'opened on choosing a project')
    await shot(page, 'remote-browser-home')

    // Work there: a repository on the computer and three command-line agents it runs, then a race.
    const agent = (id, name, script) => ({
      type: 'put',
      entity: {
        kind: 'agent',
        id,
        name,
        vendor: 'E2E',
        category: 'codingAgent',
        transport: 'CLI on this machine',
        adapter: { type: 'command', command: 'sh', args: ['-c', `cat >/dev/null; ${script}`] },
        runsOn: 'local',
        nodeId: 'n-laptop',
        commandPolicy: 'auto',
        status: 'connected',
        requiresNetwork: false,
      },
    })
    await page.evaluate(
      (bodies) => window.astra.submit(bodies),
      [
        {
          type: 'put',
          entity: {
            kind: 'repository',
            id: 'r-e2e',
            name: 'e2e/pricing',
            source: 'local',
            defaultBranch: 'main',
            path: repo,
            remoteUrl: null,
          },
        },
        agent(
          'a-one',
          'Codex',
          'printf "export const ttl = 60\\n" > cache.ts; echo "Cached with a 60s TTL."',
        ),
        agent(
          'a-two',
          'Claude Code',
          'mkdir -p lib; printf "export const cached = 1\\n" > lib/cached.ts; echo "Added a cache helper."',
        ),
        agent('a-rev', 'Gemini CLI', 'echo "Both work. A is smaller. Pick: A"'),
      ],
    )
    await page.reload()
    await page.getByText('Agents · 3 connected').waitFor()
    check((await state(page)).workspaceId === 'ws-laptop', 'a reload stays on the computer, with no key')

    await page.getByLabel('Goal').fill('/race')
    await page.getByLabel('Goal').press('Enter')
    await page.getByRole('button', { name: 'Remove Race' }).waitFor()
    await page.getByLabel('Goal').fill('Cache the pricing endpoint.')
    await page.getByRole('button', { name: /start mission/i }).click()
    await page.getByRole('list', { name: 'Thread' }).waitFor()
    const missionId = decodeURIComponent(new URL(page.url()).pathname.split('/')[2])
    let results = []
    for (let i = 0; i < 120 && !(results.length >= 2 && results.some((r) => r.reviewerPick)); i++) {
      await page.waitForTimeout(500)
      results = await page.evaluate(
        (id) => Object.values(window.astra.getState().results).filter((r) => r.missionId === id),
        missionId,
      )
    }
    check(
      results.length === 2 && results.find((r) => r.label === 'A')?.reviewerPick === true,
      'a mission started in the browser ran on the computer, and its results came back',
    )
    await shot(page, 'remote-browser-thread')

    // A second browser. The first key is spent; a new one pairs it, and it sees the mission.
    const other = await signedIn(browser, 'Mark')
    let otherSection = await computers(other)
    await otherSection
      .getByRole('listitem')
      .filter({ hasText: COMPUTER })
      .getByRole('button', { name: 'Pair' })
      .click()
    const otherField = otherSection.getByLabel(new RegExp(`Pairing key from ${COMPUTER}`))
    await otherField.fill(first)
    await otherSection.getByRole('button', { name: 'Pair and open' }).click()
    await otherSection.getByText(/did not accept that key/).waitFor()
    check(true, 'a pairing key works once')
    await otherField.fill(pairingKey())
    await otherSection.getByRole('button', { name: 'Pair and open' }).click()
    await other.getByRole('link', { name: `ON ${COMPUTER}` }).waitFor()
    await other.goto(`${WEB}/missions/${encodeURIComponent(missionId)}/review?platform=mac`)

    // It merges the pick; the first browser hears of it as it happens, and the computer's repository has it.
    await other.getByRole('button', { name: 'Merge A' }).click()
    await other.getByRole('heading', { name: 'Mission complete.' }).waitFor({ timeout: 30000 })
    await page.waitForFunction((id) => !!window.astra.getState().merges[id], missionId, { timeout: 30000 })
    const merge = await page.evaluate((id) => window.astra.getState().merges[id], missionId)
    check(
      merge?.approvedBy === 'p-mark-laptop',
      'a merge approved in a second browser reached the first, live',
    )
    const files = execFileSync('git', ['-C', repo, 'ls-files'], { encoding: 'utf8' }).split('\n')
    check(
      files.includes('cache.ts') && !files.includes('lib/cached.ts'),
      "the pick is on main in the computer's repository",
    )

    // The relay holds none of it: the account's hosted workspace is still empty.
    const hosted = await fetch(`${RELAY}/v1/remote/hosts`, {
      headers: { authorization: `Bearer ${mark.token}` },
    })
    const listed = (await hosted.json()).hosts
    check(
      listed.length === 1 && listed[0].name === COMPUTER && listed[0].workspaceId === 'ws-laptop',
      'the relay lists one computer',
    )

    // Back to the browser's own workspace, then in again without a key.
    section = await computers(page)
    await section.getByText('Remote access, encrypted end to end').waitFor()
    await shot(page, 'remote-browser-showing')
    await section.getByRole('button', { name: 'Back to this browser' }).click()
    await page.getByText('Signed in as Mark').waitFor()
    const back = await state(page)
    check(back.workspaceId === mark.workspaceId && back.missions === 0, "back on the browser's own workspace")
    section = await computers(page)
    await section
      .getByRole('listitem')
      .filter({ hasText: COMPUTER })
      .getByRole('button', { name: 'Open' })
      .click()
    await page.getByRole('link', { name: `ON ${COMPUTER}` }).waitFor()
    check(true, 'a paired browser opens the computer again without a key')

    // Someone else's account sees no computers.
    const lin = await signedIn(browser, 'Lin')
    const linSection = await computers(lin)
    await linSection.getByText(/None of your computers is offering remote access/).waitFor()
    check(true, 'another account sees none of them')

    // The computer stops: the browser says so, and picks up again when it is back.
    otherSection = await computers(other)
    await otherSection.getByText('Connected', { exact: true }).waitFor()
    const running = children.find((c) => c.name === 'astrad').child
    running.kill()
    await new Promise((r) => running.once('exit', r))
    await otherSection.getByText('Reconnecting').waitFor({ timeout: 30000 })
    await other.getByRole('link', { name: `REACHING ${COMPUTER}` }).waitFor()
    check(true, 'the browser says so when the computer stops')
    startComputer()
    await otherSection.getByText('Connected', { exact: true }).waitFor({ timeout: 60000 })
    check(true, 'and reconnects when it is back, still paired')
  } finally {
    await browser.close()
  }
}

let failed = false
try {
  await main()
  console.log('e2e remote: passed')
} catch (e) {
  failed = true
  console.error(String(e))
  for (const c of children) console.error(`--- ${c.name} log (tail)\n${c.log.join('').slice(-2000)}`)
} finally {
  for (const c of children) c.child.kill()
  if (!keep) rmSync(tmp, { recursive: true, force: true })
  else console.log(`kept ${tmp}`)
}
process.exit(failed ? 1 : 0)
