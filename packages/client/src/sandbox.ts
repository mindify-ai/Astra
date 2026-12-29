// The cloud sandbox through the relay (docs/PROTOCOL.md "Cloud sandbox"): a runner node the sync server starts
// for one Astra Member, so a mission can run off their computer. The relay starts and stops it and counts its
// minutes; this only asks. The sandbox syncs like any runner node, so its missions, approvals and results are
// ordinary ops.

import { addRepository, agentCommand, connectAgent } from './actions'
import { shortHash } from './ssh'
import type { AstraClient } from './store'
import type { AgentConnection, Id, OpBody, PlanLevel, Repository, State } from './types'

/** The cloud sandbox, as shown in the apps. The sync server's settings decide the real minutes (`GET /v1/sandbox`). */
export const CLOUD_SANDBOX = {
  name: 'Cloud sandbox',
  /** The membership it starts with, unless the sync server says otherwise. */
  minLevel: 'sync' as PlanLevel,
  /** Minutes a day by plan, unless the sync server says otherwise. */
  dailyMinutes: { sync: 60, pro: 180, max: 720 } as Record<PlanLevel, number>,
  /** Where it clones repositories (`CLONE_ROOT` in the relay's `sandbox.rs`). */
  cloneRoot: '/workspace',
} as const

export type SandboxState = 'off' | 'starting' | 'running'

/** What the signed-in person may use, and what is running. */
export interface SandboxStatus {
  /** This sync server has a cloud sandbox at all. */
  enabled: boolean
  /** This person's plan includes it. */
  allowed: boolean
  /** The lowest membership that includes it. */
  minLevel: PlanLevel
  state: SandboxState
  /** The sandbox's runner node: the same one every time it starts. */
  nodeId: Id
  /** The workspace it runs in; null while off. */
  workspaceId: Id | null
  startedAt: string | null
  /** When the current run hits its cap (UTC ISO-8601); null while off. */
  endsAt: string | null
  /** Minutes left in the current run (session or daily cap, whichever is nearer); null while off. */
  remainingMinutes: number | null
  /** It stops itself after this long with nothing working. */
  idleMinutes: number
  /** Longest single sandbox run allowed by the relay. */
  sessionMinutes: number
  /** Minutes a day (UTC) the plan gives, and how many are used. */
  dailyMinutes: number
  usedMinutes: number
  /** Why the last start did not work; null when it did. */
  error: 'startFailed' | null
}

export const NO_SANDBOX: SandboxStatus = {
  enabled: false,
  allowed: false,
  minLevel: CLOUD_SANDBOX.minLevel,
  state: 'off',
  nodeId: '',
  workspaceId: null,
  startedAt: null,
  endsAt: null,
  remainingMinutes: null,
  idleMinutes: 0,
  sessionMinutes: 0,
  dailyMinutes: 0,
  usedMinutes: 0,
  error: null,
}

const whole = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0

/** A status from the relay's JSON. Anything missing reads as no sandbox, so a bad answer never offers one. */
export function parseSandboxStatus(json: unknown): SandboxStatus {
  const o = (json ?? {}) as Record<string, unknown>
  if (o.enabled !== true || typeof o.nodeId !== 'string' || !o.nodeId) return NO_SANDBOX
  return {
    enabled: true,
    allowed: o.allowed === true,
    minLevel: o.minLevel === 'pro' || o.minLevel === 'max' ? o.minLevel : 'sync',
    state: o.state === 'starting' || o.state === 'running' ? o.state : 'off',
    nodeId: o.nodeId,
    workspaceId: typeof o.workspaceId === 'string' ? o.workspaceId : null,
    startedAt: typeof o.startedAt === 'string' ? o.startedAt : null,
    endsAt: typeof o.endsAt === 'string' ? o.endsAt : null,
    remainingMinutes:
      typeof o.remainingMinutes === 'number' && Number.isFinite(o.remainingMinutes)
        ? Math.max(0, Math.trunc(o.remainingMinutes))
        : null,
    idleMinutes: whole(o.idleMinutes),
    sessionMinutes: whole(o.sessionMinutes),
    dailyMinutes: whole(o.dailyMinutes),
    usedMinutes: whole(o.usedMinutes),
    error: o.error === 'startFailed' ? 'startFailed' : null,
  }
}

