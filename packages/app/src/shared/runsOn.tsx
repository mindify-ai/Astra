// Where a new mission runs: on your own runner (this computer, or the host the editor works on) or in the cloud
// sandbox the sync server starts for an Astra Member. One read of the sandbox is shared by every composer, and
// the choice is kept per device.

import {
  CLOUD_SANDBOX,
  canHandoffMission,
  defaultRunner,
  explainSandboxError,
  formatMinutes,
  type HandoffStep,
  handoffMissionToSandbox,
  type Id,
  memberLevel,
  NO_SANDBOX,
  type Sandbox,
  SandboxError,
  type SandboxStatus,
  sandboxMinutesLeft,
  sandboxRunMinutesLeft,
} from '@astra/client'
import { Button, cx, Data, Spec, SpecStatus } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useAstraState, useClient } from '../context'
import { readStored, writeStored } from '../preferences'
import { type MissionHost, RunsOnHost } from './missionHost'

export interface SandboxUi {
  /** The sync server's sandbox for this person; `enabled: false` where there is none or nobody is signed in. */
  status: SandboxStatus
  /** Why the last read, start or stop failed, in a sentence; null when it worked. */
  error: string | null
  /** A stop is under way. */
  stopping: boolean
  /** The way to start it (the composer does, with the mission); absent where there is no sandbox. */
  host: Sandbox | undefined
  /** Takes a status the composer got while starting it. */
  seen: (status: SandboxStatus) => void
  refresh: () => void
  stop: () => void
}

const none: SandboxUi = {
  status: NO_SANDBOX,
  error: null,
  stopping: false,
  host: undefined,
  seen: () => {},
  refresh: () => {},
  stop: () => {},
}
const SandboxContext = createContext<SandboxUi>(none)

/** The cloud sandbox, as this app knows it now. */
export const useSandbox = () => useContext(SandboxContext)

/** How often the sandbox is read again: while it comes up, and while it runs (its minutes count down). */
const STARTING_MS = 4_000
const RUNNING_MS = 60_000

export function SandboxProvider({
  sandbox,
  children,
}: {
  sandbox: Sandbox | undefined
  children: ReactNode
}) {
  const [status, setStatus] = useState<SandboxStatus>(NO_SANDBOX)
  const [error, setError] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  // Only the newest read counts: an answer that arrives after a later one started is dropped.
  const reads = useRef(0)

  const refresh = useCallback(() => {
    if (!sandbox) return
    const read = ++reads.current
    sandbox.status().then(
      (s) => {
        if (read !== reads.current) return
        setStatus(s)
        setError(null)
      },
      () => {
        // The last status stays on screen while the sync server cannot be reached.
      },
    )
  }, [sandbox])

  useEffect(() => {
    if (!sandbox) {
      setStatus(NO_SANDBOX)
      return
    }
    refresh()
    const onFocus = () => refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [sandbox, refresh])

  useEffect(() => {
    if (!sandbox || status.state === 'off') return
    const every = status.state === 'starting' ? STARTING_MS : RUNNING_MS
    const timer = setInterval(refresh, every)
    return () => clearInterval(timer)
  }, [sandbox, status.state, refresh])

  const seen = useCallback((s: SandboxStatus) => {
    reads.current += 1
    setStatus(s)
    setError(null)
  }, [])

  const stop = useCallback(() => {
    if (!sandbox) return
    setStopping(true)
    reads.current += 1
    sandbox
      .stop()
      .then(
        (s) => {
          setStatus(s)
          setError(null)
        },
        (e: unknown) => setError(explainSandboxError(e)),
      )
      .finally(() => setStopping(false))
  }, [sandbox])

  const value = useMemo<SandboxUi>(
    () => ({ status, error, stopping, host: sandbox, seen, refresh, stop }),
    [status, error, stopping, sandbox, seen, refresh, stop],
  )
  return <SandboxContext.Provider value={value}>{children}</SandboxContext.Provider>
}

export type RunsOnChoice = 'here' | 'sandbox'

const RUNS_ON_KEY = 'astra.runsOn'

export interface RunsOn {
  /** Where the next mission runs. `sandbox` only while the sync server has one and the plan includes it. */
  choice: RunsOnChoice
  setChoice: (choice: RunsOnChoice) => void
  sandbox: SandboxUi
  /** The sync server has a cloud sandbox, so there is a choice to show. */
  offered: boolean
}

/** Where missions run on this device: the person's choice, kept here, as far as the sandbox allows it. */
export function useRunsOn(): RunsOn {
  const sandbox = useSandbox()
  const [stored, setStored] = useState<RunsOnChoice>(() =>
    readStored(RUNS_ON_KEY) === 'sandbox' ? 'sandbox' : 'here',
  )
  const setChoice = (next: RunsOnChoice) => {
    setStored(next)
    writeStored(RUNS_ON_KEY, next)
  }
  const usable = sandbox.status.enabled && sandbox.status.allowed && !!sandbox.host
  return {
    choice: stored === 'sandbox' && usable ? 'sandbox' : 'here',
    setChoice,
    sandbox,
    offered: sandbox.status.enabled,
  }
}

/** What the person's own runner is called in the picker: this computer, or the runner node missions go to. */
function useOwnRunnerLabel(): string {
  const s = useAstraState()
  const client = useClient()
  if (client.nodeId && s.nodes[client.nodeId]) return 'This computer'
  const node = s.nodes[defaultRunner(s, client.nodeId)]
  return node ? node.name : 'Your computer'
}

function Choice({
  pressed,
  onClick,
  children,
  touch,
}: {
  pressed: boolean
  onClick: () => void
  children: ReactNode
  touch: boolean
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cx(
        'border-0 px-3 font-mono text-spec uppercase',
        touch ? 'h-11' : 'h-7',
        pressed ? 'bg-invert text-on-invert' : 'bg-transparent text-ink-muted hover:text-ink',
      )}
    >
      {children}
    </button>
  )
}

