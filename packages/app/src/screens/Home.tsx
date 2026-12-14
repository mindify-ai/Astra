import { createMission, type MissionMode } from '@astra/client'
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
import { useEffect, useRef, useState } from 'react'
import { useBuiltinAgent } from '../builtin'
import { useAstraState, useClient, useHost, useUi } from '../context'
import { CreditMeter, offerWords, useCredit } from '../credit'
import { agentOf, connectedAgents, missionNo, missionStatus, orderedMissions, roleName } from '../select'
import { AppHeader, Page, ShareButton } from '../shell/AppHeader'
import { defaultTeam } from '../team'
import { GettingStartedCard } from './Guide'

const rowLink = 'flex flex-col gap-0.5 border-b border-line-subtle py-3 text-ink no-underline'
const selectCls = 'h-8 rounded-sm border border-line-strong bg-surface-raised px-2 text-ink'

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
  'Explain how this repository is organised and write it up in ARCHITECTURE.md',
  'Find a function with no tests and add tests for it',
  'Read the README, follow its setup steps, and fix whatever is out of date',
]

/**
 * Under the goal box while no agent is connected: a mission needs one. Offers the shortest way to one that is
 * open right now: the built-in agent when it can run, an account for its credit, or the Connect screen.
 */
function NoAgent() {
  const builtin = useBuiltinAgent()
  const { account } = useHost()
  const { offer } = useCredit()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const settingUp = busy || builtin.agent?.status === 'settingUp'
  const use = () => {
    setBusy(true)
    setError(null)
    void builtin.connect().then((o) => {
      setBusy(false)
      if (o === null) setError('This machine did not answer. Is Astra running here?')
      else if (!o.ok) setError(o.error ?? 'Could not connect Astra Code.')
    })
  }
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line bg-surface-alt px-4 py-3"
    >
      {settingUp ? (
        <Status tone="working">Connecting Astra Code</Status>
      ) : (
        <Status tone="needsYou">No agent is connected</Status>
      )}
      <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
        {settingUp
          ? 'You can write the goal meanwhile.'
          : builtin.canRun
            ? 'A mission needs an agent. Astra Code, the built-in coding agent, is ready on this machine.'
            : builtin.here
              ? 'A mission needs an agent. Astra Code, the built-in coding agent, runs on Astra credit or your own Anthropic key.'
              : 'A mission needs an agent to work on it.'}
      </span>
      {error ? <Status tone="danger">{error}</Status> : null}
      {settingUp ? null : builtin.canRun ? (
        <Button variant="outline" size="sm" onClick={use}>
          Use Astra Code
        </Button>
      ) : (
        <>
          {builtin.here && account && account.person === null && offer ? (
            <Link to="/signin" className={buttonClass('outline', 'sm')}>
              Start free: {offerWords(offer)} →
            </Link>
          ) : null}
          <Link to="/setup/agents" className={buttonClass('text', 'sm')}>
            Connect an agent →
          </Link>
        </>
      )}
    </div>
  )
}

