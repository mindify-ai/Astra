// Issues in Mission Control: what your team's trackers have open, a mission from any of them, and telling the issue
// how its mission went. Nothing is written to a tracker until someone presses the button that says so.

import {
  goalFromIssue,
  type Id,
  ISSUE_TRACKERS,
  type Issue,
  type IssueList,
  type IssueRef,
  type IssueScope,
  type IssueStage,
  type IssuesHost,
  type IssueTracker,
  issueLabel,
  issueLinks,
  issueUpdateDraft,
  repositoryOfIssue,
  sameIssue,
  type TrackerCredential,
  type TrackerStatus,
  trackerInfo,
} from '@astra/client'
import {
  Button,
  buttonClass,
  cx,
  ExternalIcon,
  Eyebrow,
  Field,
  ReloadIcon,
  Select,
  Spec,
  Status,
  TextArea,
  TextInput,
  type Tone,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useAstraState, useHost, usePlatform, useUi } from '../context'
import { missionNo } from '../select'
import { ago } from './model'

type Load<T> = { kind: 'loading' } | { kind: 'ready'; value: T } | { kind: 'error'; message: string }

const stageTone: Record<IssueStage, Tone> = { open: 'idle', started: 'working', done: 'success' }
const messageOf = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)
const keyOf = (i: IssueRef) => `${i.tracker} ${i.url}`

export interface IssuesApi {
  trackers: Load<TrackerStatus[]>
  connected: TrackerStatus[]
  lists: Readonly<Partial<Record<IssueTracker, Load<IssueList>>>>
  scope: IssueScope
  setScope: (scope: IssueScope) => void
  refresh: () => void
  connect: (tracker: IssueTracker, credential: TrackerCredential) => Promise<void>
  disconnect: (tracker: IssueTracker) => Promise<void>
  /** The issue as last heard of; undefined until it is, or when the key cannot see it. */
  find: (ref: IssueRef) => Issue | undefined
  /** Asks its tracker about an issue that is in no list (someone else's, or a finished one). */
  look: (ref: IssueRef) => void
  comment: (issue: Issue, body: string) => Promise<void>
  advance: (issue: Issue, to: 'started' | 'done') => Promise<void>
}

/** The trackers of this computer, or null where there are none to ask (the web app, phones). */
export function useIssues(): IssuesApi | null {
  const host = useHost().issues
  const api = useIssuesOf(host)
  return host ? api : null
}

function useIssuesOf(host: IssuesHost | undefined): IssuesApi {
  const [trackers, setTrackers] = useState<Load<TrackerStatus[]>>({ kind: 'loading' })
  const [lists, setLists] = useState<IssuesApi['lists']>({})
  const [scope, setScopeState] = useState<IssueScope>('mine')
  /** Issues heard of one at a time, newer than the lists. */
  const [seen, setSeen] = useState<Readonly<Record<string, Issue>>>({})
  const asked = useRef(new Set<string>())
  /** The latest request of each tracker's list: an older answer that arrives late is dropped. */
  const turn = useRef<Partial<Record<IssueTracker, number>>>({})

  const load = useCallback(
    async (tracker: IssueTracker, of: IssueScope) => {
      if (!host) return
      const mine = (turn.current[tracker] ?? 0) + 1
      turn.current[tracker] = mine
      setLists((l) => ({ ...l, [tracker]: { kind: 'loading' } }))
      const answer = await host.list(tracker, of).then(
        (value): Load<IssueList> => ({ kind: 'ready', value }),
        (e): Load<IssueList> => ({ kind: 'error', message: messageOf(e, 'The issues could not be listed.') }),
      )
      if (turn.current[tracker] === mine) setLists((l) => ({ ...l, [tracker]: answer }))
    },
    [host],
  )

  const start = useCallback(
    async (of: IssueScope) => {
      if (!host) return
      asked.current.clear()
      setSeen({})
      try {
        const value = await host.trackers()
        setTrackers({ kind: 'ready', value })
        for (const t of value) if (t.connected) void load(t.tracker, of)
      } catch (e) {
        setTrackers({ kind: 'error', message: messageOf(e, 'The trackers could not be read.') })
      }
    },
    [host, load],
  )
  useEffect(() => void start('mine'), [start])

  const connected = useMemo(
    () => (trackers.kind === 'ready' ? trackers.value.filter((t) => t.connected) : []),
    [trackers],
  )
  const setStatus = (status: TrackerStatus) =>
    setTrackers((t) =>
      t.kind === 'ready'
        ? { kind: 'ready', value: t.value.map((x) => (x.tracker === status.tracker ? status : x)) }
        : t,
    )
  const saw = (issue: Issue) => setSeen((s) => ({ ...s, [keyOf(issue)]: issue }))

  const find = (ref: IssueRef) => {
    const known = Object.values(seen).find((i) => sameIssue(i, ref))
    if (known) return known
    const list = lists[ref.tracker]
    return list?.kind === 'ready' ? list.value.issues.find((i) => sameIssue(i, ref)) : undefined
  }

  return {
    trackers,
    connected,
    lists,
    scope,
    setScope: (next) => {
      setScopeState(next)
      for (const t of connected) void load(t.tracker, next)
    },
    refresh: () => void start(scope),
    connect: async (tracker, credential) => {
      if (!host) return
      setStatus(await host.connect(tracker, credential))
      asked.current.clear()
      void load(tracker, scope)
    },
    disconnect: async (tracker) => {
      if (!host) return
      await host.disconnect(tracker)
      // An answer still on its way is for a key that is gone.
      turn.current[tracker] = (turn.current[tracker] ?? 0) + 1
      setStatus({ tracker, connected: false, account: null })
      setLists((l) => ({ ...l, [tracker]: undefined }))
      setSeen((s) => Object.fromEntries(Object.entries(s).filter(([, i]) => i.tracker !== tracker)))
    },
    find,
    look: (ref) => {
      const list = lists[ref.tracker]
      // The list usually has it; ask only once that is known not to be so.
      if (!host || !list || list.kind === 'loading' || find(ref) || asked.current.has(keyOf(ref))) return
      asked.current.add(keyOf(ref))
      host.get(ref.tracker, ref.id).then(
        // Another site or workspace can have an issue of the same name: that one is not it.
        (issue) => sameIssue(issue, ref) && saw(issue),
        () => undefined,
      )
    },
    comment: async (issue, body) => host?.comment(issue.tracker, issue.id, body),
    advance: async (issue, to) => {
      if (host) saw(await host.advance(issue.tracker, issue.id, to))
    },
  }
}

