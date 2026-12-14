// End-to-end test of Astra credit, with no mocks other than Anthropic itself:
//   this script (sync protocol) → astra-server relay → astrad runner → the real OpenCode binary
//   → the relay's metered Claude gateway → a stand-in for Anthropic in this file.
// Signs in with a dev token, connects Astra Code, the built-in coding agent (which has no key, so it runs on Astra credit),
// starts a mission on it, waits for the model's reply in the mission thread, then checks that the relay charged
// exactly what the price list says for the token counts the stand-in reported, and that only the relay's own
// key ever reached the provider.
//
// It speaks the sync protocol to the relay itself instead of driving the web app (see "Sync wire protocol" in
// docs/PROTOCOL.md): what is under test is the runner, OpenCode and the gateway, not the screens.
//
// Prereqs: `cargo build -p astra-server -p astrad`, and the OpenCode binary the desktop app ships with
// (`node apps/desktop/scripts/fetch-opencode.mjs`, or ASTRA_OPENCODE=<path>). Without the binary this prints
// one line and passes, unless ASTRA_E2E_REQUIRE_OPENCODE=1.
// Usage: node scripts/e2e-credit.mjs [--keep] [--trace]
//        --keep leaves the temp dir for inspection; --trace prints what reaches the stand-in for Anthropic.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const RELAY = 'http://127.0.0.1:8807'
const NODE = 'n-desk'
const AGENT = 'a-astra-code'
/** The relay's own provider key: the only credential the stand-in for Anthropic may ever see. */
const RELAY_KEY = 'sk-ant-e2e-relay-key'
const GRANT_MICROS = 5_000_000
const DEFAULT_MODEL = 'claude-sonnet-5-5'
const OTHER_MODEL = 'claude-opus-5-5'
const REPLY = 'Hello from the e2e model.'
const children = []
const keep = process.argv.includes('--keep')
const trace = process.argv.includes('--trace')

/** US dollars per million tokens, from "Credit and the Claude gateway" in docs/PROTOCOL.md. */
const PRICES = {
  'claude-sonnet-5-5': { input: 2, cacheRead: 0.1, output: 10 },
  'claude-opus-5-5': { input: 4, cacheRead: 0.2, output: 20 },
  'claude-haiku-5-5': { input: 0.1, cacheRead: 0.01, output: 0.5 },
}

/**
 * The token counts the stand-in reports for each model. The cache reads leave every request a small fraction of
 * a micro-USD over, so rounding each request up costs more than rounding their sum would: the total tells the
 * two apart. Prompts stay far below the length where a model costs more.
 */
const USAGE = {
  'claude-sonnet-5-5': { input: 1203, cacheRead: 3, output: 41 },
  'claude-opus-5-5': { input: 911, cacheRead: 1, output: 29 },
  'claude-haiku-5-5': { input: 1230, cacheRead: 2, output: 58 },
}

/** What the relay should charge for one request, in micro-USD: each request is rounded up on its own. */
function costMicros(model) {
  const [price, usage] = [PRICES[model], USAGE[model]]
  // One US dollar per million tokens is 1000 nano-USD per token.
  const nanos = ['input', 'cacheRead', 'output'].reduce(
    (sum, k) => sum + usage[k] * Math.round(price[k] * 1000),
    0,
  )
  return Math.ceil(nanos / 1000)
}

/** Where the OpenCode binary is: ASTRA_OPENCODE, else where `fetch-opencode.mjs` puts this machine's. */
function opencodeBinary() {
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: this script is not a turbo task
  const configured = process.env.ASTRA_OPENCODE
  if (configured) return configured
  let triple
  try {
    triple = /^host: (.+)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1]?.trim()
  } catch {}
  if (!triple) {
    const arch = { arm64: 'aarch64', x64: 'x86_64' }[process.arch]
    const os = { darwin: 'apple-darwin', linux: 'unknown-linux-gnu', win32: 'pc-windows-msvc' }[
      process.platform
    ]
    triple = `${arch}-${os}`
  }
  const exe = triple.includes('windows') ? '.exe' : ''
  return join(root, 'apps/desktop/src-tauri/binaries', `astra-opencode-${triple}${exe}`)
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
  children.push({ name, child, log, exited: new Promise((done) => child.once('exit', done)) })
  return child
}

async function waitFor(url, what) {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(url)).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`${what} did not start (${url})`)
}

/** Polls `read` until it returns something truthy; fails with `what` after `seconds`. */
async function until(what, read, seconds = 120) {
  for (let i = 0; i < seconds * 4; i++) {
    const value = await read()
    if (value) return value
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`FAILED: timed out waiting for ${what}`)
}

