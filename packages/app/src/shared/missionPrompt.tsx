// Starting a mission from a prompt: the draft (what is typed and what is set) and the box it is typed in. Home,
// the phone's Home and New mission share both, so a command or a mention does the same thing on all three.

import {
  type AgentConnection,
  createMission,
  explainSandboxError,
  type MissionDraft,
  prepareSandboxMission,
  type Repository,
  rosterOf,
  SandboxError,
  specSummary,
  type WorkMode,
  withSection,
  workModeInfo,
} from '@astra/client'
import { Button, buttonClass, CloseIcon, cx, Spec, Status } from '@astra/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useAstraState, useClient, useHost, useUi } from '../context'
import { useClaudeCodeTeam } from './claudeCode'
import { Composer, type ComposerHandle } from './composer'
import { agentHandle, type DraftCommand, type Mention, mentionedAgents, onOneNode, rank } from './harness'
import { type MissionPlace, placeMission, useMissionHost } from './missionHost'
import { RunsOnBar, useRunsOn } from './runsOn'
import {
  aTopology,
  type PromptPreview,
  type Shape,
  shapeInfo,
  TopologyGlyph,
  useDecider,
  usePromptPreview,
} from './topology'

/** What New mission opens with, carried over from Home in the address. */
export interface DraftSeed {
  goal?: string
  shape?: Shape
  workMode?: WorkMode
  base?: string
}

/** A mission being written: its prompt, what is set about it, and how to start it. */
export function useMissionDraft(seed: DraftSeed = {}) {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const navigate = useNavigate()
  const repo = s.repositories[ui.repoId]
  const [goal, setGoal] = useState(seed.goal ?? '')
  const [shape, setShape] = useState<Shape>(seed.shape ?? 'auto')
  const [workMode, setWorkMode] = useState<WorkMode>(seed.workMode ?? 'build')
  // A branch belongs to the repository it was picked in: another repository starts from its own default.
  const [picked, setPicked] = useState(seed.base ? { repoId: ui.repoId, name: seed.base } : null)
  const base = picked && picked.repoId === repo?.id ? picked.name : (repo?.defaultBranch ?? 'main')
  const setBase = (name: string | null) => setPicked(name && repo ? { repoId: repo.id, name } : null)
  const decider = useDecider()
  const claude = useClaudeCodeTeam(s)
  // Who the runner node can seat: a mission with nobody to seat would start and do nothing.
  const roster = useMemo(() => rosterOf(s), [s])
  const named = useMemo(() => mentionedAgents(roster, goal), [roster, goal])
  // The agents every seat goes to: the ones the prompt names, else Claude Code when it is set to take them all.
  const only = useMemo(
    () => (named.length > 0 ? named : claude.on && claude.agent ? [claude.agent] : []),
    [named, claude.on, claude.agent],
  )
  const preview = usePromptPreview(s, goal, shape, only)
  // While the editor works on a connected host, the mission runs there too.
  const onHost = useMissionHost()
  // Or in the cloud sandbox, where the sync server has one and the person chose it.
  const runsOn = useRunsOn()
  const inSandbox = runsOn.choice === 'sandbox'
  const [placeError, setPlaceError] = useState<string | null>(null)
  const [preparing, setPreparing] = useState(false)

  /** Creates the mission and opens its thread. `more` is what only New mission sets. */
  const start = async (more: Partial<MissionDraft> = {}) => {
    if (!goal.trim() || !repo || preparing) return
    let place: MissionPlace
    // In the sandbox its own agent takes every seat: agents connected on a computer do not run there.
    let sandboxAgentId: string | null = null
    if (inSandbox && runsOn.sandbox.host) {
      setPreparing(true)
      setPlaceError(null)
      try {
        const there = await prepareSandboxMission(client, runsOn.sandbox.host, repo, {
          onStatus: runsOn.sandbox.seen,
        })
        place = { repoId: there.repoId, nodeId: there.nodeId }
        sandboxAgentId = there.agentId
      } catch (e) {
        setPlaceError(
          e instanceof SandboxError
            ? explainSandboxError(e)
            : e instanceof Error
              ? e.message
              : explainSandboxError(e),
        )
        runsOn.sandbox.refresh()
        return
      } finally {
        setPreparing(false)
      }
    } else {
      if (repo.id.startsWith('r-sandbox-')) {
        setPlaceError(
          `${repo.name} is the sandbox’s own clone. Pick your copy of the repository to run on your computer.`,
        )
        return
      }
      try {
        place = await placeMission(client, onHost, repo)
      } catch (e) {
        setPlaceError(e instanceof Error ? e.message : 'Astra could not reach the host.')
        return
      }
    }
    setPlaceError(null)
    const id = await createMission(client, {
      goal: goal.trim(),
      topology: shape,
      decide: decider.decide,
      onlyAgentIds: only.map((a) => a.id),
      workMode,
      repoId: place.repoId,
      baseBranch: base,
      nodeId: place.nodeId,
      ...more,
      ...(sandboxAgentId ? { onlyAgentIds: [sandboxAgentId], agents: undefined } : {}),
    })
    if (place.repoId !== repo.id) ui.setRepoId(place.repoId)
    ui.setLastMissionId(id)
    void navigate({ to: '/missions/$missionId', params: { missionId: id } })
  }

  return {
    goal,
    setGoal,
    shape,
    setShape,
    workMode,
    setWorkMode,
    base,
    setBase,
    repo,
    roster,
    named,
    only,
    claude,
    decider,
    preview,
    onHost,
    runsOn,
    /** The cloud sandbox is being made ready for the mission that was just started. */
    preparing,
    /** A mission can start: an agent is connected, or it runs in the sandbox, which brings its own. */
    canStart: roster.length > 0 || inSandbox,
    placeError,
    start,
  }
}