/** What the sandbox is doing, as a dot and a word, with what is left of the day. */
function SandboxLine({ sandbox, preparing }: { sandbox: SandboxUi; preparing: boolean }) {
  const { status } = sandbox
  const left = sandboxMinutesLeft(status)
  return (
    <>
      {status.state === 'running' ? (
        <SpecStatus tone="success">Running</SpecStatus>
      ) : status.state === 'starting' || preparing ? (
        <SpecStatus tone="working">Starting</SpecStatus>
      ) : (
        <SpecStatus tone="idle">Starts with the mission</SpecStatus>
      )}
      <Data className="text-ink-muted">
        {left > 0 ? `${formatMinutes(left)} left today` : 'No time left today'}
      </Data>
      {status.state !== 'off' ? (
        <button
          type="button"
          onClick={sandbox.stop}
          disabled={sandbox.stopping}
          className="border-0 bg-transparent p-0 text-[13px] text-ink-muted hover:text-ink disabled:opacity-50"
        >
          {sandbox.stopping ? 'Stopping…' : 'Stop sandbox'}
        </button>
      ) : null}
    </>
  )
}

/**
 * The composer's RUNS ON bar. With a cloud sandbox on the sync server it is a choice between the person's own
 * runner and the sandbox; without one it only says where the mission goes while the editor works on a host.
 */
export function RunsOnBar({
  runsOn,
  host,
  error,
  preparing = false,
  touch = false,
}: {
  runsOn: RunsOn
  host: MissionHost | null
  error?: string | null
  /** The composer is getting the sandbox ready for a mission. */
  preparing?: boolean
  touch?: boolean
}) {
  const own = useOwnRunnerLabel()
  const [locked, setLocked] = useState(false)
  const { sandbox, choice } = runsOn
  if (!runsOn.offered) return host ? <RunsOnHost host={host} error={error} /> : null
  const allowed = sandbox.status.allowed
  const level = memberLevel(sandbox.status.minLevel)
  const shown = error ?? sandbox.error
  return (
    <fieldset
      aria-label="Where the mission runs"
      className="m-0 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-x-0 border-t border-b-0 border-line bg-surface-alt px-4 py-2"
    >
      <Spec>RUNS ON</Spec>
      <div className="flex rounded-sm border border-line-strong">
        <Choice
          touch={touch}
          pressed={choice === 'here'}
          onClick={() => {
            setLocked(false)
            runsOn.setChoice('here')
          }}
        >
          {host ? host.alias : own}
        </Choice>
        <Choice
          touch={touch}
          pressed={choice === 'sandbox'}
          onClick={() => {
            if (allowed) runsOn.setChoice('sandbox')
            else setLocked(true)
          }}
        >
          {CLOUD_SANDBOX.name}
        </Choice>
      </div>
      {choice === 'sandbox' ? (
        <SandboxLine sandbox={sandbox} preparing={preparing} />
      ) : locked ? (
        <span className="text-[13px] text-ink-muted">
          Comes with Astra Member{level.level === 'sync' ? '' : ` ${level.name} and up`}.{' '}
          <Link to="/settings" className="text-ink underline">
            See plans
          </Link>
        </span>
      ) : (
        <span className="text-[13px] text-ink-muted">
          {host ? 'In the folder the editor has open there.' : 'On your own machine, with your own keys.'}
        </span>
      )}
      {choice === 'sandbox' ? (
        <p className="m-0 basis-full text-[13px] text-ink-muted">
          An isolated machine on Astra Cloud runs Astra Agent on a fresh clone of the repository. Nothing on
          your computer is touched, and it stops by itself after {sandbox.status.idleMinutes} min with nothing
          to do.
        </p>
      ) : null}
      {shown ? (
        <p role="alert" className="m-0 basis-full text-[13px] text-danger">
          {shown}
        </p>
      ) : null}
    </fieldset>
  )
}