function check(cond, msg) {
  if (!cond) throw new Error(`FAILED: ${msg}`)
  console.log(`  ✓ ${msg}`)
}

// ------------------------------------------------------------------------------- the stand-in for Anthropic

const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')

/** A Messages reply the way the API streams it: the prompt's counts first, the output's at the end. */
function streamedReply(model, usage) {
  return sse([
    {
      type: 'message_start',
      message: {
        id: `msg_${randomBytes(8).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: usage.input,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: usage.cacheRead,
          output_tokens: 1,
        },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'ping' },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: usage.output },
    },
    { type: 'message_stop' },
  ])
}

/** The same reply, whole. */
function plainReply(model, usage) {
  return {
    id: `msg_${randomBytes(8).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: REPLY }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: usage.input,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: usage.cacheRead,
      output_tokens: usage.output,
    },
  }
}

/**
 * Starts the stand-in on a free port. `requests` gets one entry for each Messages request it answered, and
 * `strays` one line for anything else that reached it.
 */
async function startAnthropic() {
  const requests = []
  const strays = []
  const log = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://anthropic.test')
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      let body = null
      try {
        body = JSON.parse(raw)
      } catch {}
      if (req.method !== 'POST' || url.pathname !== '/v1/messages' || !body) {
        strays.push(`${req.method} ${req.url}`)
        log.push(`${strays.at(-1)} (not a Messages request)\n`)
        return json(404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } })
      }
      // Anything but the relay's own key is a credential that should have stopped at the relay: a second key
      // header, or a token (the gateway's and the session's are both JWTs) in any header at all.
      const carried = Object.entries(req.headers).filter(([name]) => name !== 'x-api-key')
      const seen = {
        model: body.model,
        stream: body.stream === true,
        maxTokens: body.max_tokens,
        query: url.search,
        relayKey: req.headers['x-api-key'] === RELAY_KEY,
        callerCredentials:
          'authorization' in req.headers ||
          carried.some(([, value]) => /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/.test(String(value))),
        version: req.headers['anthropic-version'],
        beta: req.headers['anthropic-beta'],
        userAgent: req.headers['user-agent'],
        fields: Object.keys(body).sort(),
        tools: Array.isArray(body.tools) ? body.tools.length : 0,
        // Everything that arrived, to search for a token this test knows.
        raw: `${JSON.stringify(req.headers)}\n${raw}`,
      }
      requests.push(seen)
      const { raw: _raw, ...shown } = seen
      log.push(`POST ${req.url} ${JSON.stringify(shown)}\n`)
      if (trace) console.log(`  provider ← ${log.at(-1).trimEnd()}`)
      const usage = USAGE[body.model]
      if (!usage) {
        return json(404, {
          type: 'error',
          error: { type: 'not_found_error', message: `model: ${body.model}` },
        })
      }
      if (!seen.stream) return json(200, plainReply(body.model, usage))
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.end(streamedReply(body.model, usage))
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  return { server, requests, strays, log, url: `http://127.0.0.1:${server.address().port}` }
}