/** Minutes left today; never below zero. */
export const sandboxMinutesLeft = (s: Pick<SandboxStatus, 'dailyMinutes' | 'usedMinutes'>): number =>
  Math.max(0, s.dailyMinutes - s.usedMinutes)

/** Minutes left in the current run when running, else minutes left today. */
export const sandboxRunMinutesLeft = (
  s: Pick<SandboxStatus, 'remainingMinutes' | 'dailyMinutes' | 'usedMinutes'>,
): number => (s.remainingMinutes !== null ? s.remainingMinutes : sandboxMinutesLeft(s))

/** "45 min", "1 h", "2 h 30 min". */
export function formatMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes))
  if (m < 60) return `${m} min`
  return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} min`
}

export type SandboxErrorCode =
  /** The sync server has no cloud sandbox. */
  | 'notConfigured'
  /** The Astra session is missing or expired: sign in again. */
  | 'unauthorized'
  /** The plan does not include the sandbox. */
  | 'proRequired'
  /** Today's minutes are used up. */
  | 'dailyLimit'
  /** The sandbox is running in another of the person's workspaces. */
  | 'elsewhere'
  | 'rateLimited'
  /** The cloud could not start or stop it. */
  | 'unavailable'
  /** It did not come up in time. */
  | 'timeout'
  | 'network'
  | 'server'

export class SandboxError extends Error {
  constructor(
    readonly code: SandboxErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'SandboxError'
  }
}

const KNOWN: SandboxErrorCode[] = [
  'notConfigured',
  'unauthorized',
  'proRequired',
  'dailyLimit',
  'elsewhere',
  'rateLimited',
  'unavailable',
  'network',
]

/** A `SandboxError` from an error code the relay or the desktop shell answered with. */
export function sandboxErrorFrom(code: unknown, status?: number): SandboxError {
  const known = KNOWN.find((c) => c === code)
  if (known) return new SandboxError(known)
  return new SandboxError('server', status === undefined ? undefined : `The sync server answered ${status}.`)
}

/** A plain-language reason a sandbox step failed. */
export function explainSandboxError(e: unknown): string {
  const code = e instanceof SandboxError ? e.code : 'server'
  switch (code) {
    case 'notConfigured':
      return 'This sync server has no cloud sandbox.'
    case 'unauthorized':
      return 'Your session has ended. Sign in again, then try again.'
    case 'proRequired':
      return 'The cloud sandbox comes with Astra Member. Choose a plan in Settings.'
    case 'dailyLimit':
      return 'Today’s cloud sandbox time is used up. It starts again tomorrow (UTC), or run on your computer.'
    case 'elsewhere':
      return 'Your cloud sandbox is running in another workspace. Stop it there first.'
    case 'rateLimited':
      return 'Too many tries in a row. Wait a minute, then try again.'
    case 'unavailable':
      return 'The cloud sandbox could not be reached. Try again in a moment.'
    case 'timeout':
      return 'The cloud sandbox did not come up in time. Try again in a moment.'
    case 'network':
      return 'Could not reach the sync server. Check your connection and try again.'
    default:
      return 'Something went wrong with the cloud sandbox. Try again in a moment.'
  }
}

/** Reads, starts and stops the signed-in person's sandbox. Each rejects with a `SandboxError`. */
export interface Sandbox {
  status(): Promise<SandboxStatus>
  /** Starts it in `workspaceId`; resolves at once, usually while it is still `starting`. */
  start(workspaceId: Id): Promise<SandboxStatus>
  stop(): Promise<SandboxStatus>
}

type Fetch = typeof fetch

export class RelaySandbox implements Sandbox {
  constructor(
    private readonly relayUrl: string,
    private readonly token: string,
    private readonly fetchImpl: Fetch = (...args) => fetch(...args),
  ) {}

  private async call(path: string, body?: Record<string, unknown>): Promise<SandboxStatus> {
    let res: Response
    try {
      res = await this.fetchImpl(new URL(path, this.relayUrl), {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    } catch (e) {
      throw new SandboxError('network', `Could not reach the sync server (${String(e)}).`)
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string }
    // A sync server from before the sandbox answers 404: it has none.
    if (res.status === 404 && !body) return NO_SANDBOX
    if (!res.ok) throw sandboxErrorFrom(json.error, res.status)
    return parseSandboxStatus(json)
  }

  status() {
    return this.call('/v1/sandbox')
  }

  start(workspaceId: Id) {
    return this.call('/v1/sandbox/start', { workspaceId })
  }

  stop() {
    return this.call('/v1/sandbox/stop', {})
  }
}

/** The desktop and phone apps' sandbox: the shell asks the sync server with the session token it keeps. */
export function tauriSandbox(): Sandbox {
  const call = async (action: string, workspaceId?: Id): Promise<SandboxStatus> => {
    const { invoke } = await import('@tauri-apps/api/core')
    try {
      return parseSandboxStatus(await invoke('sandbox_call', { action, workspaceId: workspaceId ?? null }))
    } catch (e) {
      throw sandboxErrorFrom(String(e))
    }
  }
  return {
    status: () => call('status'),
    start: (workspaceId) => call('start', workspaceId),
    stop: () => call('stop'),
  }
}

export interface MockSandboxOptions {
  /** The plan includes it (default true). */
  allowed?: boolean
  minLevel?: PlanLevel
  sessionMinutes?: number
  dailyMinutes?: number
  usedMinutes?: number
  /** Status reads it stays `starting` for before it is `running` (default 1). */
  startupReads?: number
  /** Called when it comes up, so a demo can put its runner node into the workspace. */
  onRunning?: (nodeId: Id, workspaceId: Id) => void
  nodeId?: Id
}

/** A sandbox for the demo workspace and tests: it starts after a read or two and counts no real time. */
export class MockSandbox implements Sandbox {
  private state: SandboxState = 'off'
  private workspaceId: Id | null = null
  private startedAt: string | null = null
  private endsAt: string | null = null
  private reads = 0
  /** Set to make the next start fail with this code. */
  failNext: SandboxErrorCode | null = null

  constructor(private readonly options: MockSandboxOptions = {}) {}

  private now(): SandboxStatus {
    const dailyMinutes = this.options.dailyMinutes ?? 180
    const usedMinutes = this.options.usedMinutes ?? 0
    const sessionMinutes = this.options.sessionMinutes ?? 240
    const remainingMinutes =
      this.state === 'off' ? null : Math.min(sessionMinutes, Math.max(0, dailyMinutes - usedMinutes))
    return {
      enabled: true,
      allowed: this.options.allowed ?? true,
      minLevel: this.options.minLevel ?? 'sync',
      state: this.state,
      nodeId: this.options.nodeId ?? 'n-sandbox-demo',
      workspaceId: this.workspaceId,
      startedAt: this.startedAt,
      endsAt: this.endsAt,
      remainingMinutes,
      idleMinutes: 15,
      sessionMinutes,
      dailyMinutes,
      usedMinutes,
      error: null,
    }
  }

  async status(): Promise<SandboxStatus> {
    if (this.state === 'starting' && ++this.reads >= (this.options.startupReads ?? 1)) {
      this.state = 'running'
      const s = this.now()
      if (s.workspaceId) this.options.onRunning?.(s.nodeId, s.workspaceId)
    }
    return this.now()
  }

  async start(workspaceId: Id): Promise<SandboxStatus> {
    const s = this.now()
    if (!s.allowed) throw new SandboxError('proRequired')
    if (this.failNext) {
      const code = this.failNext
      this.failNext = null
      throw new SandboxError(code)
    }
    if (sandboxMinutesLeft(s) < 5) throw new SandboxError('dailyLimit')
    if (this.state === 'off') {
      this.state = 'starting'
      this.reads = 0
      this.workspaceId = workspaceId
      const start = Date.now()
      this.startedAt = new Date(start).toISOString()
      const capMins = Math.min(s.sessionMinutes, sandboxMinutesLeft(s))
      this.endsAt = new Date(start + capMins * 60_000).toISOString()
    }
    return this.now()
  }

  async stop(): Promise<SandboxStatus> {
    this.state = 'off'
    this.workspaceId = null
    this.startedAt = null
    this.endsAt = null
    return this.now()
  }
}

/** How long `startSandbox` waits for it to come up, and how often it looks. */
export const SANDBOX_START_TIMEOUT_MS = 4 * 60_000
export const SANDBOX_POLL_MS = 2_000

/**
 * Starts the sandbox in `workspaceId` and resolves once it is running. Rejects with a `SandboxError`: the
 * relay's reason, or `timeout` when it does not come up.
 */
export async function startSandbox(
  sandbox: Sandbox,
  workspaceId: Id,
  options: { timeoutMs?: number; pollMs?: number; onStatus?: (s: SandboxStatus) => void } = {},
): Promise<SandboxStatus> {
  const { timeoutMs = SANDBOX_START_TIMEOUT_MS, pollMs = SANDBOX_POLL_MS, onStatus } = options
  let status = await sandbox.start(workspaceId)
  onStatus?.(status)
  const deadline = Date.now() + timeoutMs
  while (status.state === 'starting') {
    if (Date.now() >= deadline) throw new SandboxError('timeout')
    await new Promise((r) => setTimeout(r, pollMs))
    status = await sandbox.status()
    onStatus?.(status)
  }
  if (status.state !== 'running') throw new SandboxError(status.error ? 'unavailable' : 'timeout')
  return status
}

/** True when an address is one a sandbox clones: `https://host/path`, nothing signed in (`clone_url_ok` in the runtime). */
export function sandboxCloneable(remoteUrl: string | null | undefined): remoteUrl is string {
  return !!remoteUrl && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~+/-]+$/.test(remoteUrl)
}

