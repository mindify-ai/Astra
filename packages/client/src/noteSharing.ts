import type { Session } from './auth'
import { applyOps, emptyState, newClocks } from './reducer'
import { type AstraClient, Store } from './store'
import type { Id, Note, NoteBlock, NoteComment, NoteRole, NoteShare, Op, Person, State } from './types'

// Sharing one note with people outside its workspace (docs/PROTOCOL.md, "Sharing a note"). A member shares a
// note by putting a `noteShare`; a guest opens the link and reads and writes that one note through the relay,
// which checks every op against the guest's role. `SharedNoteClient` is the guest's side: an `AstraClient`
// that holds just that note, so the note editor works for a guest as it does for a member.

/** The query parameter the web app reads a shared note's code from. */
export const NOTE_PARAM = 'astraNote'

const RANK: Record<NoteRole, number> = { view: 0, comment: 1, edit: 2 }

/** True when `role` allows what `needed` allows. */
export const roleAllows = (role: NoteRole, needed: NoteRole): boolean => RANK[role] >= RANK[needed]

export const NOTE_ROLES: readonly NoteRole[] = ['view', 'comment', 'edit']

/** How a role reads in a sentence: "can view". */
export function noteRoleLabel(role: NoteRole): string {
  return role === 'edit' ? 'Can edit' : role === 'comment' ? 'Can comment' : 'Can view'
}

/** The note's link, if it has one: there is at most one, and its `id` is the link's secret. */
export function noteLink(state: State, noteId: Id): NoteShare | null {
  let found: NoteShare | null = null
  for (const s of Object.values(state.noteShares)) {
    if (s.noteId !== noteId || s.scope === 'person') continue
    // Two devices made a link at once: the older one is the link.
    if (!found || s.createdAt < found.createdAt || (s.createdAt === found.createdAt && s.id < found.id))
      found = s
  }
  return found
}

/** The people an invite link let in, by name. */
export function notePeople(state: State, noteId: Id): NoteShare[] {
  return Object.values(state.noteShares)
    .filter((s) => s.noteId === noteId && s.scope === 'person')
    .sort((a, b) => (a.personName ?? '').localeCompare(b.personName ?? '') || a.id.localeCompare(b.id))
}

