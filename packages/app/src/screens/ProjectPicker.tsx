import {
  AuthError,
  addRepository,
  type DeviceCode,
  type GithubHost,
  type GithubRepo,
  repositoryFromGithub,
  waitForApproval,
} from '@astra/client'
import {
  ArrowRightIcon,
  Button,
  buttonClass,
  cx,
  Eyebrow,
  FolderIcon,
  GitBranchIcon,
  inlineLinkClass,
  Spec,
  Status,
  TextInput,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useAstraState, useClient, useHost, useTelemetry, useUi } from '../context'
import { type FolderOutcome, repoName, useGetStarted } from '../getStarted'
import { DeviceStep, explain } from './SignIn'

/** At most this many rows; search narrows the rest. */
const SHOWN = 50

const DESKTOP_APP = 'https://github.com/mindify-ai/Astra/releases/latest'

type Note = { tone: 'success' | 'danger' | 'working'; text: string }

/**
 * The two ways to give agents a project, side by side: a folder on this computer that git manages, or one of
 * your GitHub repositories, cloned here. Either is one choice. The first project goes straight on to the goal box
 * (`first`); a later one is added and selected, and you stay to add more.
 *
 * GitHub opens in place: signing in with a code, then your repositories, with no other screen in between. Where
 * this app opens no folders (the web app, phones) it says where agents run instead.
 */
export function ProjectPicker({
  first = false,
  initial,
  className,
}: {
  /** This is the workspace's first project: choosing it goes on to the goal box. */
  first?: boolean
  /** Opens on GitHub (arriving from "Clone from GitHub", or back from signing in). */
  initial?: 'github'
  className?: string
}) {
  const host = useHost()
  const { openFolder, begin, preparing } = useGetStarted()
  const telemetry = useTelemetry()
  const github = host.github
  const [view, setView] = useState<'choose' | 'github'>(initial === 'github' && github ? 'github' : 'choose')
  const [opening, setOpening] = useState(false)
  const [problem, setProblem] = useState<Extract<FolderOutcome, { path: string }> | null>(null)
  const [note, setNote] = useState<Note | null>(null)

  const added = async (name: string) => {
    setProblem(null)
    if (first) return begin()
    setNote({ tone: 'success', text: `Added ${name}` })
  }

  const folder = async (again?: { path: string; anyway: true }) => {
    if (!openFolder) return
    if (!again) telemetry.capture('project_source_chosen', { source: 'folder', connected: null })
    setOpening(true)
    setNote(null)
    try {
      const outcome = await openFolder(again)
      if (outcome.kind === 'added') await added(outcome.name)
      else if (outcome.kind !== 'cancelled') setProblem(outcome)
    } catch {
      setNote({ tone: 'danger', text: 'Astra could not open that folder.' })
    } finally {
      setOpening(false)
    }
  }

  if (preparing) {
    return (
      <div role="status" className={cx('flex min-h-[168px] items-center border border-line p-5', className)}>
        <Status tone="working">
          Getting Astra Agent ready. It runs on Astra Cloud, so there is no key to set up.
        </Status>
      </div>
    )
  }

  // Nothing to open here: agents run on a computer, in the desktop app.
  if (!openFolder && !github) {
    return (
      <section
        aria-label="Agents run on your computer"
        className={cx('flex flex-col items-start gap-4 border border-line bg-surface-raised p-5', className)}
      >
        <p className="m-0">
          Agents work in a project on your computer. Open one in the desktop app, signed in to this account,
          and it shows up here.
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <a href={DESKTOP_APP} className={buttonClass('primary', 'md')}>
            Get the desktop app →
          </a>
          {host.folders ? (
            <Link to="/code" className={inlineLinkClass}>
              Edit a folder in this browser →
            </Link>
          ) : null}
          {host.remoteAccess ? (
            <Link
              to="/settings"
              hash={host.remoteAccess.viewerOnly ? 'computers' : 'remote'}
              className={inlineLinkClass}
            >
              Open one of your computers →
            </Link>
          ) : null}
        </div>
      </section>
    )
  }

  if (view === 'github' && github) {
    return (
      <GithubPanel
        github={github}
        className={className}
        onBack={() => setView('choose')}
        onAdded={added}
        note={note}
      />
    )
  }

  return (
    <div className={cx('flex flex-col gap-3', className)}>
      <div className={cx('grid grid-cols-1 gap-3', openFolder && github ? 'sm:grid-cols-2' : null)}>
        {openFolder ? (
          <Choice
            icon={<FolderIcon size={24} />}
            title="Open a folder"
            words="A git repository already on this computer."
            hint={opening ? 'Waiting for the folder' : 'Browse'}
            disabled={opening}
            onClick={() => void folder()}
          />
        ) : null}
        {github ? (
          <Choice
            icon={<GitBranchIcon size={24} />}
            title="Clone from GitHub"
            words={
              github.login
                ? 'Pick one of your repositories. Astra clones it here.'
                : 'Sign in with GitHub, pick a repository, and Astra clones it here.'
            }
            hint={github.login ? `@${github.login}` : 'Sign in'}
            disabled={opening}
            onClick={() => {
              setProblem(null)
              setNote(null)
              setView('github')
              telemetry.capture('project_source_chosen', { source: 'github', connected: !!github.login })
            }}
          />
        ) : null}
      </div>
      {problem ? (
        <div role="alert" className="flex flex-col items-start gap-3 border border-warning p-4">
          <Status tone="needsYou">
            {problem.kind === 'notGit'
              ? `${problem.name} is not a git repository`
              : `${problem.name} has no commits yet`}
          </Status>
          <p className="m-0 text-ink-muted">
            {problem.kind === 'notGit' ? (
              <>
                Each agent works on its own branch, so the folder needs git. In a terminal there, run{' '}
                <code className="font-mono text-data text-ink">git init</code> and make a first commit, or
                choose another folder.
              </>
            ) : (
              'Each agent starts from a branch, and a branch needs a commit. Make a first commit there, or choose another folder.'
            )}
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Button variant="outline" size="sm" onClick={() => void folder()}>
              Choose another folder
            </Button>
            <Button
              variant="text"
              size="sm"
              onClick={() => void folder({ path: problem.path, anyway: true })}
            >
              Open it anyway
            </Button>
          </div>
        </div>
      ) : null}
      {note ? (
        <p role="status" className="m-0">
          <Status tone={note.tone}>{note.text}</Status>
        </p>
      ) : null}
    </div>
  )
}