/**
 * The repository entity for a repository as the sandbox has it: a clone of its `remoteUrl` in the sandbox's
 * own folder, which only the sandbox's runner node can open. The id is stable for the same person's sandbox
 * and address, so another mission there reuses it. Null when the repository has no address a sandbox clones.
 */
export function sandboxRepository(repo: Repository, sandboxNodeId: Id): Repository | null {
  if (!sandboxCloneable(repo.remoteUrl)) return null
  const hash = shortHash(`${sandboxNodeId}\u0000${repo.remoteUrl}`)
  const slug =
    repo.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'repo'
  return {
    kind: 'repository',
    id: `r-sandbox-${hash}`,
    name: `${repo.name} in the cloud sandbox`,
    source: repo.source,
    defaultBranch: repo.defaultBranch,
    path: `${CLOUD_SANDBOX.cloneRoot}/${slug}-${hash}`,
    remoteUrl: repo.remoteUrl,
  }
}

/**
 * The agent a sandbox runs missions with: Astra Agent, attached to the sandbox's runner node. The sandbox holds
 * no key of anyone's, so it runs on Astra credit, else on Astra Cloud. One a sandbox, so it is connected once.
 */
export function sandboxAgent(sandboxNodeId: Id): AgentConnection {
  return {
    kind: 'agent',
    id: `a-sandbox-${shortHash(sandboxNodeId)}`,
    name: 'Astra Agent · cloud sandbox',
    vendor: 'MINDIFY AI',
    category: 'harness',
    transport: 'Built in · Astra credit',
    adapter: { type: 'astraAgent', provider: 'auto', model: null },
    runsOn: 'server',
    nodeId: sandboxNodeId,
    commandPolicy: 'askMe',
    status: 'notConnected',
    requiresNetwork: true,
  }
}

