import { createMission, rosterOf, type WorkMode, workModeInfo } from '@astra/client'
import {
  Button,
  buttonClass,
  Eyebrow,
  inlineLinkClass,
  SectionHeading,
  Spec,
  SpecStatus,
  Status,
} from '@astra/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useAstraState, useClient, useTelemetry, useUi } from '../context'
import { agentOf, connectedAgents, missionNo, missionStatus, orderedMissions, roleName } from '../select'
import { useClaudeCodeTeam } from '../shared/claudeCode'
import { type MissionPlace, placeMission, RunsOnHost, useMissionHost } from '../shared/missionHost'
import {
  aTopology,
  type Shape,
  SpecChips,
  TopologyGlyph,
  TopologySelect,
  useDecider,
  usePromptPreview,
} from '../shared/topology'
import { workModes } from '../shared/workMode'
import { AppHeader, Page, ShareButton } from '../shell/AppHeader'
import { GettingStartedCard } from './Guide'
import { firstName } from './Onboarding'

const rowLink = 'flex flex-col gap-0.5 border-b border-line-subtle py-3 text-ink no-underline'
/** A choice in the prompt's toolbar: quiet until you reach for it. */
const chipCls =
  'h-8 max-w-56 cursor-pointer rounded-sm border border-line bg-transparent px-2 text-[13px] text-ink-muted transition-colors hover:border-line-strong hover:text-ink focus:text-ink'

export function useNeedsYou() {
  const s = useAstraState()
  const approvals = Object.values(s.approvals)
    .filter((a) => a.state === 'pending')
    .map((a) => {
      const m = s.missions[a.missionId]
      const ma = s.missionAgents[a.missionAgentId]
      const agent = agentOf(s, ma)
      const task = Object.values(s.tasks).find((t) => t.approvalId === a.id)
      return {
        key: a.id,
        title: task?.title ?? a.prompt,
        meta: `${m ? missionNo(m) : ''} · ${ma ? roleName[ma.role].toUpperCase() : ''} · ${agent?.name.toUpperCase() ?? ''}`,
        missionId: a.missionId,
        kind: 'thread' as const,
      }
    })
  const picks = Object.values(s.missions)
    .filter(
      (m) =>
        !m.archivedAt &&
        m.status === 'needsYou' &&
        Object.values(s.results).some((r) => r.missionId === m.id),
    )
    .map((m) => {
      const results = Object.values(s.results).filter((r) => r.missionId === m.id)
      const names = results
        .map((r) => agentOf(s, s.missionAgents[r.missionAgentId])?.name.toUpperCase())
        .filter(Boolean)
      return {
        key: `pick-${m.id}`,
        title: `Pick one of ${results.length === 2 ? 'two' : results.length} results`,
        meta: `${missionNo(m)} · ${names.join(' AND ')} RACED`,
        missionId: m.id,
        kind: 'review' as const,
      }
    })
  return [...approvals, ...picks]
}

/** Goals that show the whole loop on any repository, offered until you have started a mission of your own. */
const EXAMPLE_GOALS = [
  {
    label: 'Understand',
    goal: 'Explain how this repository is organised and write it up in ARCHITECTURE.md',
  },
  { label: 'Test', goal: 'Find a function with no tests and add tests for it' },
  { label: 'Tidy', goal: 'Read the README, follow its setup steps, and fix whatever is out of date' },
]

/** Under the goal box while no agent is connected: a mission needs one. */
function NoAgent() {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line bg-surface-alt px-4 py-3"
    >
      <Status tone="needsYou">No agent is connected</Status>
      <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
        A mission needs an agent to work on it.
      </span>
      <Link to="/setup/agents" className={buttonClass('text', 'sm')}>
        Connect an agent →
      </Link>
    </div>
  )
}

