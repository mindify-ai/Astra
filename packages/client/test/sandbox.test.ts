import { describe, expect, it, vi } from 'vitest'
import {
  canHandoffMission,
  demoSeed,
  explainSandboxError,
  formatMinutes,
  handoffMissionToSandbox,
  MockClient,
  MockSandbox,
  NO_SANDBOX,
  parseSandboxStatus,
  prepareSandboxMission,
  RelaySandbox,
  type Repository,
  SandboxError,
  sandboxAgent,
  sandboxCloneable,
  sandboxMinutesLeft,
  sandboxRepository,
  sandboxRunMinutesLeft,
  startSandbox,
  tauriSandbox,
} from '../src'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

const running = {
  enabled: true,
  allowed: true,
  minLevel: 'sync',
  state: 'running',
  nodeId: 'n-sandbox-p-mark',
  workspaceId: 'ws-1',
  startedAt: '2026-12-26T10:00:00Z',
  endsAt: '2026-12-26T14:00:00Z',
  remainingMinutes: 138,
  idleMinutes: 15,
  sessionMinutes: 240,
  dailyMinutes: 180,
  usedMinutes: 42,
  error: null,
}

const repo: Repository = {
  kind: 'repository',
  id: 'r-astra',
  name: 'mindify-ai/Astra',
  source: 'github',
  defaultBranch: 'main',
  path: '~/code/astra',
  remoteUrl: 'https://github.com/mindify-ai/astra.git',
}

describe('the sandbox status', () => {
  it('reads what the relay says, and nothing from a bad answer', () => {
    expect(parseSandboxStatus(running)).toEqual(running)
    expect(parseSandboxStatus({ enabled: false })).toBe(NO_SANDBOX)
    expect(parseSandboxStatus(null)).toBe(NO_SANDBOX)
    expect(parseSandboxStatus({ enabled: true })).toBe(NO_SANDBOX)
    const odd = parseSandboxStatus({ ...running, state: 'exploded', minLevel: 'gold', usedMinutes: -3 })
    expect([odd.state, odd.minLevel, odd.usedMinutes]).toEqual(['off', 'sync', 0])
  })

  it('counts the minutes left and says them plainly', () => {
    expect(sandboxMinutesLeft(parseSandboxStatus(running))).toBe(138)
    expect(sandboxMinutesLeft({ dailyMinutes: 10, usedMinutes: 30 })).toBe(0)
    expect(sandboxRunMinutesLeft({ remainingMinutes: 9, dailyMinutes: 180, usedMinutes: 10 })).toBe(9)
    expect(sandboxRunMinutesLeft({ remainingMinutes: null, dailyMinutes: 180, usedMinutes: 10 })).toBe(170)
    expect([formatMinutes(45), formatMinutes(60), formatMinutes(150)]).toEqual([
      '45 min',
      '1 h',
      '2 h 30 min',
    ])
  })

  it('defaults new fields safely when talking to an older relay', () => {
    const legacy = {
      enabled: true,
      allowed: true,
      minLevel: 'sync',
      state: 'running',
      nodeId: 'n-sandbox-p-mark',
      workspaceId: 'ws-1',
      startedAt: '2026-12-26T10:00:00Z',
      idleMinutes: 15,
      dailyMinutes: 180,
      usedMinutes: 42,
      error: null,
    }
    const parsed = parseSandboxStatus(legacy)
    expect(parsed.endsAt).toBeNull()
    expect(parsed.remainingMinutes).toBeNull()
    expect(parsed.sessionMinutes).toBe(0)
  })
})

