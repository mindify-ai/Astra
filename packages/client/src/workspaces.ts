import type { Session } from './auth'

// Shared workspaces through the relay (docs/PROTOCOL.md "Shared workspaces"): everyone signs in to their own
// workspace; an invite link lets a teammate join yours, and then both sync the same op log, live.

/** A workspace you belong to: your own (`owner`), or one you joined with an invite (`member`). */
export interface WorkspaceSummary {
  id: string
  /** The owner's name for a personal workspace; may be empty. */
  name: string
  role: 'owner' | 'member' | (string & {})
}

export interface WorkspaceList {
  workspaces: WorkspaceSummary[]
  /** The workspace this session is for. */
  current: string
}

export interface Invite {
  code: string
  /** The web app's join link, when the relay knows the web app's address. */
  url: string | null
  workspaceId: string
  expiresAt: string
}

export type WorkspaceErrorCode =
  /** The session is missing or expired: sign in again. */
  | 'unauthorized'
  /** You don't belong to that workspace (any more). */
  | 'notMember'
  | 'ownerRequired'
  | 'invitesDisabled'
  /** The invite link is wrong, expired, or its sender left the workspace. */
  | 'invalidInvite'
  | 'badAccess'
  | 'network'
  | 'server'

export class WorkspaceError extends Error {
  constructor(
    readonly code: WorkspaceErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'WorkspaceError'
  }
}

/** Plain-language text for a failed workspace call. */
export function explainWorkspaceError(e: unknown): string {
  const code = e instanceof WorkspaceError ? e.code : null
  switch (code) {
    case 'unauthorized':
      return 'Your session has expired. Sign in again.'
    case 'notMember':
      return 'You are not a member of that workspace.'
    case 'ownerRequired':
      return 'Only the workspace owner can manage invite links.'
    case 'invitesDisabled':
      return 'This server has turned off invitations.'
    case 'invalidInvite':
      return 'That invite link is not valid any more. Ask for a new one.'
    case 'network':
      return 'Could not reach the sync server. Check your connection and try again.'
    default:
      return e instanceof Error && !(e instanceof WorkspaceError)
        ? e.message
        : 'The sync server could not do that.'
  }
}

/** The workspaces the signed-in person can use; implemented by the relay client and by a mock. */
export interface Workspaces {
  list(): Promise<WorkspaceList>
  /** A session for another workspace you belong to. */
  switchTo(workspaceId: string): Promise<Session>
  /** An invite to the session's workspace; with a mission, the new member also gets that access to it. */
  createInvite(missionId: string | null, access: 'steer' | 'watch' | null): Promise<Invite>
  revokeInvites(): Promise<void>
  /** Joins the invite's workspace; resolves with a session for it. */
  accept(code: string): Promise<Session>
}

type Fetch = typeof fetch

const KNOWN: WorkspaceErrorCode[] = [
  'unauthorized',
  'notMember',
  'ownerRequired',
  'invitesDisabled',
  'invalidInvite',
  'badAccess',
]

