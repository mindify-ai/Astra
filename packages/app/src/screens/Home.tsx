import { buttonClass, Data, Eyebrow, inlineLinkClass, SectionHeading, Spec, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { useAstraState, useTelemetry, useUi } from '../context'
import { type NeedsYouItem, useNeedsYou } from '../needsYou'
import { connectedAgents, missionNo, missionRoute, orderedMissions } from '../select'
import {
  MissionPrompt,
  type MissionPromptHandle,
  NoAgent,
  PromptSummary,
  seedOf,
  useMissionDraft,
} from '../shared/missionPrompt'
import { ApprovalActions } from '../shared/thread'
import { AppHeader, Page, ShareButton } from '../shell/AppHeader'
import { missionLine } from '../shell/Sidebar'
import { GettingStartedCard } from './Guide'
import { firstName } from './Onboarding'

const rowLink =
  'flex min-h-11 items-center gap-4 border-b border-line-subtle text-ink no-underline transition-colors hover:bg-surface-raised'

/** Goals that show the whole loop on any repository, offered until you have started a mission of your own. */
const EXAMPLE_GOALS = [
  {
    label: 'Understand',
    goal: 'Explain how this repository is organised and write it up in ARCHITECTURE.md',
  },
  { label: 'Test', goal: 'Find a function with no tests and add tests for it' },
  { label: 'Tidy', goal: 'Read the README, follow its setup steps, and fix whatever is out of date' },
]

/** One thing waiting on you, settled where it shows: approve the command, or go and compare the results. */
function NeedsYouRow({ item }: { item: NeedsYouItem }) {
  const command = item.approval?.command
  return (
    <li className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line-subtle px-4 py-3 last:border-b-0">
      <span className="flex min-w-0 grow basis-72 flex-col gap-0.5">
        <Link
          to={item.kind === 'review' ? '/missions/$missionId/review' : '/missions/$missionId'}
          params={{ missionId: item.missionId }}
          className="text-ink no-underline hover:underline"
        >
          {item.title}
        </Link>
        <Spec>{item.meta}</Spec>
        {command ? (
          <Data className="truncate text-ink-muted" title={command}>
            {command}
          </Data>
        ) : null}
      </span>
      {item.approval ? (
        <span className="-mt-2">
          <ApprovalActions approval={item.approval} variant="desktop" />
        </span>
      ) : (
        <Link
          to="/missions/$missionId/review"
          params={{ missionId: item.missionId }}
          className={buttonClass('outline', 'sm')}
        >
          Compare →
        </Link>
      )}
    </li>
  )
}

/** 4 · Home. */
export function Home() {
  const s = useAstraState()
  const ui = useUi()
  const telemetry = useTelemetry()
  const draft = useMissionDraft()
  const me = s.people[s.me]
  const needs = useNeedsYou()
  const missions = orderedMissions(s, ui.repoId).slice(0, 5)
  const agents = connectedAgents(s)
  const goalBox = useRef<MissionPromptHandle>(null)
  // A first visit (no mission in this repository yet) starts in the goal box: typing is all that is left.
  const firstVisit = missions.length === 0
  const startHere = useRef(firstVisit)
  // Nobody has started a mission in this workspace: the last step of the way in, not a return.
  const newHere = Object.keys(s.missions).length === 0
  useEffect(() => {
    if (startHere.current) goalBox.current?.focus()
  }, [])

  const start = () => {
    if (draft.roster.length === 0) return
    if (!draft.goal.trim() || !draft.repo) goalBox.current?.focus()
    else void draft.start()
  }

  return (
    <Page
      header={
        <AppHeader
          title="Home"
          people={Object.values(s.people)}
          actions={<ShareButton missionId={ui.lastMissionId} />}
        />
      }
    >
      <main className="mx-auto box-border flex w-full max-w-[1056px] flex-col px-6 pt-14 pb-16 sm:px-12">
        <Eyebrow>{newHere ? `Welcome, ${firstName(me?.name)}` : `Welcome back, ${me?.name ?? ''}`}</Eyebrow>
        <h1 className="m-0 mt-4 text-display-md uppercase">
          {newHere ? 'Start your first mission.' : 'Start a mission.'}
        </h1>
        {newHere ? (
          <p className="m-0 mt-4 max-w-[640px] text-lead text-ink-muted">
            Describe what you want done. Your agents get to work, each on its own branch, and you choose what
            to merge.
          </p>
        ) : null}

        {/* The prompt comes first. What to do goes in it; how is a command or a mention away. */}
        <div className="mt-8">
          <MissionPrompt handle={goalBox} draft={draft} onStart={start}>
            {draft.roster.length === 0 ? <NoAgent /> : null}
          </MissionPrompt>
        </div>
        {/* One line under it: the keys, until there is a prompt to say what it comes to. */}
        <div className="mt-3 flex min-h-6 flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div aria-live="polite">
            {draft.preview && draft.roster.length > 0 ? (
              <PromptSummary draft={draft} preview={draft.preview} />
            ) : (
              <Spec>Enter to start · Shift+Enter for a new line</Spec>
            )}
          </div>
          <Link to="/missions/new" search={seedOf(draft)} className={inlineLinkClass}>
            More options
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
                      draft.setGoal(g.goal)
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

        {needs.length > 0 ? (
          <section aria-labelledby="home-needs" className="mt-10 flex flex-col gap-3">
            <SectionHeading id="home-needs" tone="needsYou">
              Needs you · {needs.length}
            </SectionHeading>
            <ul className="m-0 flex list-none flex-col border border-line bg-surface-raised p-0">
              {needs.map((n) => (
                <NeedsYouRow key={n.key} item={n} />
              ))}
            </ul>
          </section>
        ) : null}

        {newHere ? <GettingStartedCard /> : null}

        <div className="mt-10 grid gap-x-12 gap-y-10 lg:grid-cols-[1.6fr_1fr]">
          <section aria-labelledby="home-missions" className="flex min-w-0 flex-col gap-3">
            <div className="flex items-baseline justify-between gap-4">
              <SectionHeading id="home-missions">Missions</SectionHeading>
              <Link to="/board" className={inlineLinkClass}>
                All missions →
              </Link>
            </div>
            <ul className="m-0 list-none border-t border-line p-0">
              {missions.map((m) => {
                const line = missionLine(s, m)
                return (
                  <li key={m.id}>
                    <Link to={missionRoute(s, m)} params={{ missionId: m.id }} className={rowLink}>
                      <Spec className="w-9 shrink-0">{missionNo(m)}</Spec>
                      <span className="min-w-0 grow truncate">{m.title}</span>
                      <Status tone={line.tone} className="shrink-0">
                        {line.words}
                      </Status>
                    </Link>
                  </li>
                )
              })}
              {missions.length === 0 ? (
                <li className="border-b border-line-subtle py-3 text-ink-muted">
                  Your missions show here once you start one.
                </li>
              ) : null}
            </ul>
          </section>

          <section aria-labelledby="home-agents" className="flex min-w-0 flex-col gap-3">
            <div className="flex items-baseline justify-between gap-4">
              <SectionHeading id="home-agents">Agents · {agents.length} connected</SectionHeading>
              <Link to="/setup/agents" className={inlineLinkClass}>
                + Connect an agent
              </Link>
            </div>
            <ul className="m-0 list-none border-t border-line p-0">
              {agents.map((a) => (
                <li
                  key={a.id}
                  className="flex min-h-11 items-center justify-between gap-3 border-b border-line-subtle"
                >
                  <span className="truncate">{a.name}</span>
                  <Spec className="shrink-0">{a.vendor}</Spec>
                </li>
              ))}
            </ul>
          </section>
        </div>
        {newHere ? null : <GettingStartedCard />}
      </main>
    </Page>
  )
}
