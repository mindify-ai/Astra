// Mission Control: a conversation with the commander (the built-in Astra Agent) on one side, and three views of every
// mission in a column beside it, or the open issues of your team's trackers where this computer has them. Choosing a mission in a view shows what it needs and makes the next question about it.

import { type Id, missionIssue, type State } from '@astra/client'
import {
  ArrowRightIcon,
  ArrowUpIcon,
  Button,
  buttonClass,
  CloseIcon,
  cx,
  inlineLinkClass,
  RadarIcon,
  Segmented,
  Spec,
  Status,
  UnderlineTabs,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useAstraState, usePlatform } from '../context'
import { type Commander, Conversation, useCommander } from '../control/conversation'
import { Issues, type IssuesApi, MissionIssue, useIssues } from '../control/issues'
import { radarOf } from '../control/model'
import { Activity, type Pointed, Radar, Tickets, VIEWS, type ViewId, type ViewProps } from '../control/views'
import { MobileMemberCard } from '../mobile/MobileScreens'
import { BackBar, BrandBar, MobileFrame } from '../mobile/MobileShell'
import { MobileSheet } from '../mobile/Sheet'
import { needsYouOf } from '../needsYou'
import { agentStatus, missionAgentName, missionAgents, missionNo } from '../select'
import { Composer } from '../shared/composer'
import { useFollowEnd } from '../shared/followEnd'
import { CloudSandboxBanner, ContinueInCloudButton } from '../shared/runsOn'
import { ApprovalDock } from '../shared/thread'
import { AppHeader, Page } from '../shell/AppHeader'
import { missionLine } from '../shell/Sidebar'

/** What to ask, in one tap: about the chosen mission, else about all of them. */
function suggestions(s: State, about: Id | null): string[] {
  const m = about ? s.missions[about] : undefined
  if (!m)
    return [
      'What needs me?',
      'What is everyone working on?',
      'What changed last?',
      'What is blocked, and why?',
    ]
  const no = `#${missionNo(m)}`
  return [`Where does ${no} stand?`, `What is left to do on ${no}?`, `What should I check in ${no}?`]
}

/** The chosen mission and what you are pointing at, shared by the three views, the answers and the prompt. */
function useFocus() {
  const s = useAstraState()
  const [chosen, setChosen] = useState<Id | null>(null)
  const [pointed, setPointed] = useState<Pointed | null>(null)
  const m = chosen ? s.missions[chosen] : undefined
  const selected = m && !m.archivedAt ? m.id : null
  const select = (id: Id | null) => {
    setChosen(id)
    if (id === null) setPointed(null)
  }
  return { selected, select, pointed, setPointed }
}

/** Before the first question: how things stand, in one line, and what to do here. */
function Opening({ mobile, home }: { mobile?: boolean; home?: boolean }) {
  const s = useAstraState()
  // The radar's own counts, so the line and the picture always agree.
  const { rings } = radarOf(s)
  const needs = rings.needsYou.total
  const working = rings.working.total
  const any = Object.values(s.missions).some((m) => !m.archivedAt)
  const headline = !any
    ? 'No missions yet.'
    : needs > 0
      ? `${needs} ${needs === 1 ? 'mission needs' : 'missions need'} you.`
      : working > 0
        ? `${working} ${working === 1 ? 'mission is' : 'missions are'} working.`
        : 'All quiet.'
  return (
    <div className={cx('flex flex-col gap-2', mobile ? 'py-4' : 'py-6')}>
      <h1 className="m-0 text-display-sm uppercase">{headline}</h1>
      <p className="m-0 text-ink-muted">
        {home && any ? (
          'Ask Commander about progress, blockers or next steps.'
        ) : any ? (
          'Ask the commander how the work is going, or choose a mission in a view to ask about that one.'
        ) : (
          <>
            They show here once they start.{' '}
            <Link to="/missions/new" className={inlineLinkClass}>
              Start a mission
            </Link>
          </>
        )}
      </p>
    </div>
  )
}