// ------------------------------------------------------------------------------------------ the sync client

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function ulid() {
  let time = ''
  for (let i = 0, t = Date.now(); i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD[t % 32] + time
  return time + Array.from(randomBytes(16), (b) => CROCKFORD[b % 32]).join('')
}

/**
 * A client of the relay's sync endpoint, as the web app is one (`packages/client/src/remote.ts`): JSON frames,
 * a hello with the session, ops pushed and received. It keeps the entities the ops describe, newest write
 * last, which is all this test reads.
 */
async function connectSync(session) {
  const nodeId = `n-e2e-${randomBytes(3).toString('hex')}`
  const entities = new Map()
  const results = new Map()
  let clock = { ms: 0, counter: 0 }
  let failure = null

  function receive(op) {
    const [ms, counter] = op.hlc.split(':').map(Number)
    if (ms > clock.ms || (ms === clock.ms && counter > clock.counter)) clock = { ms, counter }
    const b = op.body
    if (b.type === 'put') entities.set(`${b.entity.kind}/${b.entity.id}`, b.entity)
    else if (b.type === 'patch') {
      const key = `${b.entityKind}/${b.id}`
      if (entities.has(key)) entities.set(key, { ...entities.get(key), ...b.fields })
    } else if (b.type === 'delete') entities.delete(`${b.entityKind}/${b.id}`)
    else if (b.type === 'commandResult') results.set(b.commandOp, { ok: b.ok, error: b.error })
  }

  const url = new URL('/v1/sync', RELAY)
  url.protocol = 'ws'
  url.searchParams.set('format', 'json')
  const ws = new WebSocket(url)
  await new Promise((welcome, refuse) => {
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          t: 'hello',
          workspaceId: session.workspaceId,
          nodeId,
          cursor: 0,
          token: session.token,
        }),
      )
    ws.onmessage = (ev) => {
      const frame = JSON.parse(String(ev.data))
      if (frame.t === 'welcome') welcome()
      else if (frame.t === 'ops') frame.ops.forEach(receive)
      else if (frame.t === 'error') {
        failure = `the relay refused the sync connection: ${frame.message}`
        refuse(new Error(failure))
      }
    }
    ws.onerror = () => refuse(new Error('could not reach the relay sync endpoint'))
    ws.onclose = () => {
      failure ??= 'the sync connection closed'
    }
  })

  /** Stamps the bodies as ops from the signed-in person and pushes them. */
  function submit(bodies) {
    if (failure) throw new Error(`FAILED: ${failure}`)
    const ops = bodies.map((body) => {
      const wall = Date.now()
      clock = wall > clock.ms ? { ms: wall, counter: 0 } : { ms: clock.ms, counter: clock.counter + 1 }
      const hlc = `${String(clock.ms).padStart(16, '0')}:${String(clock.counter).padStart(6, '0')}:${nodeId}`
      return { id: ulid(), hlc, actor: session.person.id, body }
    })
    ops.forEach(receive)
    ws.send(JSON.stringify({ t: 'push', ops }))
    return ops
  }

  /** Sends one command to the runner node and resolves with its answer, `{ok, error}`. */
  async function command(command) {
    const [op] = submit([{ type: 'command', node: NODE, command }])
    return until(`the runner's answer to ${command.type}`, () => {
      if (failure) throw new Error(`FAILED: ${failure}`)
      return results.get(op.id)
    })
  }

  return {
    submit,
    command,
    get: (kind, id) => entities.get(`${kind}/${id}`),
    all: (kind) => [...entities.values()].filter((e) => e.kind === kind),
    close: () => ws.close(),
  }
}

// ------------------------------------------------------------------------------------------------- the test

async function credit(session) {
  const res = await fetch(`${RELAY}/v1/credit`, { headers: { authorization: `Bearer ${session.token}` } })
  if (!res.ok) throw new Error(`FAILED: GET /v1/credit answered ${res.status}`)
  return res.json()
}