/** Where a mission in the sandbox starts: its clone of the repository, the sandbox's node, and its agent. */
export interface SandboxPlace {
  repoId: Id
  nodeId: Id
  agentId: Id
}

/**
 * Gets the sandbox ready for a mission on `repo`: starts it (or finds it running), adds its clone of the
 * repository to the workspace, and connects its Astra Agent. Rejects with a `SandboxError`, or an `Error`
 * whose message says what to change (a repository with no address to clone, an agent that would not connect).
 */
export async function prepareSandboxMission(
  client: AstraClient,
  sandbox: Sandbox,
  repo: Repository,
  options: { timeoutMs?: number; pollMs?: number; onStatus?: (s: SandboxStatus) => void } = {},
): Promise<SandboxPlace> {
  if (!sandboxCloneable(repo.remoteUrl)) {
    throw new Error(
      `The cloud sandbox clones a repository from its https address, and ${repo.name} has none. Run this mission on your computer, or pick a repository added from GitHub.`,
    )
  }
  const status = await startSandbox(sandbox, client.getState().workspaceId, options)
  const there = sandboxRepository(repo, status.nodeId)
  if (!there) throw new SandboxError('server')
  if (!client.getState().repositories[there.id]) await addRepository(client, there)
  const base = sandboxAgent(status.nodeId)
  const current = client.getState().agents[base.id]
  if (!(current?.status === 'connected' && current.nodeId === status.nodeId)) {
    const outcome = await connectAgent(client, base.id, { nodeId: status.nodeId, runsOn: 'server' }, base)
    if (!outcome?.ok) {
      throw new Error(outcome?.error ?? 'The cloud sandbox did not answer in time. Try again in a moment.')
    }
  }
  return { repoId: there.id, nodeId: status.nodeId, agentId: base.id }
}