/** The chosen mission: how it stands, what waits on you in it with its answer, and the way in. */
function MissionFocus({
  missionId,
  issues,
  onClear,
  mobile,
}: {
  missionId: Id
  issues: IssuesApi | null
  onClear?: () => void
  mobile?: boolean
}) {
  const s = useAstraState()
  const { mobileVariant } = usePlatform()
  const m = s.missions[missionId]
  if (!m) return null
  const line = missionLine(s, m)
  const pick = needsYouOf(s).some((n) => n.missionId === missionId && n.kind === 'review')
  const link = buttonClass('outline', mobile ? 'touch' : 'sm', mobile ? 'w-full' : undefined)
  const team = missionAgents(s, missionId)
  const ref = missionIssue(m)
  const issue = ref ? (
    <MissionIssue key={missionId} api={issues} issue={ref} missionId={missionId} touch={mobile} />
  ) : null
  // An agent that waits says so beside its own name.
  const status = team.some((ma) => ma.status === 'needsYou') ? null : (
    <Status tone={line.tone}>{line.words}</Status>
  )
  const agents = team.map((ma) => (
    <span key={ma.id} className="flex items-center gap-2 text-[13px]">
      {missionAgentName(s, ma)}
      <Status tone={agentStatus[ma.status].tone}>{agentStatus[ma.status].label}</Status>
    </span>
  ))
  const ways = (
    <>
      <ContinueInCloudButton missionId={missionId} touch={mobile} />
      {pick ? (
        <Link to="/missions/$missionId/review" params={{ missionId }} className={link}>
          Compare results
        </Link>
      ) : null}
      <Link to="/missions/$missionId" params={{ missionId }} className={link}>
        Open thread
      </Link>
    </>
  )
  if (mobile)
    return (
      <>
        {status}
        <CloudSandboxBanner missionId={missionId} mobile />
        {agents.length > 0 ? <div className="flex flex-col gap-2">{agents}</div> : null}
        <ApprovalDock missionId={missionId} variant={mobileVariant} />
        {issue}
        <div className="flex flex-col gap-2">{ways}</div>
      </>
    )
  return (
    <section
      aria-label={`Mission ${missionNo(m)}`}
      className="flex shrink-0 flex-col border-b border-line bg-surface-alt"
    >
      <div className="flex min-h-12 items-center gap-3 px-6 py-2">
        <div className="flex min-w-0 grow flex-wrap items-center gap-x-5 gap-y-1 text-ink-muted">
          <span className="flex min-w-0 items-baseline gap-2 text-ink">
            <Spec>{missionNo(m)}</Spec>
            <b className="truncate font-semibold">{m.title}</b>
          </span>
          {status}
          {agents}
        </div>
        {ways}
        <button
          type="button"
          aria-label="Clear the chosen mission"
          title="Clear (Esc)"
          onClick={onClear}
          className="flex size-8 items-center justify-center border-0 bg-transparent p-0 text-ink-muted hover:text-ink"
        >
          <CloseIcon size={14} />
        </button>
      </div>
      <CloudSandboxBanner missionId={missionId} />
      {issue}
      <ApprovalDock missionId={missionId} className="border-x-0 border-b-0 px-6 py-3" />
    </section>
  )
}

/** The questions a tap asks, over the prompt. */
function Suggestions({
  about,
  commander,
  touch,
}: {
  about: Id | null
  commander: Commander
  touch?: boolean
}) {
  const s = useAstraState()
  return (
    <ul
      aria-label="Suggested questions"
      className={cx('m-0 flex list-none gap-2 p-0', touch ? 'overflow-x-auto px-4' : 'flex-wrap')}
    >
      {suggestions(s, about).map((q) => (
        <li key={q} className="shrink-0">
          <button
            type="button"
            onClick={() => commander.ask(q, about)}
            className={cx(
              'cursor-pointer border border-line-strong bg-transparent px-3 text-[13px] text-ink hover:border-ink hover:bg-surface-raised',
              touch ? 'h-11' : 'h-8',
            )}
          >
            {q}
          </button>
        </li>
      ))}
    </ul>
  )
}