const post = (path, headers, body) =>
  fetch(`${RELAY}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

/** What the relay should have charged for these requests together. */
const listPrice = (requests) =>
  requests.reduce((sum, r) => sum + (USAGE[r.model] ? costMicros(r.model) : 0), 0)

/**
 * The person's credit once the relay has charged every request the provider answered. A streamed reply is
 * charged when it ends, just after the agent has it, so the ledger gets a moment to agree.
 */
async function charged(session, anthropic) {
  let now = await credit(session)
  for (let i = 0; i < 40 && GRANT_MICROS - now.balanceMicros !== listPrice(anthropic.requests); i++) {
    await new Promise((r) => setTimeout(r, 250))
    now = await credit(session)
  }
  return now
}

async function main(tmp, opencode) {
  // A repository the agent will work in.
  const repo = join(tmp, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  writeFileSync(join(repo, 'README.md'), '# greeting\n')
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

  const anthropic = await startAnthropic()
  children.push({
    name: 'anthropic stand-in',
    child: { kill: () => anthropic.server.close() },
    log: anthropic.log,
    exited: Promise.resolve(),
  })

  // Relay (in-memory backend, dev sign-in) that offers credit and pays the stand-in with its own key. The relay
  // refuses dev sign-in with a database, so drop any DATABASE_URL from the developer's shell (spawn leaves out
  // undefined values); the same goes for settings that would change the grant.
  start('astra-server', join(root, 'target/debug/astra-server'), [], {
    DATABASE_URL: undefined,
    ASTRA_DEV_AUTH: '1',
    PORT: new URL(RELAY).port,
    ASTRA_ANTHROPIC_API_KEY: RELAY_KEY,
    ASTRA_ANTHROPIC_API_BASE: anthropic.url,
    ASTRA_CREDIT_GRANT_USD: undefined,
    ASTRA_CREDIT_DAILY_BUDGET_USD: undefined,
    RUST_LOG: 'warn',
  })
  await waitFor(`${RELAY}/healthz`, 'astra-server')
  const { session } = await post('/v1/auth/dev-token', {}, { name: 'Mark' }).then((r) => r.json())

  const before = await credit(session)
  check(
    before.enabled === true && before.balanceMicros === GRANT_MICROS && before.usedMicros === 0,
    'a new account has the whole grant, US$5',
  )
  check(
    before.models[0]?.id === DEFAULT_MODEL && before.models[0]?.default === true,
    'the relay names the default model',
  )

  // Runner node, signed in as the same person, with the real OpenCode and no Anthropic key of its own: a key
  // in the developer's shell would send the agent straight to Anthropic, past the relay. OpenCode unpacks parts
  // of itself into the temp directory; with one inside this test's, they go when it does.
  mkdirSync(join(tmp, 'tmp'))
  start(
    'astrad',
    join(root, 'target/debug/astrad'),
    [
      'run',
      '--data-dir',
      join(tmp, 'node'),
      '--node-id',
      NODE,
      '--workspace',
      session.workspaceId,
      '--me',
      session.person.id,
      '--relay-url',
      RELAY,
      '--opencode',
      opencode,
      '--no-mdns',
    ],
    {
      ASTRA_TOKEN: session.token,
      ASTRA_SECRET_ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      ANTHROPIC_BASE_URL: undefined,
      TMPDIR: join(tmp, 'tmp'),
      RUST_LOG: 'info',
    },
  )

  const sync = await connectSync(session)
  try {
    await until('the runner node to join the workspace', () => sync.get('node', NODE), 30)

    // Connect the built-in agent the way the Connect screen does: the whole catalog entry as a put, then the
    // command to the runner.
    sync.submit([
      {
        type: 'put',
        entity: {
          kind: 'repository',
          id: 'r-e2e',
          name: 'e2e/greeting',
          source: 'local',
          defaultBranch: 'main',
          path: repo,
          remoteUrl: null,
        },
      },
      {
        type: 'put',
        entity: {
          kind: 'agent',
          id: AGENT,
          name: 'Astra Code',
          vendor: 'MINDIFY AI',
          category: 'codingAgent',
          transport: 'Built in · runs on OpenCode',
          adapter: { type: 'opencode', model: null },
          runsOn: 'server',
          nodeId: NODE,
          commandPolicy: 'askMe',
          status: 'settingUp',
          requiresNetwork: true,
        },
      },
    ])
    const connected = await sync.command({ type: 'connectAgent', agentId: AGENT })
    check(
      connected.ok,
      `the runner connected the built-in agent${connected.ok ? '' : `: ${connected.error}`}`,
    )
    await until('the agent to show as connected', () => sync.get('agent', AGENT)?.status === 'connected', 30)
    check(anthropic.requests.length === 0, 'connecting it spent nothing')

    // A mission with that agent alone, as `createMission` in @astra/client writes one.
    const mission = `m-001-${ulid().slice(-6).toLowerCase()}`
    const goal = 'Say hello in one short sentence. Do not use any tools and do not change any files.'
    const now = new Date().toISOString()
    const me = session.person.id
    sync.submit(
      [
        {
          kind: 'mission',
          id: mission,
          number: 1,
          title: 'Say hello',
          shortName: 'SAY HELLO',
          goal,
          mode: 'split',
          repoId: 'r-e2e',
          baseBranch: 'main',
          branch: 'astra/say-hello',
          status: 'draft',
          approvalPolicy: 'owner',
          ownerId: me,
          nodeId: NODE,
          stats: null,
          createdAt: now,
          archivedAt: null,
        },
        {
          kind: 'missionAgent',
          id: `${mission}-ma-0`,
          missionId: mission,
          agentId: AGENT,
          role: 'builder',
          enabled: true,
          status: 'queued',
          statusDetail: null,
          steeredBy: null,
          task: null,
          startedAt: null,
          branch: null,
          latest: [],
          agentTypeId: null,
        },
        { kind: 'membership', id: `${mission}:${me}`, missionId: mission, personId: me, access: 'owner' },
        {
          kind: 'message',
          id: `${mission}-goal`,
          missionId: mission,
          author: { type: 'person', personId: me },
          steering: null,
          to: null,
          body: goal,
          plan: [],
          log: [],
          approvalId: null,
          side: null,
          at: now,
        },
      ].map((entity) => ({ type: 'put', entity })),
    )
    const started = await sync.command({ type: 'startMission', missionId: mission })
    check(started.ok, `the runner started the mission${started.ok ? '' : `: ${started.error}`}`)

    // The model's reply, in the thread as the agent's message. A mission that failed says why there too.
    const thread = () =>
      sync.all('message').filter((m) => m.missionId === mission && m.author.type === 'agent' && !m.side)
    const reply = await until(
      "the agent's reply in the mission thread",
      () => {
        const stopped = thread().find((m) => /The mission stopped|Error: /.test(m.body))
        if (stopped) throw new Error(`FAILED: the agent did not answer: ${stopped.body}`)
        return thread().find((m) => m.body.includes(REPLY))
      },
      180,
    )
    check(
      reply.author.missionAgentId === `${mission}-ma-0`,
      "the model's reply is in the mission thread, from the built-in agent",
    )
    await until('the turn to end and the mission to wait for review', () => {
      const m = sync.get('mission', mission)
      return m?.status === 'needsYou' && sync.get('result', `res-${mission}`)
    })
    check(sync.all('approval').length === 0, 'the agent answered in one turn and asked for nothing')

    // What the provider saw.
    const seen = anthropic.requests
    check(
      seen.some((r) => r.model === DEFAULT_MODEL),
      `the provider got ${seen.length} request${seen.length === 1 ? '' : 's'}, the agent's on the default model`,
    )
    check(
      seen.every((r) => r.relayKey),
      "every request carried the relay's own key",
    )
    check(
      seen.every((r) => !r.callerCredentials && !r.raw.includes(session.token)),
      'no gateway token or session reached the provider',
    )
    check(
      seen.every((r) => Number.isInteger(r.maxTokens) && r.maxTokens >= 1 && r.maxTokens <= 32_000),
      'the relay cut max_tokens to what it allows',
    )
    check(
      anthropic.strays.length === 0,
      `nothing else reached the provider${anthropic.strays.length ? `: ${anthropic.strays.join(', ')}` : ''}`,
    )

    // What the relay charged: each request on its own, at its model's price, rounded up.
    const after = await charged(session, anthropic)
    const spent = GRANT_MICROS - after.balanceMicros
    const prices = seen.map((r) => `${costMicros(r.model)} (${r.model})`).join(' + ')
    check(after.balanceMicros < GRANT_MICROS, 'the mission spent credit')
    check(spent === listPrice(seen), `the relay charged ${spent} micro-USD, the list price: ${prices}`)
    check(
      after.usedMicros === spent && after.grantedMicros === GRANT_MICROS,
      'it came out of the one-time grant',
    )

    // The gateway once more, the way any Anthropic client uses it: a reply that is not streamed, on another
    // model, with a token this test asked for itself and so can look for in what the provider received.
    const { token } = await post('/v1/llm/token', { authorization: `Bearer ${session.token}` }, {}).then(
      (r) => r.json(),
    )
    const direct = await post(
      '/v1/llm/anthropic/v1/messages',
      { 'x-api-key': token, 'anthropic-version': '2023-06-01' },
      { model: OTHER_MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'Say hello.' }] },
    )
    const message = await direct.json()
    check(
      direct.status === 200 && message.content?.[0]?.text === REPLY,
      'the gateway also answers a request that is not streamed',
    )
    const whole = seen.find((r) => r.model === OTHER_MODEL && !r.stream)
    check(
      whole?.relayKey && !whole.callerCredentials && !whole.raw.includes(token),
      "it reached the provider with the relay's key and without the caller's token",
    )
    const end = await charged(session, anthropic)
    check(
      GRANT_MICROS - end.balanceMicros === listPrice(seen) && listPrice(seen) > spent,
      `and cost ${costMicros(OTHER_MODEL)} micro-USD, its list price`,
    )
  } finally {
    sync.close()
  }
}