/** The way to an issue on its tracker: the system browser in the desktop app, a new tab on the web. */
function OpenIssue({ issue, touch }: { issue: IssueRef; touch?: boolean }) {
  const { openUrl } = useHost()
  const name = trackerInfo[issue.tracker].name
  return (
    <a
      href={issue.url}
      target="_blank"
      rel="noopener noreferrer"
      className={buttonClass('text', touch ? 'touch' : 'sm', 'gap-2! px-0!')}
      onClick={(e) => {
        if (!openUrl) return
        e.preventDefault()
        openUrl(issue.url)
      }}
    >
      Open in {name}
      <ExternalIcon size={14} />
    </a>
  )
}

// ── The list ───────────────────────────────────────────────────────────────

function IssueRow({
  issue,
  missionId,
  onSelect,
  touch,
}: {
  issue: Issue
  /** The newest mission that works on it. */
  missionId: Id | null
  onSelect: (missionId: Id) => void
  touch?: boolean
}) {
  const s = useAstraState()
  const ui = useUi()
  const { layout } = usePlatform()
  const [open, setOpen] = useState(false)
  const detail = useId()
  const m = missionId ? s.missions[missionId] : undefined
  const label = issueLabel(issue)
  const size = touch ? 'touch' : 'sm'
  const repo = repositoryOfIssue(s, issue)
  return (
    <li className="border-b border-line-subtle">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detail}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full cursor-pointer flex-col gap-1 border-0 bg-transparent px-4 py-3 text-left text-ink hover:bg-surface-raised"
      >
        <span className="flex w-full items-center gap-3">
          <Spec className="truncate">
            {[trackerInfo[issue.tracker].name, label].filter(Boolean).join(' ')}
          </Spec>
          <span className="grow" />
          {m ? <Spec className="shrink-0 text-ink">Mission {missionNo(m)}</Spec> : null}
          <Status tone={stageTone[issue.stage]} className="shrink-0">
            {issue.status}
          </Status>
        </span>
        <span className={cx('font-medium', !open && 'line-clamp-2')}>{issue.title}</span>
        <span className="flex w-full items-baseline gap-3 text-[13px] text-ink-muted">
          <span className="min-w-0 truncate">
            {[issue.project, issue.priority, ...issue.labels].filter(Boolean).join(' · ')}
          </span>
          <span className="grow" />
          {issue.updatedAt ? (
            <Spec className="shrink-0" title="Since it was last updated">
              {ago(issue.updatedAt)}
            </Spec>
          ) : null}
        </span>
      </button>
      {open ? (
        <div id={detail} className="flex flex-col gap-3 px-4 pt-2 pb-4">
          <p className="m-0 max-h-60 overflow-y-auto text-[13px] leading-5 wrap-anywhere whitespace-pre-wrap text-ink-muted">
            {issue.body.trim() || 'It has no description.'}
          </p>
          {issue.assignee ? <Spec>Assigned to {issue.assignee}</Spec> : null}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {m ? (
              <Button variant="outline" size={size} onClick={() => onSelect(m.id)}>
                Show mission {missionNo(m)}
              </Button>
            ) : (
              <Link
                to={layout === 'mobile' ? '/' : '/missions/new'}
                search={{ goal: goalFromIssue(issue) }}
                onClick={() => {
                  if (repo) ui.setRepoId(repo.id)
                }}
                className={buttonClass('outline', size)}
              >
                Start a mission
              </Link>
            )}
            <OpenIssue issue={issue} touch={touch} />
          </div>
        </div>
      ) : null}
    </li>
  )
}