/** Progress step during a handoff from a local computer to the cloud sandbox. */
export type HandoffStep = 'publishing' | 'starting' | 'moving'

export interface HandoffResult extends SandboxPlace {
  /** True when the mission was already running on the sandbox node and nothing changed. */
  alreadyInSandbox: boolean
}

export interface HandoffOptions {
  timeoutMs?: number
  pollMs?: number
  onStatus?: (s: SandboxStatus) => void
  onStep?: (step: HandoffStep) => void
  /** Pushes the mission branch before starting the sandbox or moving the mission. */
  publishBranch?: (repo: Repository, branch: string) => Promise<void>
  /** Verifies that `branch` already exists on `remoteUrl` before moving the mission. */
  remoteBranchExists?: (remoteUrl: string, branch: string) => Promise<boolean>
  /** Skip the remote branch check when the caller has already verified it. */
  branchPublished?: boolean
}

/** True when a mission is eligible to move to the cloud sandbox. */
export function canHandoffMission(
  state: Pick<State, 'missions'>,
  missionId: Id,
  sandboxNodeId: Id | null | undefined,
): boolean {
  const m = state.missions[missionId]
  if (!m) return false
  if (m.archivedAt !== null) return false
  if (m.status === 'merged' || m.status === 'done') return false
  if (sandboxNodeId && m.nodeId === sandboxNodeId) return false
  return true
}

/**
 * Hands an existing mission running on a computer over to the cloud sandbox using existing ops only:
 * 1. Checks sandbox availability/membership (idempotent if the mission is already on the sandbox node).
 * 2. Validates the repository has a cloneable `https://` remote URL.
 * 3. Runs `publishBranch` / `remoteBranchExists` before touching the sandbox or mission.
 * 4. Starts the sandbox, adds its repository clone, and connects its Astra Agent (`prepareSandboxMission`).
 * 5. Pauses active local mission agents (best-effort), patches `mission.nodeId`, `mission.repoId`, and each
 *    `missionAgent.agentId` to the sandbox agent, and sends `startMission` to the sandbox node.
 * 6. Rolls back the mission and seat patches (and resumes paused local agents) if `startMission` fails.
 */