export class RelayWorkspaces implements Workspaces {
  constructor(
    private readonly relayUrl: string,
    private readonly token: string,
    private readonly fetchImpl: Fetch = (...args) => fetch(...args),
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await this.fetchImpl(new URL(path, this.relayUrl), {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (e) {
      throw new WorkspaceError('network', `Could not reach the sync server (${String(e)}).`)
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) {
      const code = KNOWN.find((c) => c === json.error)
      throw code
        ? new WorkspaceError(code)
        : new WorkspaceError('server', `The sync server answered ${res.status}.`)
    }
    return json as T
  }

  list() {
    return this.call<WorkspaceList>('GET', '/v1/workspaces')
  }

  async switchTo(workspaceId: string) {
    return (await this.call<{ session: Session }>('POST', '/v1/workspaces/switch', { workspaceId })).session
  }

  createInvite(missionId: string | null, access: 'steer' | 'watch' | null) {
    return this.call<Invite>('POST', '/v1/invites', { missionId, access })
  }

  revokeInvites() {
    return this.call<void>('POST', '/v1/invites/revoke')
  }

  /** A link opened in a browser must never join a workspace without informed consent. */
  async confirmInvite(code: string, confirm: (message: string) => boolean): Promise<Session | null> {
    const { workspaceId, inviterId } = await this.call<{ workspaceId: string; inviterId: string }>(
      'POST',
      '/v1/invites/preview',
      { code },
    )
    if (typeof workspaceId !== 'string' || !workspaceId || typeof inviterId !== 'string' || !inviterId)
      throw new WorkspaceError('invalidInvite')
    if (
      !confirm(
        `Join workspace ${workspaceId} at the invitation of ${inviterId}?\n\nMembers can run commands on connected computers. Only join if you trust everyone in this workspace.`,
      )
    )
      return null
    return this.accept(code)
  }

  async accept(code: string) {
    return (await this.call<{ session: Session }>('POST', '/v1/invites/accept', { code })).session
  }
}

/** The fragment parameter of a join link (`https://<web app>/#astraInvite=<code>`). */
export const INVITE_PARAM = 'astraInvite'

/** What to share for an invite: the web app's join link, or the bare code when the relay has no web address. */
export function inviteLink(invite: Invite): string {
  return invite.url ?? invite.code
}

/**
 * The invite code in what someone pasted: a join link (`…#astraInvite=<code>`, `astra://join?invite=<code>`) or the
 * code itself. Null when there is none.
 */
export function inviteCodeFrom(input: string): string | null {
  const raw = input.trim()
  if (!raw) return null
  const isCode = (s: string) => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s)
  if (isCode(raw)) return raw
  try {
    const url = new URL(raw)
    const code =
      new URLSearchParams(url.hash.slice(1)).get(INVITE_PARAM) ??
      url.searchParams.get(INVITE_PARAM) ??
      url.searchParams.get('invite')
    return code && isCode(code) ? code : null
  } catch {
    return null
  }
}

/**
 * What the apps give the UI (`WorkspacesHost` in `@astra/app`) over a `Workspaces` API: `open` saves a session and
 * reopens the app on its workspace.
 */
export function workspacesHost(api: Workspaces, open: (session: Session) => void | Promise<void>) {
  return {
    list: () => api.list(),
    revokeInvites: () => api.revokeInvites(),
    switchTo: async (workspaceId: string) => {
      await open(await api.switchTo(workspaceId))
    },
    invite: async (missionId: string | null, access: 'steer' | 'watch' | null) =>
      inviteLink(await api.createInvite(missionId, access)),
    join: async (linkOrCode: string) => {
      const code = inviteCodeFrom(linkOrCode)
      if (!code) throw new WorkspaceError('invalidInvite')
      await open(await api.accept(code))
    },
  }
}

// ── An invite opened before signing in ─────────────────────────────────────

const PENDING = 'astra.pendingInvite'

/** Keeps an invite code across sign-in (the redirect flow replaces the page). */
export function savePendingInvite(code: string): void {
  try {
    sessionStorage.setItem(PENDING, code)
  } catch {
    /* storage blocked: the link has to be opened again after signing in */
  }
}

/** The invite code kept by `savePendingInvite`, removed. */
export function takePendingInvite(): string | null {
  try {
    const code = sessionStorage.getItem(PENDING)
    sessionStorage.removeItem(PENDING)
    return code
  } catch {
    return null
  }
}

/** In-memory workspaces for the demo and tests: your own, plus any joined with a code from `createInvite`. */
export class MockWorkspaces implements Workspaces {
  private joined: WorkspaceSummary[] = []
  private sequence = 0
  private invites = new Map<string, string>()
  constructor(private readonly session: Session) {}

  async list(): Promise<WorkspaceList> {
    const own = { id: this.session.workspaceId, name: this.session.person.name, role: 'owner' }
    return { workspaces: [own, ...this.joined], current: this.session.workspaceId }
  }

  async switchTo(workspaceId: string): Promise<Session> {
    const { workspaces } = await this.list()
    if (!workspaces.some((w) => w.id === workspaceId)) throw new WorkspaceError('notMember')
    return { ...this.session, workspaceId }
  }

  async createInvite(): Promise<Invite> {
    const code = `mock.${btoa(this.session.workspaceId).replace(/=+$/, '')}.${++this.sequence}`
    this.invites.set(code, this.session.workspaceId)
    return {
      code,
      url: null,
      workspaceId: this.session.workspaceId,
      expiresAt: new Date(Date.now() + 7 * 864e5).toISOString(),
    }
  }

  async revokeInvites() {
    this.invites.clear()
  }

  async accept(code: string): Promise<Session> {
    const ws = this.invites.get(code)
    if (!ws) throw new WorkspaceError('invalidInvite')
    this.invites.delete(code)
    if (ws !== this.session.workspaceId && !this.joined.some((w) => w.id === ws))
      this.joined.push({ id: ws, name: 'Shared workspace', role: 'member' })
    return { ...this.session, workspaceId: ws }
  }
}
