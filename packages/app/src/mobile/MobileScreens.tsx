import {
  type AgentConnection,
  ASTRA_MEMBER,
  createMission,
  disconnectAgent,
  memberLevel,
  missionsUsingAgent,
  replyText,
  rosterOf,
  runnerNodes,
  specSummary,
  splitSimulations,
  type WorkMode,
  workModeInfo,
} from '@astra/client'
import {
  ArrowUpIcon,
  Avatar,
  Badge,
  Button,
  buttonClass,
  Card,
  cx,
  Data,
  DiffView,
  Eyebrow,
  formatDiffStats,
  Markdown,
  SectionHeading,
  Segmented,
  Spec,
  Status,
  UnderlineTabs,
} from '@astra/ui'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAstraState, useClient, useHost, usePlatform, useUi } from '../context'
import { useCredit } from '../credit'
import { useMissionPresence } from '../screens/common'
import { GitContent } from '../screens/Git'
import { GettingStartedCard } from '../screens/Guide'
import { useNeedsYou } from '../screens/Home'
import { checksStatus, resultsOf, useVerdict } from '../screens/Review'
import { SuggestedSkills } from '../screens/Skills'
import {
  agentOf,
  canApprove,
  canSteer,
  connectedAgents,
  hhmm,
  isRetiredAgent,
  mcpServers,
  members,
  missionNo,
  missionStatus,
  orderedMissions,
  platformLabel,
  roleName,
  skills,
} from '../select'
import { useClaudeCodeTeam } from '../shared/claudeCode'
import { DecisionBanner, shapeLabel } from '../shared/decision'
import { MergeNotice, useResultMerge } from '../shared/git'
import { PlanCards } from '../shared/plans'
import { sendFromComposer } from '../shared/sideChat'
import { SimulationPanel } from '../shared/simulation'
import { latestPerAgent, MessageItem, messagesOf } from '../shared/thread'
import {
  aTopology,
  type Shape,
  TopologyGlyph,
  TopologySelect,
  useDecider,
  usePromptPreview,
} from '../shared/topology'
import { useWorkMode, workModeShort, workModes } from '../shared/workMode'
import { BrandBar, MissionTopBar, MobileFrame, MobileTabs, useLinkRenderer } from './MobileShell'

const rowLink =
  'flex min-h-14 flex-col justify-center gap-0.5 border-b border-line-subtle py-1 text-ink no-underline'

/**
 * The phone's form of Welcome's account-first entry: signed out of a sync server that has accounts, the Astra
 * Member account comes first, with the free trial where the server sells memberships.
 */
function MobileMemberCard() {
  const { account } = useHost()
  const { astraAgent, members, offer } = useCredit()
  const render = useLinkRenderer()
  if (!account || account.person !== null) return null
  const trialDays = members?.trialDays ?? 0
  const trial = trialDays > 0
  // Where the sync server sells no membership, Astra Agent is for everyone signed in.
  const free = !trial && astraAgent
  return (
    <Card className="gap-3" aria-label={ASTRA_MEMBER.name}>
      <Eyebrow>{ASTRA_MEMBER.name}</Eyebrow>
      <p className="m-0 text-ink-muted">
        {trial
          ? `Sign up and your first ${trialDays} days of ${memberLevel(ASTRA_MEMBER.trialLevel).name} are free, no card: Astra Agent on Astra Cloud works on your code, and your workspace syncs to this phone.`
          : free
            ? 'Sign up free and Astra Agent on Astra Cloud works on your code, no key needed.'
            : 'Sign in to sync your workspace to this phone and follow your agents from anywhere.'}
      </p>
      <div className="flex flex-col gap-2">
        {render({
          to: '/signin',
          className: buttonClass('primary', 'touch'),
          children: trial
            ? `Start ${trialDays}-day free trial →`
            : free
              ? 'Start free →'
              : 'Sign in to sync →',
        })}
        {trial || free
          ? render({ to: '/signin', className: buttonClass('outline', 'touch'), children: 'Log in' })
          : null}
      </div>
      {members ? (
        <PlanCards mobile compact offer={offer} offered={members.levels} credit={offer?.enabled === true} />
      ) : null}
    </Card>
  )
}