export async function handoffMissionToSandbox(
  client: AstraClient,
  sandbox: Sandbox,
  missionId: Id,
  options: HandoffOptions = {},
): Promise<HandoffResult> {
  const initialState = client.getState()
  const mission = initialState.missions[missionId]
  if (!mission) throw new Error('This mission could not be found.')
  if (mission.archivedAt !== null) throw new Error('Unarchive this mission before continuing in the cloud.')
  if (mission.status === 'merged' || mission.status === 'done') {
    throw new Error('This mission is already finished and cannot move to the cloud.')
  }

  const current = await sandbox.status()
  if (!current.enabled) throw new SandboxError('notConfigured')
  if (!current.allowed) throw new SandboxError('proRequired')
  options.onStatus?.(current)

  // Idempotent: a mission already assigned to this sandbox node needs no changes.
  if (mission.nodeId === current.nodeId) {
    return {
      repoId: mission.repoId,
      nodeId: current.nodeId,
      agentId: sandboxAgent(current.nodeId).id,
      alreadyInSandbox: true,
    }
  }

  const repo = initialState.repositories[mission.repoId]
  if (!repo) throw new Error('This mission’s repository could not be found.')
  if (!sandboxCloneable(repo.remoteUrl)) {
    throw new Error(
      `The cloud sandbox clones public repositories from an https:// address, and ${repo.name} has none. Push this repository to a public https:// remote first, or keep running on your computer.`,
    )
  }

  // Only step that needs the laptop online: publish or verify the mission branch before moving.
  options.onStep?.('publishing')
  if (options.publishBranch) {
    await options.publishBranch(repo, mission.branch)
  } else if (!options.branchPublished && options.remoteBranchExists) {
    const exists = await options.remoteBranchExists(repo.remoteUrl, mission.branch)
    if (!exists) {
      throw new Error(
        `Branch "${mission.branch}" is not on ${repo.remoteUrl}. Push the branch first, then continue in the cloud.`,
      )
    }
  }

  // Start the sandbox and prepare its clone & agent before mutating the mission.
  options.onStep?.('starting')
  const place = await prepareSandboxMission(client, sandbox, repo, {
    timeoutMs: options.timeoutMs,
    pollMs: options.pollMs,
    onStatus: options.onStatus,
  })

  options.onStep?.('moving')
  const stateBeforeMove = client.getState()
  const seats = Object.values(stateBeforeMove.missionAgents).filter((ma) => ma.missionId === missionId)
  const previousNodeId = stateBeforeMove.missions[missionId]?.nodeId ?? mission.nodeId
  const previousRepoId = stateBeforeMove.missions[missionId]?.repoId ?? mission.repoId
  const previousSeats = seats.map((ma) => ({ id: ma.id, agentId: ma.agentId, status: ma.status }))

  // Pause active seats on the old node so there are never two running owners (best-effort in case
  // the laptop is already asleep).
  const pausedIds: Id[] = []
  for (const seat of previousSeats) {
    if (seat.status === 'working' || seat.status === 'queued') {
      try {
        await agentCommand(client, seat.id, 'pause')
        pausedIds.push(seat.id)
      } catch {
        // The old node may already be unreachable; proceed with the handoff.
      }
    }
  }

  const moveOps: OpBody[] = [
    {
      type: 'patch',
      entityKind: 'mission',
      id: missionId,
      fields: { nodeId: place.nodeId, repoId: place.repoId },
    },
    ...previousSeats.map(
      (seat): OpBody => ({
        type: 'patch',
        entityKind: 'missionAgent',
        id: seat.id,
        fields: { agentId: place.agentId },
      }),
    ),
    {
      type: 'command',
      node: place.nodeId,
      command: { type: 'startMission', missionId },
    },
  ]

  const rollback = async () => {
    const revertOps: OpBody[] = [
      {
        type: 'patch',
        entityKind: 'mission',
        id: missionId,
        fields: { nodeId: previousNodeId ?? null, repoId: previousRepoId },
      },
      ...previousSeats.map(
        (seat): OpBody => ({
          type: 'patch',
          entityKind: 'missionAgent',
          id: seat.id,
          fields: { agentId: seat.agentId },
        }),
      ),
    ]
    await client.submit(revertOps).catch(() => {})
    for (const id of pausedIds) {
      await agentCommand(client, id, 'resume').catch(() => {})
    }
  }

  let submitted: Awaited<ReturnType<AstraClient['submit']>>
  try {
    submitted = await client.submit(moveOps)
  } catch (err) {
    await rollback()
    throw err
  }
  const cmdOp = submitted.find((op) => op.body.type === 'command')
  const outcome = cmdOp ? await client.commandResult(cmdOp.id, options.timeoutMs) : null
  if (!outcome?.ok) {
    await rollback()
    throw new Error(
      outcome?.error ?? 'The cloud sandbox did not start the mission in time. It stayed on your computer.',
    )
  }

  return { ...place, alreadyInSandbox: false }
}