/** A note's comments, oldest first. */
export function noteComments(state: State, noteId: Id): NoteComment[] {
  return Object.values(state.noteComments)
    .filter((c) => c.noteId === noteId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
}

/** True when the note is shared with anyone outside the workspace. */
export const noteIsShared = (state: State, noteId: Id): boolean =>
  Object.values(state.noteShares).some((s) => s.noteId === noteId)

/** A new link secret: 128 random bits. */
export function newShareId(): Id {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return `ns-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** The id of the share that records one person's access to a note (the relay writes it). */
export const personShareId = (noteId: Id, personId: Id): Id => `ns-${noteId}-${personId}`

/** A link's code: `<shareId>~<noteId>~<workspaceId>`. */
export const noteShareCode = (workspaceId: Id, share: Pick<NoteShare, 'id' | 'noteId'>): string =>
  `${share.id}~${share.noteId}~${workspaceId}`

/** The address that opens a shared note in the web app at `origin`. */
export function noteShareUrl(origin: string, code: string): string {
  const url = new URL('/', origin)
  url.searchParams.set(NOTE_PARAM, code)
  return url.toString()
}

/** The note a code is for, or null when it isn't a code. */
export function parseNoteCode(code: string): { shareId: Id; noteId: Id; workspaceId: Id } | null {
  const [shareId, noteId, ...rest] = code.trim().split('~')
  const workspaceId = rest.join('~')
  return shareId && noteId && workspaceId ? { shareId, noteId, workspaceId } : null
}

const PENDING = 'astra.pendingNote'

/** Keeps a shared note's code while this browser signs in, which can replace the page. */
export function savePendingNote(code: string): void {
  try {
    sessionStorage.setItem(PENDING, code)
  } catch {
    /* storage blocked: the link has to be opened again after signing in */
  }
}

/** The code kept by `savePendingNote`, removed. */
export function takePendingNote(): string | null {
  try {
    const code = sessionStorage.getItem(PENDING)
    sessionStorage.removeItem(PENDING)
    return code
  } catch {
    return null
  }
}

export type SharedNoteErrorCode =
  /** The link needs an account, or the action does. */
  | 'signInRequired'
  /** The link is wrong, or was turned off. */
  | 'notFound'
  /** The role doesn't allow it. */
  | 'forbidden'
  | 'invitesDisabled'
  | 'network'
  | 'server'

export class SharedNoteError extends Error {
  constructor(
    readonly code: SharedNoteErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'SharedNoteError'
  }
}

/** What the relay says of a shared note. `note`, `blocks` and `comments` are absent when `unchanged`. */
export interface SharedNoteAnswer {
  role: NoteRole
  /** Not signed in, and signing in would give more than `role`: the role it would give. */
  signInFor: NoteRole | null
  me: Person | null
  cursor: number
  unchanged: boolean
  note?: Note | null
  blocks?: NoteBlock[]
  comments?: NoteComment[]
}

/** A shared note as a guest reaches it; implemented by the relay client and by a mock. */
export interface SharedNotes {
  /** The note; with `after` (an earlier answer's `cursor`), `unchanged` when nothing happened since. */
  read(code: string, after?: number | null): Promise<SharedNoteAnswer>
  /** Sends a guest's ops; the relay refuses all of them (`forbidden`) when one isn't allowed. */
  write(code: string, ops: Op[]): Promise<{ cursor: number }>
}

type Fetch = typeof fetch
const KNOWN: SharedNoteErrorCode[] = ['signInRequired', 'notFound', 'forbidden', 'invitesDisabled']
/** The relay answers entities without their `kind`. */
const tagged = <K extends string, T>(kind: K, list: T[] | undefined): (T & { kind: K })[] =>
  (list ?? []).map((e) => ({ ...e, kind }))

export class RelaySharedNotes implements SharedNotes {
  constructor(
    private readonly relayUrl: string,
    /** The signed-in session's token; null reads public links only. */
    private readonly token: string | null,
    private readonly fetchImpl: Fetch = (...args) => fetch(...args),
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await this.fetchImpl(new URL(path, this.relayUrl), {
        method,
        headers: {
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (e) {
      throw new SharedNoteError('network', `Could not reach the sync server (${String(e)}).`)
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) {
      const code = KNOWN.find((c) => c === json.error)
      throw code
        ? new SharedNoteError(code)
        : new SharedNoteError('server', `The sync server answered ${res.status}.`)
    }
    return json as T
  }

  async read(code: string, after?: number | null): Promise<SharedNoteAnswer> {
    const query = new URLSearchParams({ code })
    if (after != null) query.set('after', String(after))
    const a = await this.call<SharedNoteAnswer>('GET', `/v1/shared/note?${query}`)
    if (a.unchanged) return { ...a, me: a.me ? { ...a.me, kind: 'person' } : null }
    return {
      ...a,
      me: a.me ? { ...a.me, kind: 'person' } : null,
      note: a.note ? { ...a.note, kind: 'note' } : null,
      blocks: tagged('noteBlock', a.blocks),
      comments: tagged('noteComment', a.comments),
    }
  }

  write(code: string, ops: Op[]) {
    return this.call<{ cursor: number }>('POST', '/v1/shared/note/ops', { code, ops })
  }
}

/**
 * A shared note out of another client's workspace, for the demo and tests: the guest reads and writes the note
 * `code` names in `source`, held to `role` the way the relay holds a guest.
 */
export class MockSharedNotes implements SharedNotes {
  private version = 0
  constructor(
    private readonly source: AstraClient,
    private readonly guest: { role: NoteRole; me: Person | null; signInFor?: NoteRole | null },
  ) {
    source.subscribe(() => {
      this.version += 1
    })
  }

  async read(code: string, after?: number | null): Promise<SharedNoteAnswer> {
    const parsed = parseNoteCode(code)
    const state = this.source.getState()
    const note = parsed ? state.notes[parsed.noteId] : undefined
    if (!parsed || !note) throw new SharedNoteError('notFound')
    const head = {
      role: this.guest.role,
      signInFor: this.guest.signInFor ?? null,
      me: this.guest.me,
      cursor: this.version,
    }
    if (after === this.version) return { ...head, unchanged: true }
    return {
      ...head,
      unchanged: false,
      note,
      blocks: Object.values(state.noteBlocks).filter((b) => b.noteId === note.id),
      comments: roleAllows(this.guest.role, 'comment')
        ? Object.values(state.noteComments).filter((c) => c.noteId === note.id)
        : [],
    }
  }

  async write(code: string, ops: Op[]): Promise<{ cursor: number }> {
    if (!this.guest.me) throw new SharedNoteError('signInRequired')
    const noteId = parseNoteCode(code)?.noteId
    for (const { body } of ops) {
      const kind =
        body.type === 'put'
          ? body.entity.kind
          : body.type === 'command'
            ? null
            : 'entityKind' in body
              ? body.entityKind
              : null
      const needs: NoteRole | null =
        kind === 'noteComment' ? 'comment' : kind === 'noteBlock' || kind === 'note' ? 'edit' : null
      if (!noteId || !needs || !roleAllows(this.guest.role, needs)) throw new SharedNoteError('forbidden')
    }
    await this.source.submit(ops.map((o) => o.body))
    return { cursor: this.version }
  }
}

/** Where a guest stands with the note. A new object whenever anything in it changes. */
export interface NoteGuest {
  noteId: Id
  /** `loading` until the first answer; `gone` when the link is wrong or was turned off. */
  status: 'loading' | 'open' | 'signInRequired' | 'gone' | 'unreachable'
  role: NoteRole
  /** The role signing in would give, when it is more than `role`. */
  signInFor: NoteRole | null
  signedIn: boolean
}

const GUEST: Id = 'guest'

/**
 * A guest's replica of one shared note. Edits apply here at once and go to the relay in order; what the relay
 * holds is fetched again every few seconds while the page is open, and edits made while it can't be reached
 * are kept and sent when it can.
 */
export class SharedNoteClient extends Store {
  readonly kind = 'remote' as const
  readonly ready: Promise<void>
  guest: NoteGuest
  private pending: Op[] = []
  private cursor: number | null = null
  private queue: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setInterval> | null = null
  private closed = false

  constructor(
    private readonly notes: SharedNotes,
    private readonly code: string,
    options: { nodeId?: string; pollMs?: number; session?: Pick<Session, 'person'> | null } = {},
  ) {
    super(options.nodeId ?? 'n-guest')
    const parsed = parseNoteCode(code)
    this.guest = {
      noteId: parsed?.noteId ?? '',
      status: 'loading',
      role: 'view',
      signInFor: null,
      signedIn: Boolean(options.session),
    }
    this.state = emptyState(parsed?.workspaceId ?? '', options.session?.person.id ?? GUEST)
    this.connectivity = { online: true, relay: 'connected' }
    this.ready = this.refresh()
    const every = options.pollMs ?? 4000
    if (every > 0) this.timer = setInterval(() => void this.refresh(), every)
  }

  /** Stops asking the relay. */
  close(): void {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Sends what is waiting, then fetches the note again. Resolves when both are done (or failed). */
  refresh(): Promise<void> {
    this.queue = this.queue.then(() => this.sync())
    return this.queue
  }

  /** True while edits wait for the relay. */
  get unsent(): boolean {
    return this.pending.length > 0
  }

  private setGuest(next: Partial<NoteGuest>): void {
    const merged = { ...this.guest, ...next }
    const same = (Object.keys(merged) as (keyof NoteGuest)[]).every((k) => merged[k] === this.guest[k])
    if (same) return
    this.guest = merged
    // A new snapshot, so screens that read the state draw again.
    this.state = { ...this.state }
    this.emit()
  }

  private async sync(): Promise<void> {
    if (this.closed) return
    try {
      if (this.pending.length > 0) {
        const batch = this.pending.slice(0, 100)
        try {
          await this.notes.write(this.code, batch)
        } catch (e) {
          // Refused: the role changed under us. What was typed is dropped and the page shows the truth.
          if (!(e instanceof SharedNoteError) || e.code === 'network' || e.code === 'server') throw e
          this.pending = []
          this.cursor = null
          if (e.code !== 'forbidden') throw e
        }
        this.pending = this.pending.filter((op) => !batch.includes(op))
        this.cursor = null
      }
      const answer = await this.notes.read(this.code, this.cursor)
      this.setConnectivity({ online: true, relay: 'connected' })
      this.setGuest({
        status: 'open',
        role: answer.role,
        signInFor: answer.signInFor,
        signedIn: answer.me !== null,
      })
      if (answer.unchanged) return
      this.cursor = answer.cursor
      const me = answer.me?.id ?? GUEST
      const base = emptyState(this.state.workspaceId, me)
      if (answer.me) base.people = { [me]: answer.me }
      if (answer.note) base.notes = { [answer.note.id]: answer.note }
      base.noteBlocks = Object.fromEntries((answer.blocks ?? []).map((b) => [b.id, b]))
      base.noteComments = Object.fromEntries((answer.comments ?? []).map((c) => [c.id, c]))
      // What the relay hasn't taken yet still shows.
      this.load(applyOps(base, newClocks(), this.pending))
    } catch (e) {
      const code = e instanceof SharedNoteError ? e.code : 'server'
      if (code === 'network' || code === 'server') {
        this.setConnectivity({ online: false, relay: 'disconnected' })
        if (this.guest.status === 'loading') this.setGuest({ status: 'unreachable' })
        return
      }
      this.setGuest({ status: code === 'signInRequired' ? 'signInRequired' : 'gone' })
      if (code !== 'signInRequired') this.close()
    }
  }

  protected async send(ops: Op[]): Promise<void> {
    this.pending.push(...ops)
    void this.refresh()
  }
}

/** The guest side of a client, when it is one. */
export const guestOf = (client: AstraClient): NoteGuest | null =>
  client instanceof SharedNoteClient ? client.guest : null