const HANDOFF_LABEL: Record<HandoffStep, string> = {
  publishing: 'Checking branch…',
  starting: 'Starting sandbox…',
  moving: 'Moving mission…',
}

/**
 * Moves an existing mission from this computer to the cloud sandbox. Shown only when the sync server offers
 * the sandbox, and the mission is still active and not already in the sandbox.
 */
export function ContinueInCloudButton({ missionId, touch = false }: { missionId: Id; touch?: boolean }) {
  const s = useAstraState()
  const client = useClient()
  const sandbox = useSandbox()
  const [step, setStep] = useState<HandoffStep | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [locked, setLocked] = useState(false)

  if (!sandbox.status.enabled || !sandbox.host) return null
  if (!canHandoffMission(s, missionId, sandbox.status.nodeId)) return null

  const allowed = sandbox.status.allowed
  const level = memberLevel(sandbox.status.minLevel)
  const host = sandbox.host

  const onClick = async () => {
    if (!allowed) {
      setLocked(true)
      return
    }
    if (step) return
    setError(null)
    setStep('publishing')
    try {
      await handoffMissionToSandbox(client, host, missionId, {
        onStatus: sandbox.seen,
        onStep: setStep,
      })
      sandbox.refresh()
    } catch (e) {
      setError(
        e instanceof SandboxError ? explainSandboxError(e) : e instanceof Error ? e.message : String(e),
      )
    } finally {
      setStep(null)
    }
  }

  return (
    <span className={cx('flex flex-wrap items-center gap-2', touch && 'w-full')}>
      <Button
        variant="outline"
        size={touch ? 'touch' : 'sm'}
        className={touch ? 'w-full' : undefined}
        disabled={step !== null}
        onClick={() => void onClick()}
      >
        {step ? HANDOFF_LABEL[step] : 'Continue in cloud'}
      </Button>
      {locked && !allowed ? (
        <span className="text-[13px] text-ink-muted">
          Comes with Astra Member{level.level === 'sync' ? '' : ` ${level.name} and up`}.{' '}
          <Link to="/settings" className="text-ink underline">
            See plans
          </Link>
        </span>
      ) : null}
      {error ? (
        <span role="alert" className="text-[13px] text-danger">
          {error}
        </span>
      ) : null}
    </span>
  )
}

/**
 * Shown on a mission running in the cloud sandbox: tells the person when it is safe to close their laptop,
 * how much time is left before a cap, and provides a Stop button.
 */
export function CloudSandboxBanner({ missionId, mobile = false }: { missionId: Id; mobile?: boolean }) {
  const s = useAstraState()
  const sandbox = useSandbox()
  const mission = s.missions[missionId]
  const { status } = sandbox

  if (!status.enabled || !mission) return null
  if (mission.nodeId !== status.nodeId) return null
  if (mission.archivedAt !== null || mission.status === 'merged') return null

  const left = sandboxRunMinutesLeft(status)
  const nearCap =
    status.state === 'running' && status.remainingMinutes !== null && status.remainingMinutes <= 10

  return (
    <div
      role="status"
      aria-live="polite"
      className={cx(
        'flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-surface-alt py-3',
        mobile ? 'px-4' : 'px-8',
      )}
    >
      {status.state === 'running' ? (
        <>
          <SpecStatus tone="success">Running in the cloud</SpecStatus>
          <span className="text-[13px] text-ink">Safe to close your laptop.</span>
        </>
      ) : status.state === 'starting' ? (
        <>
          <SpecStatus tone="working">Starting cloud sandbox</SpecStatus>
          <span className="text-[13px] text-ink-muted">Keep this device open until it is running.</span>
        </>
      ) : (
        <>
          <SpecStatus tone="idle">Cloud sandbox stopped</SpecStatus>
          <span className="text-[13px] text-ink-muted">Results and diffs remain in this thread.</span>
        </>
      )}
      {status.state !== 'off' ? (
        <Data className={nearCap ? 'text-danger' : 'text-ink-muted'}>
          {left > 0 ? `${formatMinutes(left)} left${nearCap ? ' · ending soon' : ''}` : 'No time left today'}
        </Data>
      ) : null}
      <span className="grow" />
      {status.state !== 'off' ? (
        <Button variant="outline" size="sm" onClick={sandbox.stop} disabled={sandbox.stopping}>
          {sandbox.stopping ? 'Stopping…' : 'Stop sandbox'}
        </Button>
      ) : null}
      {sandbox.error ? (
        <p role="alert" className="m-0 basis-full text-[13px] text-danger">
          {sandbox.error}
        </p>
      ) : null}
    </div>
  )
}