/** 4 · Home. */
export function Home() {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const navigate = useNavigate()
  const [goal, setGoal] = useState('')
  const [mode, setMode] = useState<MissionMode>('split')
  const [who, setWho] = useState('all')
  const [branch, setBranch] = useState('')
  const repo = s.repositories[ui.repoId]
  const me = s.people[s.me]
  const needs = useNeedsYou()
  const missions = orderedMissions(s, ui.repoId).slice(0, 3)
  const agents = connectedAgents(s)
  const team = defaultTeam(s, mode)
  const builtin = useBuiltinAgent()
  const { balance, ownKey } = useCredit()
  const goalBox = useRef<HTMLTextAreaElement>(null)
  // A first visit (no mission in this repository yet) starts in the goal box: typing is all that is left.
  const firstVisit = missions.length === 0
  const startHere = useRef(firstVisit)
  useEffect(() => {
    if (startHere.current) goalBox.current?.focus()
  }, [])

  const start = async () => {
    // A mission with no agent would start and do nothing.
    if (team.length === 0) return
    if (!goal.trim() || !repo) {
      goalBox.current?.focus()
      return
    }
    const chosen = who === 'all' ? team : team.filter((t) => t.role === who)
    const id = await createMission(client, {
      goal: goal.trim(),
      mode,
      repoId: repo.id,
      baseBranch: branch || repo.defaultBranch,
      agents: chosen.map((t) => ({ agentId: t.agent.id, role: t.role, enabled: true })),
    })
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
        <Eyebrow>Welcome back, {me?.name ?? ''}</Eyebrow>
        <h1 className="m-0 mt-6 text-display-md uppercase">Start a mission.</h1>
        <p className="m-0 mt-6 max-w-[640px] text-lead text-ink-muted">
          Give one goal to every agent you have connected, from any vendor or harness.
        </p>

        <GettingStartedCard />

        <form
          className="mt-8 flex flex-col rounded-sm border border-line-strong bg-surface-raised"
          onSubmit={(e) => {
            e.preventDefault()
            void start()
          }}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3">
            <label htmlFor="home-repo" className="text-kicker uppercase text-ink-muted">
              Repository
            </label>
            <select
              id="home-repo"
              value={ui.repoId}
              onChange={(e) => ui.setRepoId(e.target.value)}
              className={`${selectCls} font-mono text-data`}
            >
              {Object.values(s.repositories).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
            <label htmlFor="home-branch" className="ml-3 text-kicker uppercase text-ink-muted">
              Branch
            </label>
            <select
              id="home-branch"
              value={branch || repo?.defaultBranch}
              onChange={(e) => setBranch(e.target.value)}
              className={`${selectCls} font-mono text-data`}
            >
              {[...new Set([repo?.defaultBranch ?? 'main', 'develop'])].map((b) => (
                <option key={b}>{b}</option>
              ))}
            </select>
            <div className="grow" />
            <Link to="/setup/repo" className={inlineLinkClass}>
              + Add a repository
            </Link>
          </div>
          <textarea
            ref={goalBox}
            aria-label="Goal"
            rows={3}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void start()
            }}
            placeholder="Describe the goal. For example: add rate limiting to the gateway and keep the public API unchanged."
            className="box-border min-h-26 resize-y border-0 bg-transparent p-4 text-body text-ink -outline-offset-2"
          />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-t border-line px-4 py-3">
            <select
              aria-label="How the agents work"
              value={mode}
              onChange={(e) => setMode(e.target.value as MissionMode)}
              className={selectCls}
            >
              <option value="split">Split the work</option>
              <option value="race">Race</option>
            </select>
            <select
              aria-label="Which agents"
              value={who}
              onChange={(e) => setWho(e.target.value)}
              className={selectCls}
            >
              <option value="all">
                {team.length === 0
                  ? 'No agents'
                  : team.length === 1
                    ? team[0]?.agent.name
                    : `All ${team.length} agents`}
              </option>
              {[...new Set(team.map((t) => t.role))].map((r) => (
                <option key={r} value={r}>
                  {roleName[r]}
                </option>
              ))}
            </select>
            <Link to="/missions/new" search={{ goal: goal || undefined }} className={inlineLinkClass}>
              More options
            </Link>
            <div className="grow" />
            <Button
              type="submit"
              className="px-6"
              disabled={team.length === 0}
              title={team.length === 0 ? 'Connect an agent first' : undefined}
            >
              Start mission →
            </Button>
          </div>
          {team.length === 0 ? <NoAgent /> : null}
        </form>
        {firstVisit ? (
          <div className="mt-4 flex flex-col gap-2">
            <Spec>Or try one of these</Spec>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {EXAMPLE_GOALS.map((g) => (
                <li key={g}>
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0 text-left text-ink-muted hover:text-ink"
                    onClick={() => {
                      setGoal(g)
                      goalBox.current?.focus()
                    }}
                  >
                    {g}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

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
            {builtin.connected && ownKey ? (
              <Spec>Astra Code · paid by your Anthropic key</Spec>
            ) : builtin.connected && balance ? (
              <CreditMeter balance={balance} className="py-1" />
            ) : null}
            <Link to="/setup/agents" className={inlineLinkClass}>
              + Connect an agent
            </Link>
          </section>
        </div>
      </main>
    </Page>
  )
}