describe('the relay sandbox', () => {
  it('reads, starts and stops with the session', async () => {
    const fetchImpl = reply(200, running)
    const sandbox = new RelaySandbox('https://sync.example.com', 'tok', fetchImpl)
    expect((await sandbox.status()).state).toBe('running')
    await sandbox.start('ws-1')
    await sandbox.stop()
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls as [URL, RequestInit][]
    expect(calls.map(([u, init]) => [u.pathname, init.method])).toEqual([
      ['/v1/sandbox', 'GET'],
      ['/v1/sandbox/start', 'POST'],
      ['/v1/sandbox/stop', 'POST'],
    ])
    expect(calls[1]?.[1].body).toBe(JSON.stringify({ workspaceId: 'ws-1' }))
    expect(calls[0]?.[1].headers).toMatchObject({ authorization: 'Bearer tok' })
  })

  it('turns the relay’s refusals into reasons a person can act on', async () => {
    const refused = new RelaySandbox('https://sync.example.com', 'tok', reply(403, { error: 'proRequired' }))
    await expect(refused.start('ws-1')).rejects.toMatchObject({ code: 'proRequired' })
    const spent = new RelaySandbox('https://sync.example.com', 'tok', reply(429, { error: 'dailyLimit' }))
    const e = await spent.start('ws-1').catch((x: unknown) => x)
    expect(explainSandboxError(e)).toMatch(/used up/)
    const down = new RelaySandbox('https://sync.example.com', 'tok', (async () => {
      throw new TypeError('offline')
    }) as unknown as typeof fetch)
    await expect(down.status()).rejects.toMatchObject({ code: 'network' })
    // A sync server from before the sandbox has none; that is not an error.
    const old = new RelaySandbox('https://sync.example.com', 'tok', reply(404, {}))
    expect(await old.status()).toBe(NO_SANDBOX)
    expect(explainSandboxError(new SandboxError('proRequired'))).toMatch(/Astra Member/)
  })

  it('goes through the shell on the desktop, which keeps the session', async () => {
    invoke.mockResolvedValueOnce(running)
    expect((await tauriSandbox().start('ws-1')).nodeId).toBe('n-sandbox-p-mark')
    expect(invoke).toHaveBeenCalledWith('sandbox_call', { action: 'start', workspaceId: 'ws-1' })
    invoke.mockRejectedValueOnce('dailyLimit')
    await expect(tauriSandbox().status()).rejects.toMatchObject({ code: 'dailyLimit' })
  })
})

describe('starting a sandbox', () => {
  it('waits until it is running', async () => {
    const seen: string[] = []
    const sandbox = new MockSandbox({ startupReads: 2 })
    const s = await startSandbox(sandbox, 'ws-1', { pollMs: 1, onStatus: (x) => seen.push(x.state) })
    expect(s.state).toBe('running')
    expect(seen).toEqual(['starting', 'starting', 'running'])
  })

  it('gives up when it never comes up, and passes on a refusal', async () => {
    const never = new MockSandbox({ startupReads: 1_000_000 })
    await expect(startSandbox(never, 'ws-1', { pollMs: 1, timeoutMs: 5 })).rejects.toMatchObject({
      code: 'timeout',
    })
    await expect(startSandbox(new MockSandbox({ allowed: false }), 'ws-1')).rejects.toMatchObject({
      code: 'proRequired',
    })
    await expect(
      startSandbox(new MockSandbox({ dailyMinutes: 60, usedMinutes: 58 }), 'ws-1'),
    ).rejects.toMatchObject({ code: 'dailyLimit' })
  })
})

describe('a repository in the sandbox', () => {
  it('is a clone of its https address, in the sandbox’s own folder', () => {
    const there = sandboxRepository(repo, 'n-sandbox-p-mark')
    expect(there?.path).toMatch(/^\/workspace\/mindify-ai-astra-[0-9a-f]{12}$/)
    expect(there?.remoteUrl).toBe(repo.remoteUrl)
    expect(there?.id).toBe(sandboxRepository(repo, 'n-sandbox-p-mark')?.id)
    expect(there?.id).not.toBe(sandboxRepository(repo, 'n-sandbox-p-lin')?.id)
  })

  it('needs an address a sandbox may clone', () => {
    expect(sandboxRepository({ ...repo, remoteUrl: null }, 'n')).toBeNull()
    for (const bad of [
      'git@github.com:a/b.git',
      'http://github.com/a/b',
      'https://user:pass@github.com/a/b',
      'https://github.com/a/b?x=1',
      'file:///etc',
    ]) {
      expect(sandboxCloneable(bad), bad).toBe(false)
    }
  })
})

describe('getting the sandbox ready for a mission', () => {
  it('starts it, adds its clone and connects its agent', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark' })
    const place = await prepareSandboxMission(client, sandbox, repo, { pollMs: 1 })
    const s = client.getState()
    expect(place.nodeId).toBe('n-sandbox-p-mark')
    expect(s.repositories[place.repoId]?.path?.startsWith('/workspace/')).toBe(true)
    const agent = s.agents[place.agentId]
    expect(agent?.id).toBe(sandboxAgent('n-sandbox-p-mark').id)
    expect([agent?.status, agent?.nodeId]).toEqual(['connected', 'n-sandbox-p-mark'])
    // A second mission reuses all three.
    expect(await prepareSandboxMission(client, sandbox, repo, { pollMs: 1 })).toEqual(place)
  })

  it('says so when the repository has nothing to clone', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const sandbox = new MockSandbox()
    await expect(prepareSandboxMission(client, sandbox, { ...repo, remoteUrl: null })).rejects.toThrow(
      /has none/,
    )
    expect((await sandbox.status()).state).toBe('off')
  })
})