const matches = (i: Issue, words: string[]) => {
  const text = [i.id, i.title, i.project, i.status, i.assignee, ...i.labels].join(' ').toLowerCase()
  return words.every((w) => text.includes(w))
}

/** Open issues across the connected trackers, newest activity first. */
export function Issues({
  api,
  onSelect,
  touch,
  className,
}: {
  api: IssuesApi
  onSelect: (missionId: Id) => void
  touch?: boolean
  className?: string
}) {
  const s = useAstraState()
  const [query, setQuery] = useState('')
  const [managing, setManaging] = useState(false)
  const links = useMemo(() => issueLinks({ missions: s.missions }), [s.missions])
  const loads = api.connected.map((t) => ({ tracker: t.tracker, load: api.lists[t.tracker] }))
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const issues = loads
    .flatMap(({ load }) => (load?.kind === 'ready' ? load.value.issues : []))
    .map((i) => api.find(i) ?? i)
    .filter((i) => matches(i, words))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  const loading = api.trackers.kind === 'loading' || loads.some(({ load }) => load?.kind === 'loading')
  const more = loads.some(({ load }) => load?.kind === 'ready' && load.value.more)
  const none = api.trackers.kind === 'ready' && api.connected.length === 0
  const setup = none || managing
  const control = touch ? 'touch' : 'sm'
  return (
    <section aria-label="Issues" className={cx('flex min-w-0 flex-col', className)}>
      <div className="flex shrink-0 flex-col gap-2 px-4 py-3">
        {setup ? null : (
          <div className="flex items-center gap-2">
            <TextInput
              type="search"
              size={control}
              aria-label="Find an issue"
              placeholder="Find an issue"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-0 grow"
            />
            <button
              type="button"
              aria-label="Refresh the issues"
              title="Refresh"
              onClick={api.refresh}
              className={cx(
                'flex shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-ink-muted hover:text-ink',
                touch ? '-mr-3 size-11' : '-mr-2 size-8',
              )}
            >
              <ReloadIcon size={14} />
            </button>
          </div>
        )}
        <div className="flex min-h-8 items-center justify-between gap-3">
          {setup ? (
            <Eyebrow as="h2">Trackers</Eyebrow>
          ) : (
            <Select
              size={control}
              aria-label="Whose issues"
              value={api.scope}
              onChange={(e) => api.setScope(e.target.value === 'all' ? 'all' : 'mine')}
            >
              <option value="mine">Assigned to me</option>
              <option value="all">Everyone's</option>
            </Select>
          )}
          {none ? null : (
            <Button
              variant="text"
              size={touch ? 'touchSm' : 'sm'}
              className="px-0!"
              onClick={() => setManaging((v) => !v)}
            >
              {managing ? 'Done' : 'Trackers'}
            </Button>
          )}
        </div>
      </div>
      <div className={cx('min-h-0 grow border-t border-line-subtle', !touch && 'overflow-y-auto')}>
        {api.trackers.kind === 'error' ? <Failure>{api.trackers.message}</Failure> : null}
        {setup && api.trackers.kind === 'ready' ? (
          <Trackers api={api} statuses={api.trackers.value} touch={touch} />
        ) : (
          <>
            {loads.map(({ tracker, load }) =>
              load?.kind === 'error' ? <Failure key={tracker}>{load.message}</Failure> : null,
            )}
            <ul aria-label="Open issues" className="m-0 list-none p-0">
              {issues.map((i) => (
                <IssueRow
                  key={keyOf(i)}
                  issue={i}
                  missionId={links.find((l) => sameIssue(l.ref, i))?.mission.id ?? null}
                  onSelect={onSelect}
                  touch={touch}
                />
              ))}
            </ul>
            <div role="status" className="px-4 py-3 text-[13px] text-ink-muted">
              {loading ? (
                <Status tone="working">Asking your trackers</Status>
              ) : issues.length > 0 ? (
                more ? (
                  'The most recently updated ones. Your trackers have more.'
                ) : null
              ) : loads.every(({ load }) => load?.kind === 'error') ? null : words.length > 0 ? (
                'No open issue matches that.'
              ) : api.scope === 'mine' ? (
                'No open issue is assigned to you.'
              ) : (
                'No issue is open.'
              )}
            </div>
          </>
        )}
      </div>
    </section>
  )
}

