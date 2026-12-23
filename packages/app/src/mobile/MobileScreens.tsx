import {
  type AgentConnection,
  ASTRA_MEMBER,
  createMission,
  decisionOf,
  disconnectAgent,
  type Mission,
  memberLevel,
  missionsUsingAgent,
  replyText,
  rosterOf,
  runnerNodes,
  specSummary,
  splitSimulations,
  trialLevelOf,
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
  ChevronRightIcon,
  cx,
  Data,
  DiffView,
  Eyebrow,
  formatDiffStats,
  Markdown,
  MoreIcon,
  PlusIcon,
  SectionHeading,
  Segmented,
  Spec,
  SpecStatus,
  Status,
  UnderlineTabs,
} from '@astra/ui'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAstraState, useClient, useHost, usePlatform, useUi } from '../context'
import { useCredit } from '../credit'
import { type NeedsYouItem, useNeedsYou } from '../needsYou'
import { BranchDiagram } from '../screens/BranchDiagram'
import { useMissionPresence } from '../screens/common'
import { GitContent } from '../screens/Git'
import { GettingStartedCard } from '../screens/Guide'
import { firstName } from '../screens/Onboarding'
import { checksStatus, resultsOf, useVerdict } from '../screens/Review'
import { SuggestedSkills } from '../screens/Skills'
import {
  agentOf,
  agentStatus,
  canApprove,
  canSteer,
  connectedAgents,
  hhmm,
  isRetiredAgent,
  mcpServers,
  members,
  missionAgents,
  missionNo,
  missionRoute,
  orderedMissions,
  platformLabel,
  roleName,
  skills,
} from '../select'
import { useClaudeCodeTeam } from '../shared/claudeCode'
import { DecisionBanner, SpecList } from '../shared/decision'
import { useFollowEnd } from '../shared/followEnd'
import { MergeNotice, useResultMerge } from '../shared/git'
import { MissionActions } from '../shared/missionActions'
import { sendFromComposer } from '../shared/sideChat'
import { SimulationPanel } from '../shared/simulation'
import { ApprovalActions, ApprovalDock, latestPerAgent, MessageItem, messagesOf } from '../shared/thread'
import {
  aTopology,
  type Shape,
  TopologyGlyph,
  TopologySelect,
  useDecider,
  usePromptPreview,
} from '../shared/topology'
import { useWorkMode, workModeShort, workModes } from '../shared/workMode'
import { MissionTabs, type MissionView } from '../shell/MissionHeader'
import { missionLine } from '../shell/Sidebar'
import { useLinkRenderer } from './links'
import { BackBar, BrandBar, MobileFrame, MobileTabs } from './MobileShell'
import { type MissionFilter, missionsIn } from './missionLists'
import { MobileSheet } from './Sheet'

const rowLink =
  'flex min-h-14 flex-col justify-center gap-0.5 border-b border-line-subtle py-1 text-ink no-underline'

/**
 * The phone's form of the account step: signed out of a sync server that has accounts, the Astra account comes
 * first, in one button, with the free trial where the server sells memberships.
 */