/** 4 · Home. */
export function Home() {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const navigate = useNavigate()
  const telemetry = useTelemetry()
  const [goal, setGoal] = useState('')
  const [shape, setShape] = useState<Shape>('auto')
  const [workMode, setWorkMode] = useState<WorkMode>('build')
  const [branch, setBranch] = useState('')
  const decider = useDecider()
  const claude = useClaudeCodeTeam(s)
  const only = claude.on ? claude.agent : null
  const preview = usePromptPreview(s, goal, shape, only)
  const repo = s.repositories[ui.repoId]
  const me = s.people[s.me]
  // While the editor works on a connected host, the mission runs there too.
  const onHost = useMissionHost()
  const [placeError, setPlaceError] = useState<string | null>(null)
  const needs = useNeedsYou()
  const missions = orderedMissions(s, ui.repoId).slice(0, 3)
  const agents = connectedAgents(s)
  // Who the runner node can seat: a mission with nobody to seat would start and do nothing.
  const roster = rosterOf(s)
  const goalBox = useRef<HTMLTextAreaElement>(null)
  // A first visit (no mission in this repository yet) starts in the goal box: typing is all that is left.
  const firstVisit = missions.length === 0
  const startHere = useRef(firstVisit)
  // Nobody has started a mission in this workspace: the last step of the way in, not a return.
  const newHere = Object.keys(s.missions).length === 0
  useEffect(() => {
    if (startHere.current) goalBox.current?.focus()
  }, [])
  // The box grows with what is typed, up to its cap, like a chat box: nothing to drag.
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again whenever the text changes
  useLayoutEffect(() => {
    const box = goalBox.current
    if (!box) return
    box.style.height = 'auto'
    if (box.scrollHeight > 0) box.style.height = `${box.scrollHeight}px`
  }, [goal])

  const start = async () => {
    if (roster.length === 0) return
    if (!goal.trim() || !repo) {
      goalBox.current?.focus()
      return
    }
    let place: MissionPlace
    try {
      place = await placeMission(client, onHost, repo)
    } catch (e) {
      setPlaceError(e instanceof Error ? e.message : 'Astra could not reach the host.')
      return
    }
    setPlaceError(null)
    const id = await createMission(client, {
      goal: goal.trim(),
      topology: shape,
      decide: decider.decide,
      onlyAgentId: only?.id,
      workMode,
      repoId: place.repoId,
      baseBranch: branch || repo.defaultBranch,
      nodeId: place.nodeId,
    })
    if (place.repoId !== repo.id) ui.setRepoId(place.repoId)
    ui.setLastMissionId(id)
    void navigate({ to: '/missions/$missionId', params: { missionId: id } })
  }

  return (
    <Page
      header={
        <AppHeader
          repoSelect
          nav={null}
          people={Object.values(s.people)}
          actions={<ShareButton missionId={ui.lastMissionId} />}
        />
      }
    >
      <main className="mx-auto box-border flex w-full max-w-[1056px] flex-col px-6 pt-24 pb-12 sm:px-12">
        <Eyebrow>{newHere ? `Welcome, ${firstName(me?.name)}` : `Welcome back, ${me?.name ?? ''}`}</Eyebrow>
        <h1 className="m-0 mt-6 text-display-md uppercase">
          {newHere ? 'Start your first mission.' : 'Start a mission.'}
        </h1>
        <p className="m-0 mt-6 max-w-[640px] text-lead text-ink-muted">
          {newHere
            ? 'Describe what you want done. Your agents get to work, each on its own branch, and you choose what to merge.'
            : 'Give one goal to every agent you have connected, from any vendor or harness.'}
        </p>

        {/* The prompt comes first: one box, what to do in it, and everything else a quiet choice under it. */}
        <form
          className="mt-8 flex flex-col rounded-sm border border-line-strong bg-surface-raised transition-colors focus-within:border-signal"
          onSubmit={(e) => {
            e.preventDefault()
            void start()
          }}
        >
          <textarea
            ref={goalBox}
            aria-label="Goal"
            aria-describedby="home-goal-keys"
            rows={2}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => {
              // Enter starts, as in every chat box; Shift+Enter is a new line. Never mid-composition (IME).
              // The box shows focus itself (its border turns to the signal), so the field draws no second ring.
              if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.shiftKey || e.altKey) return
              e.preventDefault()
              void start()
            }}
            placeholder="What should your agents do? For example: add rate limiting to the gateway and keep the public API unchanged."
            className="box-border max-h-80 min-h-24 resize-none border-0 bg-transparent px-5 pt-5 pb-3 text-lead text-ink focus-visible:shadow-none placeholder:text-ink-muted"
          />
          <div className="flex flex-wrap items-center gap-2 px-4 pb-4">
            <select
              aria-label="Repository"
              value={ui.repoId}
              onChange={(e) => ui.setRepoId(e.target.value)}
              className={`${chipCls} font-mono text-data`}
            >
              {Object.values(s.repositories).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Branch"
              value={branch || repo?.defaultBranch}
              onChange={(e) => setBranch(e.target.value)}
              className={`${chipCls} font-mono text-data`}
            >
              {[...new Set([repo?.defaultBranch ?? 'main', 'develop'])].map((b) => (
                <option key={b}>{b}</option>
              ))}
            </select>
            <TopologySelect value={shape} onChange={setShape} className={chipCls} />
            <select
              aria-label="What the agents may do"
              value={workMode}
              onChange={(e) => setWorkMode(e.target.value as WorkMode)}
              className={chipCls}
            >
              {workModes.map((w) => (
                <option key={w} value={w}>
                  {workModeInfo[w].label}
                </option>
              ))}
            </select>
            <div className="grow" />
            <Button
              type="submit"
              className="px-6"
              disabled={roster.length === 0}
              title={roster.length === 0 ? 'Connect an agent first' : undefined}
            >
              Start mission →
            </Button>
          </div>
          {onHost ? <RunsOnHost host={onHost} error={placeError} /> : null}
          {roster.length === 0 ? <NoAgent /> : null}
        </form>
        {/* What the prompt adds up to, as it is typed; then the quiet extras. */}
        <div className="mt-3 flex min-h-7 flex-wrap items-center gap-x-4 gap-y-2">
          <SpecChips prompt={goal} onChange={setGoal} focus={() => goalBox.current?.focus()} />
          <div className="grow" />
          {preview && roster.length > 0 ? (
            <span className="flex items-center gap-2 text-ink-muted" aria-live="polite">
              <TopologyGlyph shape={shape === 'auto' ? preview.topology : shape} width={32} />
              <Spec>
                {shape === 'auto' ? `Looks like ${aTopology(preview.topology)}` : aTopology(shape)} ·{' '}
                {preview.seats.length} {preview.seats.length === 1 ? 'seat' : 'seats'} on{' '}
                {only ? only.name : `${roster.length} ${roster.length === 1 ? 'agent' : 'agents'}`}
              </Spec>
            </span>
          ) : null}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Spec id="home-goal-keys">Enter to start · Shift+Enter for a new line</Spec>
          <div className="grow" />
          <Link to="/missions/new" search={{ goal: goal || undefined }} className={inlineLinkClass}>
            More options
          </Link>
          <Link to="/setup/repo" className={inlineLinkClass}>
            + Add a repository
          </Link>
        </div>
        {firstVisit ? (
          <section aria-label="Ideas for a first mission" className="mt-8 flex flex-col gap-3">
            <Spec>Not sure where to start? Pick one, then make it yours</Spec>
            <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-3">
              {EXAMPLE_GOALS.map((g, i) => (
                <li key={g.goal} className="flex">
                  <button
                    type="button"
                    className="flex w-full cursor-pointer flex-col gap-2 rounded-sm border border-line bg-transparent p-4 text-left text-ink-muted transition-colors hover:border-line-strong hover:text-ink"
                    onClick={() => {
                      setGoal(g.goal)
                      goalBox.current?.focus()
                      telemetry.capture('example_goal_used', { index: i })
                    }}
                  >
                    <span className="text-kicker uppercase text-ink">{g.label}</span>
                    <span className="text-[13px] leading-5">{g.goal}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <GettingStartedCard />

        <div className="mt-16 flex flex-wrap gap-x-12 gap-y-8">
          <section className="flex min-w-0 flex-[1_1_260px] flex-col gap-3">
            <SectionHeading tone={needs.length > 0 ? 'needsYou' : 'idle'}>
              Needs you · {needs.length}
            </SectionHeading>
            <div className="flex flex-col border-t border-line">
              {needs.map((n) =>
                n.kind === 'review' ? (
                  <Link
                    key={n.key}
                    to="/missions/$missionId/review"
                    params={{ missionId: n.missionId }}
                    className={rowLink}
                  >
                    <span>{n.title}</span>
                    <Spec>{n.meta}</Spec>
                  </Link>
                ) : (
                  <Link
                    key={n.key}
                    to="/missions/$missionId"
                    params={{ missionId: n.missionId }}
                    className={rowLink}
                  >
                    <span>{n.title}</span>
                    <Spec>{n.meta}</Spec>
                  </Link>
                ),
              )}
              {needs.length === 0 ? (
                <p className="m-0 py-3 text-ink-muted">Nothing is waiting on you.</p>
              ) : null}
            </div>
          </section>

          <section className="flex min-w-0 flex-[1_1_260px] flex-col gap-3">
            <SectionHeading>Missions</SectionHeading>
            <div className="flex flex-col border-t border-line">
              {missions.map((m) => {
                const st = missionStatus[m.status]
                const to =
                  m.status === 'needsYou'
                    ? '/missions/$missionId/review'
                    : m.status === 'merged'
                      ? '/missions/$missionId/merged'
                      : '/missions/$missionId'
                return (
                  <Link key={m.id} to={to} params={{ missionId: m.id }} className={rowLink}>
                    <span>{m.title}</span>
                    <SpecStatus tone={st.tone}>
                      {missionNo(m)} · {st.label}
                    </SpecStatus>
                  </Link>
                )
              })}
            </div>
            <Link to="/board" className={inlineLinkClass}>
              All missions →
            </Link>
          </section>

          <section className="flex min-w-0 flex-[1_1_260px] flex-col gap-3">
            <SectionHeading>Agents · {agents.length} connected</SectionHeading>
            <ul className="m-0 list-none border-t border-line p-0">
              {agents.map((a) => (
                <li
                  key={a.id}
                  className="flex min-h-10 items-center justify-between gap-3 border-b border-line-subtle"
                >
                  <span>{a.name}</span>
                  <Spec>{a.vendor}</Spec>
                </li>
              ))}
            </ul>
            <Link to="/setup/agents" className={inlineLinkClass}>
              + Connect an agent
            </Link>
          </section>
        </div>
      </main>
    </Page>
  )
}