/** Which mission the next question is about, with the way to ask about all of them again. */
function About({
  missionId,
  onClear,
  touch,
}: {
  missionId: Id | null
  onClear: () => void
  touch?: boolean
}) {
  const s = useAstraState()
  const m = missionId ? s.missions[missionId] : undefined
  if (!m) return <Spec className="min-w-0 truncate">Asking about every mission</Spec>
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Spec className="truncate text-ink">
        Asking about {missionNo(m)}
        {touch ? '' : ` · ${m.title}`}
      </Spec>
      <button
        type="button"
        aria-label="Ask about every mission"
        onClick={onClear}
        className={cx(
          'flex shrink-0 items-center justify-center border-0 bg-transparent p-0 text-ink-muted hover:text-ink',
          touch ? 'size-11' : 'size-7',
        )}
      >
        <CloseIcon size={12} />
      </button>
    </span>
  )
}

const placeholder = 'Ask the commander'

type Side = 'missions' | 'issues'
const SIDES: readonly { value: Side; label: string }[] = [
  { value: 'missions', label: 'Missions' },
  { value: 'issues', label: 'Issues' },
]

export function MissionControl() {
  const commander = useCommander()
  const issues = useIssues()
  const [side, setSide] = useState<Side>('missions')
  const { selected, select, pointed, setPointed } = useFocus()
  const [draft, setDraft] = useState('')
  const end = useRef<HTMLDivElement>(null)
  useFollowEnd(end, commander.messages.length)

  // Escape lets go of the chosen mission from anywhere on the screen, unless something in front takes it.
  useEffect(() => {
    if (!selected) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) return
      select(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const send = () => {
    if (!draft.trim()) return
    commander.ask(draft, selected)
    setDraft('')
  }
  const views: ViewProps = { selected, onSelect: select, pointed, onPoint: setPointed }
  return (
    <Page
      fill
      header={
        <AppHeader
          title="Mission Control"
          actions={
            commander.messages.length > 0 ? (
              <button type="button" className={buttonClass('text', 'sm')} onClick={commander.startOver}>
                New conversation
              </button>
            ) : null
          }
        />
      }
    >
      <div className="flex min-h-0 grow">
        <section aria-label="Commander" className="flex min-w-0 grow flex-col">
          {/* A window too short for all of it scrolls this part; the prompt stays. */}
          <div className="flex min-h-0 grow flex-col overflow-y-auto">
            {selected ? (
              <MissionFocus missionId={selected} issues={issues} onClear={() => select(null)} />
            ) : null}
            <div className="min-h-40 flex-[1_1_0] overflow-y-auto px-6">
              <div className="mx-auto max-w-[760px]">
                {commander.messages.length === 0 ? <Opening /> : null}
                <Conversation commander={commander} {...views} />
                <div ref={end} />
              </div>
            </div>
          </div>
          <div className="shrink-0 px-6 pt-3 pb-5">
            <div className="mx-auto flex max-w-[760px] flex-col gap-3">
              <Suggestions about={selected} commander={commander} />
              <form
                aria-label="Ask the commander"
                className="flex flex-col rounded-sm border border-line-strong bg-surface-raised transition-colors focus-within:border-signal"
                onSubmit={(e) => {
                  e.preventDefault()
                  send()
                }}
              >
                <Composer
                  label="Question"
                  value={draft}
                  onChange={setDraft}
                  onSubmit={send}
                  bare
                  placeholder={placeholder}
                  commands={[]}
                  mentions={[]}
                  repoId={null}
                />
                <div className="flex items-center gap-3 px-4 pb-3">
                  <About missionId={selected} onClear={() => select(null)} />
                  <span className="grow" />
                  <Button type="submit" size="sm" disabled={!draft.trim()}>
                    Ask
                  </Button>
                </div>
              </form>
            </div>
          </div>
        </section>
        <div className="flex w-[clamp(320px,38%,520px)] shrink-0 flex-col border-l border-line">
          {issues ? (
            <fieldset
              aria-label="Beside the conversation"
              className="m-0 flex shrink-0 gap-6 border-0 border-b border-line p-0 px-4"
            >
              {SIDES.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  aria-pressed={o.value === side}
                  onClick={() => setSide(o.value)}
                  className={cx(
                    '-mb-px h-10 cursor-pointer border-0 border-b-2 bg-transparent p-0 text-label uppercase',
                    o.value === side
                      ? 'border-signal text-ink'
                      : 'border-transparent text-ink-muted hover:text-ink',
                  )}
                >
                  {o.label}
                </button>
              ))}
            </fieldset>
          ) : null}
          {issues && side === 'issues' ? (
            <Issues api={issues} onSelect={select} className="min-h-0 grow" />
          ) : (
            // The three views share the column's height, and it scrolls when they would get too small to read.
            <div className="flex min-h-0 grow flex-col divide-y divide-line overflow-y-auto">
              <Radar {...views} className="min-h-60 flex-[1_1_0]" />
              <Activity {...views} className="min-h-60 flex-[1_1_0]" />
              <Tickets {...views} className="min-h-60 flex-[1_1_0]" />
            </div>
          )}
        </div>
      </div>
    </Page>
  )
}