function Failure({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="m-0 border-b border-line-subtle px-4 py-3">
      <Status tone="danger">{children}</Status>
    </p>
  )
}

// ── Connecting ─────────────────────────────────────────────────────────────

function Trackers({ api, statuses, touch }: { api: IssuesApi; statuses: TrackerStatus[]; touch?: boolean }) {
  return (
    <>
      <p className="m-0 px-4 py-3 text-ink-muted">
        Start missions from the issues your team already has. Keys stay in this computer's keychain, and Astra
        writes to a tracker only when you press the button for it.
      </p>
      <ul aria-label="Issue trackers" className="m-0 list-none border-t border-line-subtle p-0">
        {ISSUE_TRACKERS.flatMap((t) => statuses.filter((x) => x.tracker === t)).map((status) => (
          <TrackerRow key={status.tracker} api={api} status={status} touch={touch} />
        ))}
      </ul>
    </>
  )
}

function TrackerRow({ api, status, touch }: { api: IssuesApi; status: TrackerStatus; touch?: boolean }) {
  const { openUrl } = useHost()
  const { tracker, connected, account } = status
  const info = trackerInfo[tracker]
  const [editing, setEditing] = useState(false)
  const [token, setToken] = useState('')
  const [site, setSite] = useState('')
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const size = touch ? 'touch' : 'sm'
  const jira = tracker === 'jira'
  const ready = token.trim() && (!jira || (site.trim() && email.trim()))
  const run = async (work: () => Promise<void>, fallback: string) => {
    setBusy(true)
    setError(null)
    try {
      await work()
      setToken('')
      setEditing(false)
    } catch (e) {
      setError(messageOf(e, fallback))
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className="flex flex-col gap-3 border-b border-line-subtle px-4 py-3">
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="text-heading">{info.name}</span>
        <Status tone={connected ? 'success' : 'idle'}>{connected ? 'Connected' : 'Not connected'}</Status>
        <span className="grow" />
        {tracker === 'github' ? (
          // A sign-in GitHub no longer accepts still counts as connected: this is the way out of it.
          <Link
            to="/signin/github"
            className={buttonClass(connected ? 'text' : 'outline', size, connected ? 'px-0!' : undefined)}
          >
            {connected ? 'Sign in again' : 'Sign in with GitHub'}
          </Link>
        ) : connected ? (
          <Button
            variant="text"
            size={size}
            className="px-0!"
            disabled={busy}
            aria-label={`Disconnect ${info.name}`}
            onClick={() => void run(() => api.disconnect(tracker), 'The key could not be forgotten.')}
          >
            Disconnect
          </Button>
        ) : editing ? null : (
          <Button
            variant="outline"
            size={size}
            aria-label={`Connect ${info.name}`}
            onClick={() => setEditing(true)}
          >
            Connect
          </Button>
        )}
      </div>
      {connected && account ? (
        <Spec className="truncate">{[account.name, account.place].filter(Boolean).join(' · ')}</Spec>
      ) : null}
      {tracker === 'github' ? <p className="m-0 text-[13px] text-ink-muted">{info.setup}</p> : null}
      {editing && !connected ? (
        <form
          aria-label={`Connect ${info.name}`}
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (!ready || busy) return
            const credential = jira ? { token, site, email } : { token }
            void run(() => api.connect(tracker, credential), 'The key could not be saved.')
          }}
        >
          <p className="m-0 text-[13px] text-ink-muted">
            {info.setup}{' '}
            {info.keyUrl ? (
              <a
                href={info.keyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-ink"
                onClick={(e) => {
                  if (!openUrl || !info.keyUrl) return
                  e.preventDefault()
                  openUrl(info.keyUrl)
                }}
              >
                Create one
              </a>
            ) : null}
          </p>
          {jira ? (
            <>
              <Field label="Site">
                {(id) => (
                  <TextInput
                    id={id}
                    value={site}
                    placeholder="team.atlassian.net"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setSite(e.target.value)}
                  />
                )}
              </Field>
              <Field label="Account email">
                {(id) => (
                  <TextInput
                    id={id}
                    type="email"
                    value={email}
                    autoComplete="off"
                    onChange={(e) => setEmail(e.target.value)}
                  />
                )}
              </Field>
            </>
          ) : null}
          <Field label={info.keyLabel}>
            {(id) => (
              <TextInput
                id={id}
                type="password"
                mono
                autoComplete="off"
                spellCheck={false}
                value={token}
                onChange={(e) => {
                  setToken(e.target.value)
                  setError(null)
                }}
              />
            )}
          </Field>
          <div className="flex gap-4">
            <Button type="submit" variant="outline" size={size} disabled={busy || !ready}>
              {busy ? 'Checking' : 'Save key'}
            </Button>
            <Button
              variant="text"
              size={size}
              className="px-0!"
              disabled={busy}
              onClick={() => {
                setEditing(false)
                setToken('')
                setError(null)
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      {error ? (
        <p role="alert" className="m-0">
          <Status tone="danger">{error}</Status>
        </p>
      ) : null}
    </li>
  )
}

// ── The issue of the chosen mission ────────────────────────────────────────

/**
 * The issue a mission works on: where it stands, and what you can tell it. A phone or a teammate without that
 * tracker still gets the way to it, since the link is in the mission itself.
 */
export function MissionIssue({
  api,
  issue: ref,
  missionId,
  touch,
}: {
  api: IssuesApi | null
  issue: IssueRef
  missionId: Id
  touch?: boolean
}) {
  const s = useAstraState()
  const info = trackerInfo[ref.tracker]
  const issue = api?.find(ref)
  const look = api?.look
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<{ tone: Tone; text: string } | null>(null)
  // Runs until the tracker has been asked once: its lists arrive after the mission is chosen.
  useEffect(() => look?.(ref))
  const run = async (work: () => Promise<void>, done: string) => {
    setBusy(true)
    setSaid(null)
    try {
      await work()
      setDraft(null)
      setSaid({ tone: 'success', text: done })
    } catch (e) {
      setSaid({ tone: 'danger', text: messageOf(e, `${info.name} could not be reached.`) })
    } finally {
      setBusy(false)
    }
  }
  const name = issueLabel(ref) || 'the task'
  const size = touch ? 'touch' : 'sm'
  return (
    <section
      aria-label="Issue"
      className={cx(
        'flex flex-col gap-3',
        touch ? 'border-t border-line pt-4' : 'border-t border-line-subtle px-6 py-2',
      )}
    >
      <div className="flex min-h-8 flex-wrap items-center gap-x-5 gap-y-2">
        <Spec>{[info.name, issueLabel(ref)].filter(Boolean).join(' ')}</Spec>
        {issue ? <Status tone={stageTone[issue.stage]}>{issue.status}</Status> : null}
        <span className="grow" />
        {api && issue ? (
          <>
            {draft === null ? (
              <Button
                variant="text"
                size={size}
                className="px-0!"
                disabled={busy}
                onClick={() => {
                  setSaid(null)
                  setDraft(issueUpdateDraft(s, missionId))
                }}
              >
                Post an update
              </Button>
            ) : null}
            {info.starts && issue.stage === 'open' ? (
              <Button
                variant="text"
                size={size}
                className="px-0!"
                disabled={busy}
                onClick={() => void run(() => api.advance(issue, 'started'), `${name} is started.`)}
              >
                Mark started
              </Button>
            ) : null}
            {issue.stage !== 'done' ? (
              <Button
                variant="text"
                size={size}
                className="px-0!"
                disabled={busy}
                onClick={() =>
                  void run(
                    () => api.advance(issue, 'done'),
                    `${name} is ${ref.tracker === 'github' ? 'closed' : 'done'}.`,
                  )
                }
              >
                {info.finish}
              </Button>
            ) : null}
          </>
        ) : null}
        <OpenIssue issue={ref} touch={touch} />
      </div>
      {api && issue && draft !== null ? (
        <form
          aria-label={`Update for ${name}`}
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (draft.trim() && !busy) void run(() => api.comment(issue, draft), `Posted to ${info.name}.`)
          }}
        >
          <TextArea aria-label="Update" rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} />
          <div className="flex items-center gap-4">
            <Button type="submit" variant="outline" size={size} disabled={busy || !draft.trim()}>
              Post to {info.name}
            </Button>
            <Button
              variant="text"
              size={size}
              className="px-0!"
              disabled={busy}
              onClick={() => setDraft(null)}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      <div role="status" className={said ? undefined : 'sr-only'}>
        {said ? <Status tone={said.tone}>{said.text}</Status> : null}
      </div>
    </section>
  )
}