const opencode = opencodeBinary()
const size = statSync(opencode, { throwIfNoEntry: false })?.size ?? 0
if (size === 0) {
  // A placeholder (`fetch-opencode.mjs --placeholder`) is an empty file: not the binary either.
  console.log(
    'SKIPPED: the bundled OpenCode binary is not fetched; run node apps/desktop/scripts/fetch-opencode.mjs',
  )
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: this script is not a turbo task
  process.exit(process.env.ASTRA_E2E_REQUIRE_OPENCODE === '1' ? 1 : 0)
}

const tmp = mkdtempSync(join(tmpdir(), 'astra-e2e-credit-'))
let failed = false
try {
  await main(tmp, opencode)
  console.log('e2e credit: passed')
} catch (e) {
  failed = true
  console.error(String(e))
  for (const c of children) console.error(`--- ${c.name} log (tail)\n${c.log.join('').slice(-2000)}`)
} finally {
  for (const c of children) c.child.kill()
  // The runner stops its agent on the way out. Wait for it, so nothing writes into a directory being removed.
  await Promise.race([Promise.all(children.map((c) => c.exited)), new Promise((r) => setTimeout(r, 5000))])
  if (!keep) rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  else console.log(`kept ${tmp}`)
}
process.exit(failed ? 1 : 0)