function MobileMemberCard({ bare }: { bare?: boolean } = {}) {
  const { account } = useHost()
  const { astraAgent, members } = useCredit()
  const render = useLinkRenderer()
  if (!account || account.person !== null) return null
  const trialDays = members?.trialDays ?? 0
  const trial = trialDays > 0
  // Where the sync server sells no membership, Astra Agent is for everyone signed in.
  const free = !trial && astraAgent
  return (
    <Card className={cx('gap-3', bare && 'border-0! bg-transparent! p-0!')} aria-label={ASTRA_MEMBER.name}>
      <Eyebrow>{ASTRA_MEMBER.name}</Eyebrow>
      <p className="m-0 text-ink-muted">
        {trial
          ? `Your account starts with ${trialDays} days of ${memberLevel(trialLevelOf(members)).name}, free, with no card: your workspace syncs to this phone, and Astra Agent works on your code.`
          : free
            ? 'Sign up free and Astra Agent on Astra Cloud works on your code, no key needed.'
            : 'Sign in to sync your workspace to this phone and follow your agents from anywhere.'}
      </p>
      {render({
        to: '/signin',
        className: buttonClass('primary', 'touch'),
        children: trial ? `Start ${trialDays}-day free trial →` : free ? 'Start free →' : 'Sign in to sync →',
      })}
      {trial || free ? (
        <p className="m-0 text-[13px] leading-5 text-ink-muted">
          Already have an account? It logs you in too.
        </p>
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
  const running = orderedMissions(s, ui.repoId)
    .filter((m) => m.status === 'working')
    .slice(0, 4)
  const me = s.people[s.me]
  // Nobody has started a mission in this workspace yet.
  const newHere = Object.keys(s.missions).length === 0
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

  // A phone holds no project of its own: until one syncs here, it says how to get one.
  if (Object.keys(s.repositories).length === 0) return <MobileWelcome />

  return (
    <MobileFrame
      top={<BrandBar />}
      bottom={<MobileTabs active="home" />}
      className="flex flex-col gap-6 px-4 pt-2 pb-8"
    >
      <MobileMemberCard />
      {needs.length > 0 ? (
        <section aria-labelledby="m-needs" className="flex flex-col gap-3">
          <SectionHeading id="m-needs" tone="needsYou">
            Needs you · {needs.length}
          </SectionHeading>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {needs.map((n) => (
              <MobileNeedsYou key={n.key} item={n} />
            ))}
          </ul>
        </section>
      ) : null}
      <section className="flex flex-col gap-3">
        <Eyebrow>{newHere ? `Welcome, ${firstName(me?.name)}` : `Welcome back, ${me?.name}`}</Eyebrow>
        <h1 className="m-0 text-display-sm uppercase">
          {newHere ? 'Start your first mission.' : 'Start a mission.'}
        </h1>
        <form
          className="flex flex-col rounded-sm border border-line-strong bg-surface-raised"
          onSubmit={(e) => {
            e.preventDefault()
            void start()
          }}
        >
          <select
            aria-label="Repository"
            value={ui.repoId}
            onChange={(e) => ui.setRepoId(e.target.value)}
            className="box-border h-11 w-full border-0 border-b border-line bg-transparent px-3 font-mono text-data text-ink-muted"
          >
            {Object.values(s.repositories).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <textarea
            aria-label="Goal"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="What should your agents do?"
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
      </section>
      {ui.tools.missionControl && Object.keys(s.missions).length > 0 ? (
        <div className="border-t border-line">
          {render({
            to: '/control',
            className: rowLink,
            children: (
              <>
                <span>Mission Control</span>
                <Spec>Every mission, and a commander to ask</Spec>
              </>
            ),
          })}
        </div>
      ) : null}
      {running.length > 0 ? (
        <section aria-labelledby="m-running" className="flex flex-col gap-1">
          <SectionHeading id="m-running">Running</SectionHeading>
          <div className="mt-2 border-t border-line">
            {running.map((m) => (
              <MobileMissionRow key={m.id} mission={m} />
            ))}
          </div>
        </section>
      ) : null}
      <GettingStartedCard mobile />
      <section className="flex flex-col gap-3">
        <Eyebrow as="h2">Agents · {agents.length} connected</Eyebrow>
        <Spec as="p" className="m-0">
          {agents.map((a) => a.name).join(' · ')}
        </Spec>
      </section>
    </MobileFrame>
  )
}

/** Something waiting on you, as a card with its answer on it: the command to approve, or the results to compare. */
function MobileNeedsYou({ item }: { item: NeedsYouItem }) {
  const { mobileVariant } = usePlatform()
  const render = useLinkRenderer()
  const command = item.approval?.command
  const to = `/missions/${item.missionId}${item.kind === 'review' ? '/review' : ''}`
  return (
    <li className="flex flex-col border border-line bg-surface-raised p-4">
      {render({
        to,
        className: 'flex flex-col gap-0.5 text-ink no-underline',
        children: (
          <>
            <span className="font-medium">{item.title}</span>
            <Spec>{item.meta}</Spec>
          </>
        ),
      })}
      {command ? (
        <code className="mt-3 block overflow-x-auto border border-line bg-surface px-3 py-2 font-mono text-data whitespace-pre">
          {command}
        </code>
      ) : null}
      {item.approval ? (
        <ApprovalActions approval={item.approval} variant={mobileVariant} />
      ) : (
        render({ to, className: buttonClass('outline', 'touch', 'mt-3'), children: 'Compare →' })
      )}
    </li>
  )
}

/** A mission in a list: its name, and how it stands. */
function MobileMissionRow({ mission }: { mission: Mission }) {
  const ios = usePlatform().mobileVariant === 'ios'
  const s = useAstraState()
  const render = useLinkRenderer()
  const line = missionLine(s, mission)
  const route = missionRoute(s, mission).replace('$missionId', mission.id)
  return render({
    to: route,
    className:
      'flex min-h-16 items-center gap-3 border-b border-line-subtle py-2 text-ink no-underline active:bg-surface-raised',
    children: (
      <>
        <span className="flex min-w-0 grow flex-col gap-0.5">
          <span className="truncate text-[16px] leading-6">{mission.title}</span>
          <SpecStatus tone={line.tone}>
            {missionNo(mission)} · {line.words}
          </SpecStatus>
        </span>
        {ios ? <ChevronRightIcon className="shrink-0 text-ink-muted" /> : null}
      </>
    ),
  })
}

/** Every mission in the repository, one tap from its thread, results or summary. */
export function MobileMissions() {
  const s = useAstraState()
  const ui = useUi()
  const { mobileVariant } = usePlatform()
  const ios = mobileVariant === 'ios'
  const render = useLinkRenderer()
  const [filter, setFilter] = useState<MissionFilter>('active')
  const missions = missionsIn(s, filter, ui.repoId)
  const options: { value: MissionFilter; label: string }[] = [
    { value: 'active', label: 'Active' },
    { value: 'done', label: 'Done' },
    { value: 'archived', label: 'Archived' },
  ]
  const empty: Record<MissionFilter, string> = {
    active: 'No mission is running. Start one and it shows here.',
    done: 'Missions show here once they are finished or merged.',
    archived: 'Missions you archive are kept here.',
  }
  return (
    <MobileFrame
      top={<BrandBar />}
      bottom={<MobileTabs active="missions" />}
      floating={
        ios
          ? null
          : render({
              to: '/missions/new',
              ariaLabel: 'New mission',
              className:
                'flex size-14 items-center justify-center bg-invert text-on-invert no-underline shadow-lg',
              children: <PlusIcon size={24} />,
            })
      }
      className="flex flex-col gap-4 px-4 pt-2 pb-24"
    >
      <h1 className="m-0 text-display-sm uppercase">Missions</h1>
      {ios ? (
        <Segmented options={options} value={filter} onChange={setFilter} />
      ) : (
        <UnderlineTabs options={options} value={filter} onChange={setFilter} />
      )}
      <div className="border-t border-line">
        {missions.map((m) => (
          <MobileMissionRow key={m.id} mission={m} />
        ))}
        {missions.length === 0 ? <p className="m-0 py-6 text-ink-muted">{empty[filter]}</p> : null}
      </div>
    </MobileFrame>
  )
}

/** The phone's first screen, before any project has synced to it: what this app is for, and the one way on. */
function MobileWelcome() {
  const { account } = useHost()
  const signedOut = account !== undefined && account.person === null
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-surface pt-[env(safe-area-inset-top)] text-ink">
      <BrandBar plain />
      <div className="flex min-h-0 grow flex-col overflow-y-auto px-4">
        <BranchDiagram
          step="account"
          bare
          className="mx-auto my-auto w-full max-w-[260px] py-4 [@media(max-height:640px)]:hidden"
        />
        <div className="flex flex-col gap-3 pb-6">
          <h1 className="m-0 text-display-sm uppercase">Your agents, wherever you are.</h1>
          <p className="m-0 text-lead text-ink-muted">
            Give your agents a goal, answer what they ask and merge what you like, from your phone.
          </p>
        </div>
      </div>
      <div className="shrink-0 border-t border-line px-4 pt-4 pb-[max(env(safe-area-inset-bottom),16px)]">
        {signedOut ? (
          <MobileMemberCard bare />
        ) : (
          <div className="flex flex-col gap-1">
            <Status tone="working">Waiting for a project</Status>
            <p className="m-0 text-ink-muted">
              Open one in Astra on your computer, signed in to the same account. It shows up here by itself.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

const workOptions: { value: WorkMode | 'mixed'; label: string }[] = workModes.map((m) => ({
  value: m,
  label: workModeShort[m],
}))

/** The bar of every screen of a mission: back, its number, and its details one tap away. */
function MobileMissionBar({ missionId }: { missionId: string }) {
  const s = useAstraState()
  const [open, setOpen] = useState(false)
  const mission = s.missions[missionId]
  if (!mission) return <BackBar title="Mission" to="/board" />
  return (
    <>
      <BackBar
        title={`Mission ${missionNo(mission)}`}
        to="/board"
        trailing={
          <button
            type="button"
            aria-label="Mission details"
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            className="flex size-11 items-center justify-end border-0 bg-transparent p-0 text-ink"
          >
            <MoreIcon size={22} strokeWidth={2.5} />
          </button>
        }
      />
      <MobileSheet title="Mission details" open={open} onClose={() => setOpen(false)}>
        <MobileMissionDetails missionId={missionId} />
      </MobileSheet>
    </>
  )
}

/** Its name, how it stands and its views, over the thread and the results. */
function MobileMissionHead({ missionId, view }: { missionId: string; view: MissionView }) {
  const s = useAstraState()
  const mission = s.missions[missionId]
  if (!mission) return null
  const line = missionLine(s, mission)
  return (
    <>
      <div className="flex shrink-0 flex-col gap-1 px-4 pt-2">
        <h1 className="m-0 text-title">{mission.title}</h1>
        <Status tone={line.tone}>{line.words}</Status>
      </div>
      {/* The views stay in reach while the mission scrolls under them. */}
      <div className="sticky top-0 z-10 mt-1 flex h-12 shrink-0 overflow-x-auto border-b border-line bg-surface px-4">
        <MissionTabs missionId={missionId} view={view} />
      </div>
    </>
  )
}

/** Who is on the mission, how it runs, what the agents may do, and putting it away. */
function MobileMissionDetails({ missionId }: { missionId: string }) {
  const s = useAstraState()
  const ios = usePlatform().mobileVariant === 'ios'
  const mission = s.missions[missionId]
  const work = useWorkMode(missionId, null)
  if (!mission) return null
  const agents = missionAgents(s, missionId)
  const open = canSteer(s, s.me, missionId) && mission.status !== 'merged' && mission.archivedAt === null
  // `mixed` (the agents differ) matches no option, so none is shown as chosen.
  const pickWork = (m: WorkMode | 'mixed') => (m === 'mixed' ? undefined : void work.set(m))
  return (
    <>
      <DecisionBanner missionId={missionId} mobile flush />
      {open ? (
        <section className="flex flex-col gap-2">
          <Eyebrow as="h2">Agents may</Eyebrow>
          {ios ? (
            <Segmented options={workOptions} value={work.value ?? 'mixed'} onChange={pickWork} />
          ) : (
            <UnderlineTabs options={workOptions} value={work.value ?? 'mixed'} onChange={pickWork} />
          )}
          {work.error ? (
            <div role="alert" className="text-[13px]">
              <Status tone="danger">{work.error}</Status>
            </div>
          ) : null}
        </section>
      ) : null}
      <section className="flex flex-col gap-2">
        <Eyebrow as="h2">Agents · {agents.length}</Eyebrow>
        <ul className="m-0 list-none border-t border-line p-0">
          {agents.map((ma) => {
            const st = agentStatus[ma.status]
            return (
              <li key={ma.id} className="flex min-h-14 items-center gap-3 border-b border-line-subtle">
                <span className="flex min-w-0 grow flex-col">
                  <span>{roleName[ma.role]}</span>
                  <Spec>{agentOf(s, ma)?.name}</Spec>
                </span>
                <Status tone={st.tone}>{st.label}</Status>
              </li>
            )
          })}
        </ul>
      </section>
      <section className="flex flex-col gap-2">
        <Eyebrow as="h2">People</Eyebrow>
        <ul className="m-0 list-none border-t border-line p-0">
          {members(s, missionId).map(({ person, access }) => (
            <li key={person.id} className="flex min-h-14 items-center gap-3 border-b border-line-subtle">
              <Avatar initials={person.initials} />
              <span className="grow">{person.id === s.me ? `${person.name}, you` : person.name}</span>
              <span className="text-[13px] text-ink-muted">{accessWord[access]}</span>
            </li>
          ))}
        </ul>
      </section>
      <SpecList mission={mission} />
      <Data className="break-all text-ink-muted">{mission.branch}</Data>
      <MissionActions missionId={missionId} />
    </>
  )
}

const accessWord = { owner: 'Owner', steer: 'Can steer', watch: 'Can watch' } as const

export function MobileThread({ missionId }: { missionId: string }) {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const { mobileVariant } = usePlatform()
  const [draft, setDraft] = useState('')
  const [sendError, setSendError] = useState<string | null>(null)
  const mission = s.missions[missionId]
  const end = useRef<HTMLDivElement>(null)
  useMissionPresence(missionId, 'Watching the thread')
  useEffect(() => {
    if (mission) ui.setLastMissionId(missionId)
  }, [missionId, mission, ui])
  const messages = messagesOf(s, missionId)
  useFollowEnd(end, messages.length)
  if (!mission) return <MobileMissing />
  const latest = latestPerAgent(messages)
  const deciding = (decisionOf(mission)?.state ?? 'decided') !== 'decided'
  const mayWrite = canSteer(s, s.me, missionId)

  return (
    <MobileFrame
      top={<MobileMissionBar missionId={missionId} />}
      pushed
      chat
      bottom={
        <div className="shrink-0 border-t border-line">
          <ApprovalDock
            missionId={missionId}
            variant={mobileVariant}
            className="border-0 border-b border-line"
          />
          {sendError ? (
            <div role="alert" className="px-4 pt-2 text-[13px]">
              <Status tone="danger">{sendError}</Status>
            </div>
          ) : null}
          <form
            className="flex gap-2 px-4 pt-3 pb-[max(env(safe-area-inset-bottom),12px)]"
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
        </div>
      }
    >
      <MobileMissionHead missionId={missionId} view="thread" />
      {deciding ? <DecisionBanner missionId={missionId} mobile /> : null}
      <ol aria-label="Thread" className="m-0 list-none px-4 py-0">
        {messages.map((m, i) => (
          <MessageItem
            key={m.id}
            message={m}
            showStatus={latest.has(m.id)}
            variant={mobileVariant}
            last={i === messages.length - 1}
            docked
          />
        ))}
        <div ref={end} />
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
      top={<MobileMissionBar missionId={missionId} />}
      pushed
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
    >
      <MobileMissionHead missionId={missionId} view="review" />
      <div className="flex flex-col gap-4 px-4 py-4">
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
      </div>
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
        {ui.tools.notes
          ? render({
              to: '/notes',
              className: rowLink,
              children: (
                <>
                  <span>Notes</span>
                  <Spec>IDEAS · PLANS · SPECS, ACROSS EVERY REPOSITORY</Spec>
                </>
              ),
            })
          : null}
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
          to: '/settings#features',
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
      top={<BackBar title="" to="/agents" />}
      pushed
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
  const missions = orderedMissions(s).slice(0, 5)
  return (
    <MobileFrame
      top={<BackBar title="" to="/settings" />}
      pushed
      bottom={<MobileTabs active="settings" />}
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
                <span className="text-[13px] text-ink-muted">{accessWord[access]}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </MobileFrame>
  )
}

export function MobileNotFound() {
  const render = useLinkRenderer()
  return (
    <MobileFrame
      top={<BrandBar />}
      bottom={<MobileTabs active="home" />}
      className="flex flex-col items-start gap-4 px-4 py-8"
    >
      <h1 className="m-0 text-display-sm uppercase">Nothing here.</h1>
      <p className="m-0 text-ink-muted">This address does not match a screen in Astra.</p>
      {render({ to: '/', className: buttonClass('primary', 'md'), children: 'Back home' })}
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