/** One way to add a project: the whole card is the button. */
function Choice({
  icon,
  title,
  words,
  hint,
  disabled,
  onClick,
}: {
  icon: ReactNode
  title: string
  words: string
  /** What the click does next, in a word or two. */
  hint: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="group box-border flex min-h-[168px] flex-col items-start gap-3 border border-line-strong bg-surface-raised p-5 text-left text-ink transition-colors duration-100 hover:border-ink disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span className="text-ink-muted group-hover:text-ink">{icon}</span>
      <span className="text-label uppercase">{title}</span>
      <span className="text-ink-muted">{words}</span>
      <span className="mt-auto flex w-full items-center justify-between gap-3 pt-2">
        <Spec>{hint}</Spec>
        <ArrowRightIcon className="text-ink-muted group-hover:text-ink" />
      </span>
    </button>
  )
}

type Load = { kind: 'loading' } | { kind: 'ready'; repos: GithubRepo[] } | { kind: 'error'; message: string }

/**
 * GitHub, in place of the two choices: signing in with a code when this machine is not signed in, then your
 * repositories. One click on a repository clones it into `~/Astra` (or a folder you pick) and adds it.
 */
function GithubPanel({
  github,
  className,
  onBack,
  onAdded,
  note: outerNote,
}: {
  github: GithubHost
  className?: string
  onBack: () => void
  onAdded: (name: string) => void | Promise<void>
  note: Note | null
}) {
  const state = useAstraState()
  const client = useClient()
  const host = useHost()
  const ui = useUi()
  const telemetry = useTelemetry()
  const [signedIn, setSignedIn] = useState(github.login !== null)
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [query, setQuery] = useState('')
  const [parent, setParent] = useState<string | null>(null)
  const [cloning, setCloning] = useState<string | null>(null)
  const [own, setOwn] = useState<Note | null>(null)
  const note = own ?? outerNote

  useEffect(() => {
    if (!signedIn) return
    let live = true
    setLoad({ kind: 'loading' })
    github.repos().then(
      (repos) => live && setLoad({ kind: 'ready', repos }),
      (e: unknown) => {
        if (!live) return
        if (e instanceof AuthError && e.code === 'signedOut') return setSignedIn(false)
        setLoad({
          kind: 'error',
          message:
            e instanceof AuthError && e.code === 'network'
              ? 'Astra could not reach GitHub. Check your connection.'
              : 'Astra could not list your GitHub repositories.',
        })
      },
    )
    return () => {
      live = false
    }
  }, [github, signedIn])

  const byUrl = useMemo(() => {
    const ids = new Map<string, string>()
    for (const r of Object.values(state.repositories)) if (r.remoteUrl) ids.set(r.remoteUrl, r.id)
    return ids
  }, [state.repositories])

  const q = query.trim().toLowerCase()
  const matches =
    load.kind === 'ready'
      ? load.repos.filter(
          (r) => r.fullName.toLowerCase().includes(q) || r.description?.toLowerCase().includes(q),
        )
      : []

  const choose = async (repo: GithubRepo) => {
    const existing = byUrl.get(repo.cloneUrl)
    if (existing) {
      ui.setRepoId(existing)
      return onAdded(repo.fullName)
    }
    setCloning(repo.fullName)
    setOwn(null)
    try {
      const first = Object.keys(client.getState().repositories).length === 0
      const path = await github.clone(repo.fullName, parent)
      const entity = repositoryFromGithub(repo, path)
      await addRepository(client, entity)
      telemetry.capture('project_added', { source: 'github', first, anyway: false })
      ui.setRepoId(entity.id)
      setOwn({ tone: 'success', text: `Cloned ${repo.fullName} into ${repoName(path)}` })
      await onAdded(repo.fullName)
    } catch (e) {
      telemetry.capture('project_clone_failed', {
        reason: e instanceof AuthError && e.code === 'signedOut' ? 'signedOut' : 'failed',
      })
      setOwn({
        tone: 'danger',
        text:
          e instanceof AuthError && e.code === 'signedOut'
            ? 'GitHub signed you out. Sign in again to clone.'
            : e instanceof AuthError && e.message !== e.code
              ? e.message
              : `Could not clone ${repo.fullName}.`,
      })
    } finally {
      setCloning(null)
    }
  }

  const pickParent = async () => {
    const picked = await host.pickFolder?.()
    if (picked) setParent(picked)
  }

  return (
    <section aria-labelledby="gh-repos" className={cx('flex flex-col gap-3', className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Eyebrow as="h2" id="gh-repos">
          Clone from GitHub{signedIn && github.login ? ` · @${github.login}` : ''}
        </Eyebrow>
        <Button variant="text" size="sm" onClick={onBack}>
          ← Back
        </Button>
      </div>
      {signedIn ? (
        <>
          <TextInput
            type="search"
            // You came here to find a repository: the box is ready to type in.
            autoFocus
            aria-label="Search GitHub repositories"
            placeholder="Search your repositories"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {load.kind === 'loading' ? <Status tone="working">Loading your repositories</Status> : null}
          {load.kind === 'error' ? (
            <p role="alert" className="m-0">
              <Status tone="danger">{load.message}</Status>
            </p>
          ) : null}
          {load.kind === 'ready' ? (
            <ul
              aria-label="GitHub repositories"
              className="m-0 max-h-[320px] list-none overflow-y-auto border border-line p-0"
            >
              {matches.slice(0, SHOWN).map((r) => {
                const here = byUrl.has(r.cloneUrl)
                const busy = cloning === r.fullName
                return (
                  <li key={r.fullName} className="border-b border-line-subtle last:border-b-0">
                    <button
                      type="button"
                      disabled={cloning !== null}
                      onClick={() => void choose(r)}
                      aria-label={`${here ? 'Select' : 'Clone'} ${r.fullName}`}
                      className="group box-border flex min-h-14 w-full flex-wrap items-center gap-x-4 gap-y-1 border-0 bg-transparent px-4 py-2 text-left text-ink hover:bg-surface-raised disabled:cursor-not-allowed"
                    >
                      <span className="flex flex-[1_1_240px] flex-col">
                        <span className="font-mono text-data">{r.fullName}</span>
                        {r.description ? (
                          <span className="text-[13px] leading-5 text-ink-muted">{r.description}</span>
                        ) : null}
                      </span>
                      <Spec className="flex-[0_0_60px]">{r.private ? 'PRIVATE' : 'PUBLIC'}</Spec>
                      <span className="flex-[0_0_60px] font-mono text-data text-ink-muted">
                        {r.defaultBranch}
                      </span>
                      <span className="flex flex-[0_0_84px] justify-end">
                        {busy ? (
                          <Status tone="working">Cloning</Status>
                        ) : (
                          <span className="text-label uppercase text-ink-muted group-hover:text-ink">
                            {here ? 'Select →' : 'Clone →'}
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                )
              })}
              {matches.length === 0 ? (
                <li className="p-4 text-ink-muted">
                  {load.repos.length === 0
                    ? 'No repositories on this GitHub account yet.'
                    : 'No repository matches that search.'}
                </li>
              ) : null}
              {matches.length > SHOWN ? (
                <li className="px-4 py-2">
                  <Spec>
                    Showing {SHOWN} of {matches.length}. Search to narrow.
                  </Spec>
                </li>
              ) : null}
            </ul>
          ) : null}
          <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <span role="status" className="text-[13px]">
              {note ? <Status tone={note.tone}>{note.text}</Status> : null}
            </span>
            <span className="flex items-baseline gap-2">
              <Spec>Clones go to {parent ? repoName(parent) : '~/Astra'}</Spec>
              {host.pickFolder ? (
                <Button variant="text" size="sm" onClick={pickParent}>
                  Change
                </Button>
              ) : null}
            </span>
          </div>
        </>
      ) : (
        <GithubConnect github={github} onConnected={() => setSignedIn(true)} onCancel={onBack} />
      )}
    </section>
  )
}

type Connect =
  | { kind: 'starting' }
  | { kind: 'code'; code: DeviceCode; issuedAt: number }
  | { kind: 'error'; message: string }

/**
 * Signing in with GitHub on this machine, without leaving the page: a code, GitHub in the browser with the code
 * already copied, and your repositories as soon as you approve. It never signs in to a sync server.
 */
function GithubConnect({
  github,
  onConnected,
  onCancel,
}: {
  github: GithubHost
  onConnected: () => void
  onCancel: () => void
}) {
  const { openUrl, copy: hostCopy, focusWindow } = useHost()
  const telemetry = useTelemetry()
  const [step, setStep] = useState<Connect>({ kind: 'starting' })
  const [copied, setCopied] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const abort = useRef<AbortController | null>(null)

  const open = (url: string) => (openUrl ? openUrl(url) : window.open(url, '_blank', 'noopener,noreferrer'))
  const copy = async (text: string) => {
    try {
      await (hostCopy ? hostCopy(text) : navigator.clipboard.writeText(text))
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  const start = async () => {
    abort.current?.abort()
    const ctrl = new AbortController()
    abort.current = ctrl
    setCopied(false)
    setStep({ kind: 'starting' })
    try {
      const code = await github.auth.start('github')
      if (ctrl.signal.aborted) return
      setNow(Date.now())
      setStep({ kind: 'code', code, issuedAt: Date.now() })
      // The desktop app's browser opener needs no click to be allowed: GitHub opens with the code copied.
      if (openUrl) {
        void copy(code.userCode)
        open(code.verificationUriComplete ?? code.verificationUri)
      }
      await waitForApproval(github.auth, 'github', code, { signal: ctrl.signal })
      if (ctrl.signal.aborted) return
      focusWindow?.()
      // The desktop app reopens on your repositories with the account loaded; anywhere else they load here.
      telemetry.capture('github_connected', { from: 'projectPicker' })
      await github.afterSignIn?.()
      onConnected()
    } catch (e) {
      if (ctrl.signal.aborted || (e instanceof AuthError && e.code === 'cancelled')) return
      setStep({
        kind: 'error',
        // This sign-in talks to GitHub itself, not to a sync server.
        message:
          e instanceof AuthError && e.code === 'network'
            ? 'Astra could not reach GitHub. Check your connection and try again.'
            : explain(e, 'github'),
      })
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: start once, on arrival
  useEffect(() => {
    void start()
    return () => abort.current?.abort()
  }, [])

  // Countdown while a code is showing.
  useEffect(() => {
    if (step.kind !== 'code') return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [step.kind])

  if (step.kind === 'code') {
    return (
      <DeviceStep
        provider="github"
        purpose="see your profile and list and clone your repositories"
        code={step.code}
        secondsLeft={Math.max(0, Math.round(step.code.expiresIn - (now - step.issuedAt) / 1000))}
        copied={copied}
        onCopy={() => void copy(step.code.userCode)}
        onOpen={() => {
          void copy(step.code.userCode)
          open(step.code.verificationUriComplete ?? step.code.verificationUri)
        }}
        onCancel={onCancel}
        className="mt-0"
      />
    )
  }
  if (step.kind === 'error') {
    return (
      <div role="alert" className="flex flex-col items-start gap-3 border border-line p-4">
        <Status tone="danger">{step.message}</Status>
        <Button variant="outline" size="sm" onClick={() => void start()}>
          Try again
        </Button>
      </div>
    )
  }
  return (
    <p role="status" className="m-0 border border-line p-4">
      <Status tone="working">Connecting to GitHub</Status>
    </p>
  )
}