describe('handing off a mission to the cloud sandbox', () => {
  const activeMissionId = () =>
    Object.values(new MockClient({ seed: demoSeed, latency: 0 }).getState().missions).find(
      (m) => m.archivedAt === null && m.status !== 'merged' && m.status !== 'done',
    )!.id

  it('moves the mission, seats, and repo to the sandbox and is idempotent', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const missionId = activeMissionId()
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark' })
    const steps: string[] = []

    const first = await handoffMissionToSandbox(client, sandbox, missionId, {
      pollMs: 1,
      onStep: (step) => steps.push(step),
      remoteBranchExists: async () => true,
    })
    expect(first.alreadyInSandbox).toBe(false)
    expect(first.nodeId).toBe('n-sandbox-p-mark')
    expect(steps).toEqual(['publishing', 'starting', 'moving'])
    const after = client.getState()
    expect(after.missions[missionId]?.nodeId).toBe('n-sandbox-p-mark')
    expect(after.repositories[after.missions[missionId]!.repoId]?.path?.startsWith('/workspace/')).toBe(true)
    const seats = Object.values(after.missionAgents).filter((ma) => ma.missionId === missionId)
    expect(seats.length).toBeGreaterThan(0)
    expect(new Set(seats.map((ma) => ma.agentId))).toEqual(new Set([sandboxAgent('n-sandbox-p-mark').id]))
    expect(canHandoffMission(after, missionId, 'n-sandbox-p-mark')).toBe(false)

    // Second call changes nothing and reports alreadyInSandbox.
    const second = await handoffMissionToSandbox(client, sandbox, missionId, { pollMs: 1 })
    expect(second.alreadyInSandbox).toBe(true)
    expect(second.nodeId).toBe('n-sandbox-p-mark')
  })

  it('refuses a repo with no cloneable remote or a branch not pushed', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const missionId = activeMissionId()
    const mission = client.getState().missions[missionId]!
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark' })

    // Branch not pushed yet -> stops before starting sandbox.
    await expect(
      handoffMissionToSandbox(client, sandbox, missionId, {
        pollMs: 1,
        remoteBranchExists: async () => false,
      }),
    ).rejects.toThrow(/Push the branch first/)
    expect((await sandbox.status()).state).toBe('off')

    // Repo with no remote URL -> stops before starting sandbox.
    await client.submit([
      { type: 'patch', entityKind: 'repository', id: mission.repoId, fields: { remoteUrl: null } },
    ])
    await expect(handoffMissionToSandbox(client, sandbox, missionId, { pollMs: 1 })).rejects.toThrow(
      /has none/,
    )
    expect((await sandbox.status()).state).toBe('off')
  })

  it('refuses non-members and rolls back if startMission fails', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const missionId = activeMissionId()
    const before = client.getState()
    const prevNodeId = before.missions[missionId]!.nodeId
    const prevRepoId = before.missions[missionId]!.repoId
    const prevAgents = Object.fromEntries(
      Object.values(before.missionAgents)
        .filter((ma) => ma.missionId === missionId)
        .map((ma) => [ma.id, ma.agentId]),
    )

    // Non-member cannot hand off.
    const denied = new MockSandbox({ allowed: false, nodeId: 'n-sandbox-p-mark' })
    await expect(handoffMissionToSandbox(client, denied, missionId, { pollMs: 1 })).rejects.toMatchObject({
      code: 'proRequired',
    })
    expect(client.getState().missions[missionId]?.nodeId).toBe(prevNodeId)

    // Sandbox fails to start -> mission is untouched.
    const broken = new MockSandbox({ nodeId: 'n-sandbox-p-mark' })
    broken.failNext = 'unavailable'
    await expect(handoffMissionToSandbox(client, broken, missionId, { pollMs: 1 })).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(client.getState().missions[missionId]?.nodeId).toBe(prevNodeId)

    // Command fails after moving -> rolls back mission and seats to original values.
    const sandbox = new MockSandbox({ nodeId: 'n-sandbox-p-mark' })
    const origCommandResult = client.commandResult.bind(client)
    const spy = vi.spyOn(client, 'commandResult').mockImplementation(async (opId, timeoutMs) => {
      const res = await origCommandResult(opId, timeoutMs)
      // Fail startMission (after connectAgent succeeds) to exercise the move rollback path.
      return client.getState().missions[missionId]?.nodeId === 'n-sandbox-p-mark'
        ? { ok: false, error: 'sandbox refused' }
        : res
    })
    try {
      await expect(handoffMissionToSandbox(client, sandbox, missionId, { pollMs: 1 })).rejects.toThrow(
        /sandbox refused/,
      )
    } finally {
      spy.mockRestore()
    }
    const after = client.getState()
    expect(after.missions[missionId]?.nodeId).toBe(prevNodeId)
    expect(after.missions[missionId]?.repoId).toBe(prevRepoId)
    for (const [id, agentId] of Object.entries(prevAgents)) {
      expect(after.missionAgents[id]?.agentId).toBe(agentId)
    }
  })
})