export type MissionDraftState = ReturnType<typeof useMissionDraft>

/** What New mission is told to open with: only what differs from a new draft. */
export const seedOf = (d: MissionDraftState) => ({
  goal: d.goal || undefined,
  shape: d.shape === 'auto' ? undefined : d.shape,
  mode: d.workMode === 'build' ? undefined : d.workMode,
  base: d.base === d.repo?.defaultBranch ? undefined : d.base,
})

/** The branches a mission can start from: the repository's own where git can be asked, else the ones in use. */
function useBranches(repo: Repository | undefined): { names: string[]; complete: boolean } {
  const { missions } = useAstraState()
  const { git } = useHost()
  const [read, setRead] = useState<{ path: string; names: string[] } | null>(null)
  const path = repo?.path ?? null
  useEffect(() => {
    if (!git || !path) return
    let live = true
    git.branches(path).then(
      (names) => live && setRead({ path, names }),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [git, path])
  return useMemo(() => {
    if (!repo) return { names: [], complete: true }
    const known = read && read.path === path && read.names.length > 0 ? read.names : null
    const used = Object.values(missions).flatMap((m) => (m.repoId === repo.id ? [m.baseBranch] : []))
    return { names: [...new Set([repo.defaultBranch, ...(known ?? used)])], complete: known !== null }
  }, [repo, path, read, missions])
}

const shapeCommands: { name: string; shape: Shape; keywords?: string[] }[] = [
  { name: 'race', shape: 'race', keywords: ['compare'] },
  { name: 'swarm', shape: 'swarm', keywords: ['parallel'] },
  { name: 'pipeline', shape: 'pipeline' },
  { name: 'loop', shape: 'loop', keywords: ['review'] },
  { name: 'solo', shape: 'solo', keywords: ['one'] },
  { name: 'auto', shape: 'auto' },
]

/** What `/` offers in a mission's prompt. `options` leaves out what the screen around it already is. */
function useDraftCommands(d: MissionDraftState, options: boolean): DraftCommand[] {
  const s = useAstraState()
  const ui = useUi()
  const navigate = useNavigate()
  const branches = useBranches(d.repo)
  const mode = (m: WorkMode): DraftCommand => ({
    name: m,
    description: workModeInfo[m].description,
    tag: 'AGENTS MAY',
    run: () => {
      d.setWorkMode(m)
      return undefined
    },
  })
  return [
    mode('plan'),
    mode('chat'),
    mode('build'),
    ...shapeCommands.map(
      ({ name, shape, keywords }): DraftCommand => ({
        name,
        keywords,
        description: shapeInfo[shape].description,
        tag: 'HOW',
        run: () => {
          d.setShape(shape)
          return undefined
        },
      }),
    ),
    {
      name: 'done',
      keywords: ['when', 'checks', 'acceptance'],
      description: 'Say when it is done',
      tag: 'SPEC',
      run: (text) => withSection(text, 'doneWhen'),
    },
    {
      name: 'constraint',
      keywords: ['must', 'keep', 'rules'],
      description: 'Say what must not change',
      tag: 'SPEC',
      run: (text) => withSection(text, 'constraints'),
    },
    {
      name: 'repo',
      description: 'Work on another repository',
      tag: 'WHERE',
      choices: (query) => [
        ...rank(Object.values(s.repositories), query, (r) => r.name, 20).map((r) => ({
          value: r.name,
          detail: r.id === d.repo?.id ? 'CURRENT' : undefined,
          pick: () => ui.setRepoId(r.id),
        })),
        ...(query ? [] : [{ value: 'Add a repository…', pick: () => void navigate({ to: '/setup/repo' }) }]),
      ],
    },
    {
      name: 'branch',
      keywords: ['base', 'from'],
      description: 'Start from another branch',
      tag: 'WHERE',
      choices: (query) => {
        const found = rank(branches.names, query, (b) => b, 20).map((b) => ({
          value: b,
          detail: b === d.base ? 'CURRENT' : undefined,
          pick: () => d.setBase(b),
        }))
        // Git can't be asked from here: take the name as it is typed.
        const own = query && !branches.complete && !branches.names.includes(query)
        return own ? [...found, { value: query, detail: 'AS TYPED', pick: () => d.setBase(query) }] : found
      },
    },
    ...(options
      ? [
          {
            name: 'options',
            keywords: ['team', 'customize', 'people'],
            description: 'Choose the team, the branch and who can steer',
            tag: 'OPEN',
            run: (text: string) => {
              void navigate({ to: '/missions/new', search: { ...seedOf(d), goal: text || undefined } })
              return undefined
            },
          },
        ]
      : []),
  ]
}

/** `Codex`, `Codex and Gemini CLI`: agents inside a sentence. */
export const agentNames = (agents: AgentConnection[]) =>
  agents.length < 2
    ? (agents[0]?.name ?? '')
    : `${agents
        .slice(0, -1)
        .map((a) => a.name)
        .join(', ')} and ${agents.at(-1)?.name}`

/** Something set away from its default, and the way back. */
function Chip({ children, onRemove, touch }: { children: string; onRemove: () => void; touch: boolean }) {
  return (
    <li className="flex">
      <button
        type="button"
        aria-label={`Remove ${children}`}
        title="Remove"
        onClick={onRemove}
        className={cx(
          'flex cursor-pointer items-center gap-2 rounded-sm border border-line-strong bg-transparent px-2 text-[13px] text-ink transition-colors hover:border-ink',
          touch ? 'h-11' : 'h-8',
        )}
      >
        {children}
        <CloseIcon size={12} />
      </button>
    </li>
  )
}

export interface MissionPromptHandle {
  focus: () => void
}

/**
 * The box a mission is written in: the prompt, one quiet row under it, and Start. What is set away from its
 * default shows as a chip; everything else is a `/` command or an `@` mention away.
 */
export function MissionPrompt({
  draft: d,
  onStart,
  placeholder = 'What should your agents do? Type / for commands, @ for files and agents',
  touch = false,
  full = false,
  mentionAgents = true,
  handle,
  children,
}: {
  draft: MissionDraftState
  /** Starts the mission; called with something typed or not. */
  onStart: () => void
  placeholder?: string
  /** On a phone: larger targets, and Enter is a new line. */
  touch?: boolean
  /** On New mission, where the shape, the mode and Start have their own place on the screen. */
  full?: boolean
  /** Naming an agent seats the team on it. Off when the team is chosen by hand. */
  mentionAgents?: boolean
  handle?: Ref<MissionPromptHandle>
  /** Notes inside the box, under its row. */
  children?: ReactNode
}) {
  const keysId = useId()
  const composer = useRef<ComposerHandle>(null)
  useImperativeHandle(handle, () => ({ focus: () => composer.current?.focus() }))
  const commands = useDraftCommands(d, !full)
  const mentions: Mention[] = mentionAgents
    ? onOneNode(d.roster, d.named).map((a) => ({
        kind: 'agent',
        value: agentHandle(a),
        label: a.name,
        detail: 'Give it the mission',
      }))
    : []
  const chips: { label: string; remove: () => void }[] = []
  if (!full && d.shape !== 'auto')
    chips.push({ label: shapeInfo[d.shape].label, remove: () => d.setShape('auto') })
  if (!full && d.workMode !== 'build')
    chips.push({ label: workModeInfo[d.workMode].label, remove: () => d.setWorkMode('build') })
  if (d.repo && d.base !== d.repo.defaultBranch)
    chips.push({ label: `From ${d.base}`, remove: () => d.setBase(null) })

  const quiet = cx(
    'flex shrink-0 cursor-pointer items-center rounded-sm border-0 bg-transparent font-mono text-data text-ink-muted transition-colors hover:bg-surface-overlay hover:text-ink',
    touch ? 'h-11' : 'h-8',
  )
  const square = cx(quiet, 'justify-center p-0', touch ? 'w-11' : 'w-8')
  /** A button that types for you. Pressing it leaves the caret where it is. */
  const types = (text: string) => ({
    type: 'button' as const,
    onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault(),
    onClick: () => composer.current?.type(text),
  })
  const chipList =
    chips.length > 0 ? (
      <ul
        aria-label="Set for this mission"
        className={cx('m-0 flex list-none flex-wrap gap-2 p-0', touch && 'px-3 pb-2')}
      >
        {chips.map((c) => (
          <Chip
            key={c.label}
            touch={touch}
            onRemove={() => {
              c.remove()
              composer.current?.focus()
            }}
          >
            {c.label}
          </Chip>
        ))}
      </ul>
    ) : null

  return (
    <form
      className="relative flex flex-col rounded-sm border border-line-strong bg-surface-raised transition-colors focus-within:border-signal"
      onSubmit={(e) => {
        e.preventDefault()
        onStart()
      }}
    >
      <Composer
        handle={composer}
        label="Goal"
        value={d.goal}
        onChange={d.setGoal}
        onSubmit={onStart}
        submitOn={touch || full ? 'modEnter' : 'enter'}
        placeholder={placeholder}
        draftCommands={commands}
        mentions={mentions}
        repoId={d.repo?.id ?? null}
        describedBy={keysId}
        bare
        menu="below"
        maxHeight={full ? 480 : 320}
        textClassName={
          touch
            ? 'min-h-24 p-3 text-[16px] leading-6'
            : full
              ? 'min-h-40 px-5 pt-5 pb-3 text-body'
              : 'min-h-24 px-5 pt-5 pb-3 text-lead'
        }
      />
      <span id={keysId} className="sr-only">
        {touch || full ? 'Command or Control with Enter starts the mission.' : 'Enter starts the mission.'}{' '}
        Slash lists commands, @ lists files and agents.
      </span>
      {touch ? chipList : null}
      <div className={cx('flex items-center gap-1', touch ? 'p-2' : 'flex-wrap px-3 pb-3')}>
        <button {...types('/')} aria-label="Commands" title="Commands" className={square}>
          /
        </button>
        <button {...types('@')} aria-label="Mention" title="Mention a file or an agent" className={square}>
          @
        </button>
        {d.repo ? (
          <button
            {...types('/repo ')}
            aria-label={`Repository: ${d.repo.name}`}
            title="Work on another repository"
            className={cx(quiet, 'min-w-0 max-w-72 shrink! px-2')}
          >
            <span className="truncate">{d.repo.name}</span>
          </button>
        ) : null}
        {touch ? null : chipList}
        <div className="grow" />
        {full ? null : (
          <Button
            type="submit"
            size={touch ? 'touchSm' : 'md'}
            className={touch ? 'shrink-0' : 'px-6'}
            disabled={!d.canStart || d.preparing}
            title={d.canStart ? undefined : 'Connect an agent first'}
          >
            {d.preparing ? 'Starting sandbox…' : touch ? 'Start →' : 'Start mission →'}
          </Button>
        )}
      </div>
      {full ? null : (
        <RunsOnBar
          runsOn={d.runsOn}
          host={d.onHost}
          error={d.placeError}
          preparing={d.preparing}
          touch={touch}
        />
      )}
      {children}
    </form>
  )
}

/** Under the prompt while no agent is connected: a mission needs one. */
export function NoAgent({ mobile = false }: { mobile?: boolean }) {
  return (
    <div
      role="status"
      className={cx(
        'border-t border-line bg-surface-alt',
        mobile ? 'flex flex-col gap-1 p-3' : 'flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3',
      )}
    >
      <Status tone="needsYou">No agent is connected</Status>
      <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
        {mobile
          ? 'A mission needs an agent. Connect one in the desktop app, where agents run.'
          : 'A mission needs an agent to work on it.'}
      </span>
      {mobile ? null : (
        <Link to="/setup/agents" className={buttonClass('text', 'sm')}>
          Connect an agent →
        </Link>
      )}
    </div>
  )
}

/** What the prompt comes to as it is typed: its shape, its seats, its spec, and whether it leaves this computer. */
export function PromptSummary({ draft: d, preview }: { draft: MissionDraftState; preview: PromptPreview }) {
  const { shape, only, roster } = d
  const seats = `${preview.seats.length} ${preview.seats.length === 1 ? 'seat' : 'seats'}`
  const on =
    only.length > 0 ? agentNames(only) : `${roster.length} ${roster.length === 1 ? 'agent' : 'agents'}`
  const parts = [
    shape === 'auto' ? `Looks like ${aTopology(preview.topology)}` : aTopology(shape),
    `${seats} on ${on}`,
    preview.spec ? specSummary(preview.spec) : null,
    shape === 'auto' && only.length === 0 && d.decider.decide === 'jev' ? 'Jev on Astra Cloud decides' : null,
  ]
  return (
    <span className="flex min-w-0 items-center gap-2 text-ink-muted">
      <TopologyGlyph shape={shape === 'auto' ? preview.topology : shape} width={32} />
      <Spec>{parts.filter(Boolean).join(' · ')}</Spec>
    </span>
  )
}