export function MobileHome({ initialGoal = '' }: { initialGoal?: string } = {}) {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const router = useRouter()
  const render = useLinkRenderer()
  const [goal, setGoal] = useState(initialGoal)
  const [shape, setShape] = useState<Shape>('auto')
  const [workMode, setWorkMode] = useState<WorkMode>('build')
  const decider = useDecider()
  const claude = useClaudeCodeTeam(s)
  const only = claude.on ? claude.agent : null
  const needs = useNeedsYou()
  const agents = connectedAgents(s)
  const me = s.people[s.me]
  // Who the runner node can seat: a mission with nobody to seat would start and do nothing.
  const roster = rosterOf(s)
  const preview = usePromptPreview(s, goal, shape, only)

  const start = async () => {
    if (roster.length === 0) return
    const repo = s.repositories[ui.repoId]
    if (!goal.trim() || !repo) {
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Goal"]')?.focus()
      return
    }
    const id = await createMission(client, {
      goal: goal.trim(),
      topology: shape,
      decide: decider.decide,
      onlyAgentId: only?.id,
      workMode,
      repoId: repo.id,
      baseBranch: repo.defaultBranch,
    })
    ui.setLastMissionId(id)
    router.history.push(`/missions/${id}`)
  }

  return (
    <MobileFrame
      top={<BrandBar />}
      bottom={<MobileTabs active="home" />}
      className="flex flex-col gap-5 px-4 pt-2 pb-6"
    >
      <select
        aria-label="Repository"
        value={ui.repoId}
        onChange={(e) => ui.setRepoId(e.target.value)}
        className="box-border h-12 w-full rounded-sm border border-line-strong bg-surface-raised px-3 font-mono text-data text-ink"
      >
        {Object.values(s.repositories).map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      <div className="flex flex-col gap-3">
        <Eyebrow>Welcome back, {me?.name}</Eyebrow>
        <h1 className="m-0 text-display-sm uppercase">Start a mission.</h1>
      </div>
      <MobileMemberCard />
      <GettingStartedCard mobile />
      <form
        className="flex flex-col rounded-sm border border-line-strong bg-surface-raised"
        onSubmit={(e) => {
          e.preventDefault()
          void start()
        }}
      >
        <textarea
          aria-label="Goal"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          placeholder="Describe the goal for your agents."
          className="box-border min-h-24 resize-none border-0 bg-transparent p-3 text-[16px] leading-6 text-ink -outline-offset-2"
        />
        <div className="flex items-center gap-2 border-t border-line p-2">
          <TopologySelect
            short
            value={shape}
            onChange={setShape}
            className="h-11 min-w-0 rounded-sm border border-line-strong bg-surface-raised px-2 text-ink"
          />
          <select
            aria-label="What the agents may do"
            value={workMode}
            onChange={(e) => setWorkMode(e.target.value as WorkMode)}
            className="h-11 min-w-0 rounded-sm border border-line-strong bg-surface-raised px-2 text-ink"
          >
            {workModes.map((w) => (
              <option key={w} value={w}>
                {workModeInfo[w].label}
              </option>
            ))}
          </select>
          <div className="grow" />
          <Button type="submit" size="touchSm" disabled={roster.length === 0}>
            Start →
          </Button>
        </div>
        {preview && roster.length > 0 ? (
          <p
            className="m-0 flex items-center gap-2 border-t border-line px-3 py-2 text-ink-muted"
            aria-live="polite"
          >
            <TopologyGlyph shape={shape === 'auto' ? preview.topology : shape} width={32} />
            <Spec>
              {shape === 'auto' ? `Looks like ${aTopology(preview.topology)}` : aTopology(shape)}
              {only ? ` · all on ${only.name}` : ''}
              {preview.spec ? ` · ${specSummary(preview.spec)}` : ''}
            </Spec>
          </p>
        ) : null}
        {roster.length === 0 ? (
          <div role="status" className="flex flex-col gap-1 border-t border-line bg-surface-alt p-3">
            <Status tone="needsYou">No agent is connected</Status>
            <span className="text-[13px] text-ink-muted">
              A mission needs an agent. Connect one in the desktop app, where agents run.
            </span>
          </div>
        ) : null}
      </form>
      <section className="flex flex-col gap-3">
        <SectionHeading tone={needs.length ? 'needsYou' : 'idle'}>Needs you · {needs.length}</SectionHeading>
        <div className="border-t border-line">
          {needs.map((n) =>
            render({
              to: n.kind === 'review' ? `/missions/${n.missionId}/review` : `/missions/${n.missionId}`,
              className: rowLink,
              children: (
                <>
                  <span>{n.title}</span>
                  <Spec>{n.meta}</Spec>
                </>
              ),
            }),
          )}
        </div>
      </section>
      <section className="flex flex-col gap-3">
        <Eyebrow as="h2">Agents · {agents.length} connected</Eyebrow>
        <Spec as="p" className="m-0">
          {agents.map((a) => a.name).join(' · ')}
        </Spec>
      </section>
    </MobileFrame>
  )
}

const workOptions: { value: WorkMode | 'mixed'; label: string }[] = workModes.map((m) => ({
  value: m,
  label: workModeShort[m],
}))

export function MobileThread({ missionId }: { missionId: string }) {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const { mobileVariant } = usePlatform()
  const [draft, setDraft] = useState('')
  const [sendError, setSendError] = useState<string | null>(null)
  const mission = s.missions[missionId]
  const work = useWorkMode(missionId, null)
  useMissionPresence(missionId, 'Watching the thread')
  useEffect(() => {
    if (mission) ui.setLastMissionId(missionId)
  }, [missionId, mission, ui])
  if (!mission) return <MobileMissing />
  const messages = messagesOf(s, missionId)
  const latest = latestPerAgent(messages)
  const people = members(s, missionId).map((m) => m.person)
  const st = missionStatus[mission.status]
  const mayWrite = canSteer(s, s.me, missionId)
  const ios = mobileVariant === 'ios'
  // `mixed` (the agents differ) matches no option, so none is shown as chosen.
  const pickWork = (m: WorkMode | 'mixed') => (m === 'mixed' ? undefined : void work.set(m))

  return (
    <MobileFrame
      top={<MissionTopBar title={`Mission ${missionNo(mission)}`} people={people} />}
      bottom={
        <form
          className={cx(
            'flex gap-2 border-t border-line px-4 pt-3',
            ios ? 'pb-[max(env(safe-area-inset-bottom),12px)]' : 'pb-[max(env(safe-area-inset-bottom),12px)]',
          )}
          onSubmit={(e) => {
            e.preventDefault()
            const text = draft.trim()
            if (!text) return
            setDraft('')
            setSendError(null)
            // The same `/plan`, `/chat`, `/build` and `/btw` as the desktop thread.
            void sendFromComposer(client, ui, missionId, null, text).then((err) => {
              if (err) {
                setDraft(text)
                setSendError(err)
              }
            })
          }}
        >
          <input
            aria-label="Message"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={!mayWrite}
            placeholder={mayWrite ? 'Message, or /plan /chat /build' : 'You can watch this mission'}
            className="box-border h-12 min-w-0 grow rounded-sm border border-line-strong bg-surface-raised px-3 text-[16px] text-ink"
          />
          <button
            type="submit"
            aria-label="Send"
            disabled={!mayWrite}
            className="flex size-12 shrink-0 items-center justify-center border-0 bg-invert text-on-invert disabled:opacity-50"
          >
            <ArrowUpIcon />
          </button>
        </form>
      }
    >
      <DecisionBanner missionId={missionId} mobile />
      <div className="flex flex-col gap-2 border-b border-line px-4 pt-2 pb-4">
        <h1 className="m-0 text-title">{mission.title}</h1>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <Status tone={st.tone}>{st.label}</Status>
          <Data className="text-ink-muted">{mission.branch}</Data>
        </div>
        {mayWrite && mission.status !== 'merged' && mission.archivedAt === null ? (
          <div className="flex flex-col gap-1 pt-2">
            <Eyebrow as="h2">Agents may</Eyebrow>
            {ios ? (
              <Segmented options={workOptions} value={work.value ?? 'mixed'} onChange={pickWork} />
            ) : (
              <UnderlineTabs options={workOptions} value={work.value ?? 'mixed'} onChange={pickWork} />
            )}
          </div>
        ) : null}
        {sendError || work.error ? (
          <div role="alert" className="text-[13px]">
            <Status tone="danger">{sendError ?? work.error}</Status>
          </div>
        ) : null}
      </div>
      <ol aria-label="Thread" className="m-0 list-none px-4 py-0">
        {messages.map((m, i) => (
          <MessageItem
            key={m.id}
            message={m}
            showStatus={latest.has(m.id)}
            variant={mobileVariant}
            last={i === messages.length - 1}
          />
        ))}
      </ol>
    </MobileFrame>
  )
}

export function MobileReview({ missionId }: { missionId: string }) {
  const s = useAstraState()
  const render = useLinkRenderer()
  const { mobileVariant } = usePlatform()
  const mission = s.missions[missionId]
  const results = resultsOf(s, missionId)
  const verdict = useVerdict(missionId)
  const [pick, setPick] = useState<string | null>(null)
  useMissionPresence(missionId, 'Comparing results')
  const current = results.find((r) => r.id === pick) ?? results.find((r) => r.reviewerPick) ?? results[0]
  const mergeAction = useResultMerge(current)
  const diff = current?.diff
  const { simulations, files } = useMemo(() => splitSimulations(diff ?? []), [diff])
  if (!mission) return <MobileMissing />
  const ma = current ? s.missionAgents[current.missionAgentId] : undefined
  const ios = mobileVariant === 'ios'
  const options = results.map((r) => ({ value: r.id, label: `Result ${r.label}` }))
  const allowed = canApprove(s, s.me, missionId, current?.missionAgentId) && mission.status !== 'merged'

  return (
    <MobileFrame
      top={
        <MissionTopBar
          title={`Mission ${missionNo(mission)}`}
          people={members(s, missionId).map((m) => m.person)}
        />
      }
      bottom={
        current ? (
          <div
            className={cx(
              'flex items-center gap-4 border-t border-line px-4 pt-3 pb-[max(env(safe-area-inset-bottom),12px)]',
              !ios && 'justify-end',
            )}
          >
            {!ios
              ? render({
                  to: `/missions/${missionId}`,
                  className: buttonClass('text', 'touch', 'px-0'),
                  children: 'Open thread',
                })
              : null}
            <Button
              size="touch"
              className={ios ? 'w-full' : 'px-6'}
              onClick={mergeAction.doMerge}
              disabled={!allowed || mergeAction.busy}
            >
              {mission.status === 'merged' ? 'Merged' : `Merge ${current.label}`}
            </Button>
          </div>
        ) : null
      }
      className="flex flex-col gap-4 px-4 pt-2 pb-4"
    >
      <div className="flex flex-col gap-2">
        <Eyebrow>
          {shapeLabel(s, mission)} · {results.length} results
        </Eyebrow>
        <h1 className="m-0 text-title">{mission.title}</h1>
      </div>
      <MergeNotice action={mergeAction} />
      {verdict ? (
        <section
          aria-label="Reviewer"
          className="flex flex-col gap-1 border border-line bg-surface-raised p-3"
        >
          <div className="flex flex-wrap items-baseline gap-2">
            <b className="font-semibold">Reviewer</b>
            <Spec>
              {verdict.agent?.name} · {hhmm(verdict.message.at)}
            </Spec>
          </div>
          <Markdown>{replyText(verdict.message.body)}</Markdown>
        </section>
      ) : null}
      {current ? (
        <>
          {ios ? (
            <Segmented options={options} value={current.id} onChange={setPick} />
          ) : (
            <UnderlineTabs options={options} value={current.id} onChange={setPick} />
          )}
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span>{ma ? roleName[ma.role] : ''}</span>
              <Spec>{agentOf(s, ma)?.name}</Spec>
              {current.reviewerPick ? <Badge>Reviewer's pick</Badge> : null}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Data className="text-ink-muted">{formatDiffStats(current.stats)}</Data>
              {checksStatus(current)}
            </div>
            {simulations.map((sim) => (
              <SimulationPanel key={sim.path} sim={sim} compact />
            ))}
            {files.length > 0 || simulations.length === 0 ? <DiffView files={files} compact /> : null}
          </div>
        </>
      ) : (
        <p className="m-0 text-ink-muted">Results appear here when the agents finish.</p>
      )}
    </MobileFrame>
  )
}

/** A phone row for a connected agent: its status, and Disconnect behind a confirm. */
function MobileAgentRow({ agent }: { agent: AgentConnection }) {
  const s = useAstraState()
  const client = useClient()
  const [confirming, setConfirming] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const using = missionsUsingAgent(s, agent.id).length
  const disconnect = async () => {
    setConfirming(false)
    const o = await disconnectAgent(client, agent.id)
    setFailed(o && !o.ok ? (o.error ?? 'Could not disconnect.') : null)
  }
  return (
    <li className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle py-1">
      <span className="flex grow flex-col">
        <span>{agent.name}</span>
        <Spec>{agent.vendor}</Spec>
      </span>
      {agent.status === 'connected' ? (
        <Status tone="success">Connected</Status>
      ) : agent.status === 'settingUp' ? (
        <Status tone="working">Setting up</Status>
      ) : (
        <Status tone="idle">Not connected</Status>
      )}
      {agent.status === 'connected' && !confirming ? (
        <Button
          variant="text"
          size="sm"
          aria-label={`Disconnect ${agent.name}`}
          onClick={() => setConfirming(true)}
        >
          Disconnect
        </Button>
      ) : null}
      {confirming ? (
        <div className="flex basis-full flex-col gap-2 pb-2">
          <p className="m-0 text-ink-muted">
            {using > 0
              ? `Working in ${using} ${using === 1 ? 'mission' : 'missions'}. Its sessions stop and its pending approvals are denied; the missions stay.`
              : 'No mission is using it. Its setup stays.'}
          </p>
          <div className="flex flex-wrap gap-3">
            <Button variant="outline" size="touch" onClick={disconnect}>
              Disconnect {agent.name}
            </Button>
            <Button variant="text" size="touch" onClick={() => setConfirming(false)}>
              Keep
            </Button>
          </div>
        </div>
      ) : null}
      {failed ? (
        <Status tone="danger" className="basis-full">
          {failed}
        </Status>
      ) : null}
    </li>
  )
}

export function MobileAgents() {
  const s = useAstraState()
  const ui = useUi()
  const render = useLinkRenderer()
  const skillList = skills(s)
  const serverList = mcpServers(s)
  // Yours first; the agents still to connect are set up on the desktop or the web, so only their number shows.
  // One you disconnect here stays in the list until you leave, saying so.
  const seen = useRef(new Set<string>())
  const agents = Object.values(s.agents).filter((a) => !isRetiredAgent(a))
  for (const a of agents) if (a.status !== 'notConnected') seen.current.add(a.id)
  const mine = agents.filter((a) => seen.current.has(a.id))
  const more = agents.length - mine.length
  return (
    <MobileFrame
      top={<BrandBar />}
      bottom={<MobileTabs active="agents" />}
      className="flex flex-col gap-4 px-4 pt-2 pb-6"
    >
      <h1 className="m-0 text-display-sm uppercase">Agents</h1>
      <section aria-labelledby="m-agents" className="flex flex-col gap-1">
        <Eyebrow as="h2" id="m-agents">
          Your agents · {mine.filter((a) => a.status === 'connected').length} connected
        </Eyebrow>
        {mine.length > 0 ? (
          <ul className="m-0 list-none border-t border-line p-0">
            {mine.map((a) => (
              <MobileAgentRow key={a.id} agent={a} />
            ))}
          </ul>
        ) : (
          <p className="m-0 border-t border-line pt-3 text-ink-muted">No agent is connected yet.</p>
        )}
      </section>
      <p className="m-0 text-ink-muted">
        {more > 0
          ? `${more} more ${more === 1 ? 'agent' : 'agents'}, Astra Agent among them, can be connected from the desktop or web app, where they run.`
          : 'Connect new agents from the desktop or web app, where they run.'}
      </p>
      {skillList.length > 0 ? (
        <section aria-labelledby="m-skills" className="flex flex-col gap-1">
          <Eyebrow as="h2" id="m-skills">
            Skills
          </Eyebrow>
          <ul className="m-0 list-none border-t border-line p-0">
            {skillList.map((k) => (
              <li key={k.id} className="flex min-h-12 items-center gap-3 border-b border-line-subtle py-1">
                <span className="flex min-w-0 grow flex-col">
                  <span>{k.name}</span>
                  {k.description ? <span className="text-[13px] text-ink-muted">{k.description}</span> : null}
                </span>
                <Status tone={k.enabled ? 'success' : 'idle'}>{k.enabled ? 'On' : 'Off'}</Status>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <SuggestedSkills mobile />
      {serverList.length > 0 ? (
        <section aria-labelledby="m-mcp" className="flex flex-col gap-1">
          <Eyebrow as="h2" id="m-mcp">
            MCP servers
          </Eyebrow>
          <ul className="m-0 list-none border-t border-line p-0">
            {serverList.map((m) => (
              <li key={m.id} className="flex min-h-12 items-center gap-3 border-b border-line-subtle py-1">
                <span className="flex min-w-0 grow flex-col">
                  <span>{m.name}</span>
                  <Spec>{m.transport.type === 'stdio' ? 'COMMAND' : 'HTTP'}</Spec>
                </span>
                <Status tone={m.enabled ? 'success' : 'idle'}>{m.enabled ? 'On' : 'Off'}</Status>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {skillList.length + serverList.length > 0 ? (
        <p className="m-0 text-ink-muted">Add and edit skills and MCP servers in the desktop or web app.</p>
      ) : null}
      <div className="border-t border-line">
        {ui.tools.robotics
          ? render({
              to: '/robotics',
              className: rowLink,
              children: (
                <>
                  <span>Robotics</span>
                  <Spec>ROBOT DESCRIPTIONS · SIMULATION · TRAINING</Spec>
                </>
              ),
            })
          : null}
        {ui.tools.gpu
          ? render({
              to: '/gpu',
              className: rowLink,
              children: (
                <>
                  <span>GPU compute</span>
                  <Spec>RUNNER NODES</Spec>
                </>
              ),
            })
          : null}
        {render({
          to: '/settings',
          className: rowLink,
          children: (
            <>
              <span>Features</span>
              <Spec>TURN TOOLS ON OR OFF IN SETTINGS</Spec>
            </>
          ),
        })}
      </div>
    </MobileFrame>
  )
}

/** Runner nodes, read-only: SSH hosts are added from the desktop app. */
export function MobileRemotes() {
  const s = useAstraState()
  const nodes = runnerNodes(s)
  return (
    <MobileFrame
      top={<BrandBar />}
      bottom={<MobileTabs active="agents" />}
      className="flex flex-col gap-4 px-4 pt-2 pb-6"
    >
      <h1 className="m-0 text-display-sm uppercase">Runner nodes</h1>
      <ul aria-label="Runner nodes" className="m-0 list-none border-t border-line p-0">
        {nodes.map((n) => (
          <li
            key={n.id}
            className="flex min-h-14 flex-col justify-center gap-0.5 border-b border-line-subtle py-1"
          >
            <span>{n.name}</span>
            {n.platform ? <Spec>{platformLabel(n.platform)}</Spec> : null}
          </li>
        ))}
        {nodes.length === 0 ? (
          <li className="border-b border-line-subtle py-4 text-ink-muted">
            No runner node has joined this workspace yet.
          </li>
        ) : null}
      </ul>
      <p className="m-0 text-ink-muted">Add SSH hosts from the desktop app.</p>
    </MobileFrame>
  )
}

export function MobilePeople() {
  const s = useAstraState()
  const host = useHost()
  const missions = orderedMissions(s).slice(0, 5)
  return (
    <MobileFrame
      top={<BrandBar />}
      bottom={<MobileTabs active="people" />}
      className="flex flex-col gap-6 px-4 pt-2 pb-6"
    >
      <h1 className="m-0 text-display-sm uppercase">People</h1>
      {missions.map((m) => (
        <section key={m.id} className="flex flex-col gap-2">
          <Eyebrow as="h2">
            {missionNo(m)} · {m.shortName}
          </Eyebrow>
          <ul className="m-0 list-none border-t border-line p-0">
            {members(s, m.id).map(({ person, access }) => (
              <li key={person.id} className="flex min-h-14 items-center gap-3 border-b border-line-subtle">
                <Avatar initials={person.initials} />
                <span className="grow">{person.id === s.me ? `${person.name}, you` : person.name}</span>
                <span className="text-[13px] text-ink-muted">
                  {access === 'owner' ? 'Owner' : access === 'steer' ? 'Can steer' : 'Can watch'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {host.signOut ? (
        <Button variant="outline" size="touch" className="self-start" onClick={host.signOut}>
          Sign out
        </Button>
      ) : null}
    </MobileFrame>
  )
}

function MobileMissing() {
  return (
    <MobileFrame top={<BrandBar />} bottom={<MobileTabs active="missions" />} className="px-4 py-8">
      <p className="m-0 text-ink-muted">This mission is not here. It may still be syncing.</p>
    </MobileFrame>
  )
}

export function MobileGit() {
  return (
    <MobileFrame top={<BrandBar />} bottom={<MobileTabs active="git" />} className="px-4 pt-2 pb-6">
      <GitContent mobile />
    </MobileFrame>
  )
}