/** Put decisions within reach without making the person switch away from chat. */
function RecentMissions({ onSelect }: Pick<ViewProps, 'onSelect'>) {
  const { rings } = radarOf(useAstraState(), true)
  const missions = [...rings.needsYou.blips, ...rings.working.blips].slice(0, 3)
  return (
    <section>
      <Link to="/board" className="flex min-h-12 items-center justify-between text-ink no-underline">
        <Spec>Missions</Spec> <ArrowRightIcon />
      </Link>
      {missions.map((m) => (
        <button
          key={m.missionId}
          type="button"
          onClick={() => onSelect(m.missionId)}
          className="flex min-h-16 w-full flex-col items-start justify-center gap-1 border-0 border-t border-line bg-transparent px-0 text-left text-ink active:bg-surface-raised"
        >
          <span className="w-full truncate text-[16px]">{m.title}</span>
          <Spec className={m.ring === 'needsYou' ? 'text-warning' : 'text-signal'}>
            {m.no} · {m.words}
          </Spec>
        </button>
      ))}
    </section>
  )
}

/** The phone shows one view at a time, and the chosen mission in a sheet. */
export function MobileMissionControl({ home = false }: { home?: boolean } = {}) {
  const s = useAstraState()
  const { mobileVariant } = usePlatform()
  const commander = useCommander()
  const issues = useIssues()
  const { selected, select, pointed, setPointed } = useFocus()
  const [view, setView] = useState<ViewId | 'issues'>('radar')
  const [sheet, setSheet] = useState(false)
  const [draft, setDraft] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const count = commander.messages.length
  // Opening the screen starts at the views; only what arrives after that is scrolled to.
  const [opened] = useState(count)
  useFollowEnd((home && count > 0) || count > opened ? end : nowhere, count)

  const views: ViewProps = {
    selected,
    // A second tap opens the mission again rather than letting go of it: the prompt has the way to do that.
    onSelect: (id) => {
      if (id) select(id)
      setSheet(true)
    },
    pointed,
    onPoint: setPointed,
    touch: true,
  }
  const picture: Record<ViewId | 'issues', ReactNode> = {
    radar: <Radar {...views} className="h-[320px] shrink-0" />,
    activity: <Activity {...views} className="h-[320px] shrink-0" />,
    tickets: <Tickets {...views} className="h-[320px] shrink-0" />,
    issues: issues ? <Issues api={issues} onSelect={views.onSelect} touch /> : null,
  }
  const options: { value: ViewId | 'issues'; label: string }[] = [
    ...VIEWS,
    ...(issues ? [{ value: 'issues' as const, label: 'Issues' }] : []),
  ]
  const m = selected ? s.missions[selected] : undefined
  return (
    <MobileFrame
      pushed={!home}
      top={
        home ? (
          <BrandBar
            control
            trailing={
              count > 0 ? (
                <button
                  type="button"
                  aria-label="New chat"
                  className="h-11 border-0 bg-transparent text-ink"
                  onClick={commander.startOver}
                >
                  New chat
                </button>
              ) : null
            }
          />
        ) : (
          <BackBar
            title="Mission Control"
            trailing={
              count > 0 ? (
                <button
                  type="button"
                  className="h-11 border-0 bg-transparent p-0 text-ink"
                  onClick={commander.startOver}
                >
                  New
                </button>
              ) : undefined
            }
          />
        )
      }
      bottom={
        <div className="flex shrink-0 flex-col gap-2 border-t border-line pt-3 pb-[max(env(safe-area-inset-bottom),12px)]">
          {!home && <Suggestions about={selected} commander={commander} touch />}
          {(!home || selected) && (
            <div className="flex min-h-6 items-center px-4">
              <About missionId={selected} onClear={() => select(null)} touch />
            </div>
          )}
          <form
            className="flex gap-2 px-4"
            onSubmit={(e) => {
              e.preventDefault()
              if (!draft.trim()) return
              commander.ask(draft, selected)
              setDraft('')
            }}
          >
            <input
              aria-label="Question"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={placeholder}
              className="box-border h-12 min-w-0 grow rounded-[24px] border border-line-strong bg-surface-raised px-4 text-[16px] text-ink"
            />
            <button
              type="submit"
              aria-label="Ask"
              disabled={!draft.trim()}
              className="flex size-12 shrink-0 items-center justify-center rounded-full border-0 bg-invert text-on-invert disabled:opacity-50"
            >
              <ArrowUpIcon />
            </button>
          </form>
        </div>
      }
      className="flex flex-col pb-4"
    >
      {home ? (
        count === 0 && (
          <div className="flex flex-col gap-4 px-5 pt-[8dvh]">
            <MobileMemberCard />
            <span className="flex items-center gap-2 text-signal">
              <RadarIcon size={24} />
              <Spec>Commander</Spec>
            </span>
            <Opening mobile home />
            <div className="flex flex-col gap-2">
              {suggestions(s, selected)
                .slice(0, 3)
                .map((question) => (
                  <button
                    key={question}
                    type="button"
                    onClick={() => commander.ask(question, selected)}
                    className="flex min-h-12 items-center justify-between rounded-[12px] border-0 bg-surface-raised px-4 text-left text-[15px] text-ink active:bg-signal-soft"
                  >
                    {question}
                    <ArrowUpIcon size={16} className="rotate-45 text-ink-muted" />
                  </button>
                ))}
            </div>
            <RecentMissions onSelect={views.onSelect} />
          </div>
        )
      ) : (
        <>
          <div className="px-4 pt-2">
            {mobileVariant === 'ios' ? (
              <Segmented options={options} value={view} onChange={setView} />
            ) : (
              <UnderlineTabs options={options} value={view} onChange={setView} />
            )}
          </div>
          {picture[view]}
        </>
      )}
      <div className={cx('px-4', !home && 'border-t border-line')}>
        {!home && count === 0 ? <Opening mobile /> : null}
        <Conversation commander={commander} {...views} />
        <div ref={end} />
      </div>
      <MobileSheet
        title={m ? `${missionNo(m)} ${m.title}` : 'Mission'}
        open={sheet && m !== undefined}
        onClose={() => setSheet(false)}
      >
        {selected ? <MissionFocus missionId={selected} issues={issues} mobile /> : null}
        <Button variant="text" size="touch" onClick={() => setSheet(false)}>
          Ask about this mission
        </Button>
      </MobileSheet>
    </MobileFrame>
  )
}

const nowhere = { current: null }
