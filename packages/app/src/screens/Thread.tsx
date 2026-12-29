import { decisionOf, missionWorkMode, topologyInfo, topologyOf, workModeOf } from '@astra/client'
import {
  AgentGlyph,
  Button,
  buttonClass,
  ChevronRightIcon,
  cx,
  Data,
  Eyebrow,
  inlineLinkClass,
  ResizeHandle,
  Select,
  Spec,
  Status,
  useResizable,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useAstraState, useClient, useUi } from '../context'
import { agentOf, agentStatus, canSteer, missionAgents, roleLetter, roleName } from '../select'
import { Composer } from '../shared/composer'
import { DecisionBanner, decidedBy, SpecList } from '../shared/decision'
import { useFollowEnd } from '../shared/followEnd'
import { agentMentions, commandsFor, missionHarnesses } from '../shared/harness'
import { ArchivedBanner } from '../shared/missionActions'
import { CloudSandboxBanner, ContinueInCloudButton } from '../shared/runsOn'
import { SideChat, sendFromComposer } from '../shared/sideChat'
import { ApprovalDock, latestPerAgent, MessageItem, messagesOf } from '../shared/thread'
import { TopologyGlyph } from '../shared/topology'
import { useWorkMode, WorkModeToggles, workModeTag } from '../shared/workMode'
import { Page } from '../shell/AppHeader'
import { MissionHeader } from '../shell/MissionHeader'
import { MissionNotFound, useMissionPresence } from './common'

const readOutputPref = () => {
  try {
    return localStorage.getItem('astra.thread.output') === 'open'
  } catch {
    return false
  }
}
const writeOutputPref = (open: boolean) => {
  try {
    localStorage.setItem('astra.thread.output', open ? 'open' : 'folded')
  } catch {
    // Storage is unavailable: the choice lasts until reload.
  }
}

/** 6 · Thread: the mission conversation between people and agents. */
export function Thread({ missionId }: { missionId: string }) {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const mission = s.missions[missionId]
  const [to, setTo] = useState<string>('all')
  const [draft, setDraft] = useState('')
  const [sendError, setSendError] = useState<string | null>(null)
  const [crewWidth, crewHandle] = useResizable({
    storageKey: 'astra.size.thread.crew',
    initial: 300,
    min: 240,
    max: 480,
    axis: 'x',
    invert: true,
  })
  const [sideWidth, sideHandle] = useResizable({
    storageKey: 'astra.size.thread.side',
    initial: 360,
    min: 280,
    max: 640,
    axis: 'x',
    invert: true,
  })
  const [showOutput, setShowOutput] = useState(() => readOutputPref())
  const listEnd = useRef<HTMLDivElement>(null)
  const messages = messagesOf(s, missionId)
  const work = useWorkMode(missionId, to === 'all' ? null : to)
  useMissionPresence(missionId, 'Watching the thread')

  const known = Boolean(mission)
  useEffect(() => {
    if (known) ui.setLastMissionId(missionId)
  }, [known, missionId, ui])

  useFollowEnd(listEnd, messages.length)

  if (!mission) return <MissionNotFound />
  const agents = missionAgents(s, missionId)
  const latest = latestPerAgent(messages)
  const mayWrite = canSteer(s, s.me, missionId)
  const settled = mission.status === 'merged' || mission.archivedAt !== null
  const deciding = (decisionOf(mission)?.state ?? 'decided') !== 'decided'

  const target = to === 'all' ? null : to
  const send = async () => {
    const text = draft.trim()
    if (!text) return
    setSendError(null)
    // `/btw <question>` asks on the side: the agents and this thread carry on undisturbed.
    if (text === '/btw') {
      setSendError('Add a question after /btw.')
      return
    }
    setDraft('')
    const error = await sendFromComposer(client, ui, missionId, target, text)
    if (error) setSendError(error)
  }
  const toggleOutput = () => {
    setShowOutput((on) => {
      writeOutputPref(!on)
      return !on
    })
  }

  return (
    <Page
      fill
      header={
        <MissionHeader
          missionId={missionId}
          view="thread"
          tools={
            <div className="flex shrink-0 items-center gap-5">
              <ContinueInCloudButton missionId={missionId} />
              <button
                type="button"
                aria-pressed={showOutput}
                title="Agents' command output is folded; open one to examine it, or show them all"
                onClick={toggleOutput}
                className={buttonClass('text', 'sm', cx('px-0!', showOutput && 'text-ink'))}
              >
                {showOutput ? 'Fold output' : 'Show output'}
              </button>
              <button
                type="button"
                className={buttonClass('text', 'sm', cx('px-0!', ui.sideOpen && 'text-ink'))}
                aria-pressed={ui.sideOpen}
                title="Ask questions beside the thread without interrupting the agents"
                onClick={() => ui.setSideOpen(!ui.sideOpen)}
              >
                Side chat
              </button>
            </div>
          }
        />
      }
    >
      <div className="flex min-h-0 grow">
        <main className="flex min-w-0 grow flex-col">
          <ArchivedBanner missionId={missionId} />
          <CloudSandboxBanner missionId={missionId} />
          {deciding ? <DecisionBanner missionId={missionId} /> : null}
          <div className="min-h-0 grow overflow-y-auto px-8">
            <ol aria-label="Thread" className="mx-auto my-0 w-full max-w-[760px] list-none px-0 py-2">
              {messages.map((m, i) => (
                <MessageItem
                  key={m.id}
                  message={m}
                  showStatus={latest.has(m.id)}
                  last={i === messages.length - 1}
                  outputOpen={showOutput}
                  docked
                />
              ))}
            </ol>
            <div ref={listEnd} />
          </div>

          <div className="shrink-0 px-8 pb-6">
            <div className="mx-auto flex w-full max-w-[760px] flex-col gap-3">
              <ApprovalDock missionId={missionId} />
              <form
                className="flex flex-col rounded-sm border border-line-strong bg-surface-raised transition-colors focus-within:border-signal"
                onSubmit={(e) => {
                  e.preventDefault()
                  void send()
                }}
              >
                <Composer
                  label="Message"
                  value={draft}
                  onChange={setDraft}
                  onSubmit={() => void send()}
                  disabled={!mayWrite}
                  bare
                  placeholder={
                    mayWrite
                      ? work.value && work.value !== 'build'
                        ? `${workModeTag(work.value)?.toLowerCase()}: ask the agents, /build to let them change things`
                        : 'Message the agents, / for commands, @ for files and agents'
                      : 'You can watch this mission'
                  }
                  commands={commandsFor(missionHarnesses(s, missionId, target))}
                  mentions={agentMentions(s, missionId)}
                  repoId={mission.repoId}
                  onPickMention={(m) => (m.missionAgentId ? setTo(m.missionAgentId) : undefined)}
                />
                <div className="flex flex-wrap items-center gap-2 px-3 pb-3">
                  <label htmlFor="thread-to" className="text-[13px] text-ink-muted">
                    To
                  </label>
                  <Select
                    id="thread-to"
                    size="sm"
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                    disabled={!mayWrite}
                  >
                    <option value="all">All agents</option>
                    {agents.map((ma) => (
                      <option key={ma.id} value={ma.id}>
                        {roleName[ma.role]}
                      </option>
                    ))}
                  </Select>
                  <WorkModeToggles
                    label={to === 'all' ? 'Work mode for all agents' : 'Work mode for this agent'}
                    value={work.value}
                    onChange={(m) => void work.set(m)}
                    disabled={!mayWrite || settled || work.busy}
                  />
                  <div className="grow" />
                  <Button type="submit" size="sm" disabled={!mayWrite}>
                    Send
                  </Button>
                </div>
              </form>
              {sendError || work.error ? (
                <div role="alert" className="text-[13px]">
                  <Status tone="danger">{sendError ?? work.error}</Status>
                </div>
              ) : null}
            </div>
          </div>
        </main>
        {ui.sideOpen ? (
          <aside
            style={{ width: sideWidth }}
            className="relative box-border flex min-h-0 shrink-0 flex-col border-l border-line"
          >
            <ResizeHandle {...sideHandle} label="Resize side chat" />
            <SideChat missionId={missionId} onClose={() => ui.setSideOpen(false)} className="min-h-0 grow" />
          </aside>
        ) : (
          <aside
            aria-label="Crew"
            style={{ width: crewWidth }}
            className="relative box-border flex min-h-0 shrink-0 flex-col border-l border-line bg-surface-alt max-[1240px]:hidden"
          >
            <ResizeHandle {...crewHandle} label="Resize crew" />
            <Crew missionId={missionId} />
          </aside>
        )}
      </div>
    </Page>
  )
}

/** Who is on the mission and how they are organised: the shape, then each agent on one line of the team. */
function Crew({ missionId }: { missionId: string }) {
  const s = useAstraState()
  const mission = s.missions[missionId]
  if (!mission) return null
  const agents = missionAgents(s, missionId)
  const decision = decisionOf(mission)
  const decided = !decision || decision.state === 'decided'
  const shape = topologyOf(mission, agents.length)
  const shared = missionWorkMode(s, missionId)
  return (
    <div className="flex min-h-0 grow flex-col gap-8 overflow-y-auto p-5">
      {decided ? (
        <section aria-label="How this mission runs" className="flex flex-col gap-2">
          <Eyebrow as="h2">How it runs</Eyebrow>
          <Link
            to="/missions/$missionId/map"
            params={{ missionId }}
            title="See it on the map"
            className="flex items-center gap-3 border border-line bg-surface-raised p-3 text-ink no-underline transition-colors hover:border-line-strong"
          >
            <TopologyGlyph shape={shape} width={40} />
            <span className="flex min-w-0 grow flex-col">
              <span className="font-medium">{topologyInfo[shape].label}</span>
              <span className="truncate text-[13px] text-ink-muted">
                {decision ? decidedBy(s, decision) : 'Team set by hand'}
                {shared && shared !== 'build' ? ` · ${workModeTag(shared)?.toLowerCase()}` : null}
              </span>
            </span>
            <ChevronRightIcon className="shrink-0 text-ink-muted" />
          </Link>
        </section>
      ) : null}
      <section className="flex flex-col gap-2">
        <Eyebrow as="h2">Agents · {agents.length}</Eyebrow>
        <ul className="m-0 list-none p-0">
          {agents.map((ma, i) => {
            const st = agentStatus[ma.status]
            // Live activity while it works; otherwise why it stopped ("interrupted", "error: …").
            const now = ma.status === 'working' ? ma.latest[ma.latest.length - 1] : undefined
            const detail = now ? `${now.verb} ${now.target}` : ma.statusDetail
            const live = ma.status === 'working'
            return (
              <li key={ma.id} className="flex gap-3">
                <span aria-hidden="true" className="flex flex-col items-center">
                  <AgentGlyph letter={roleLetter(ma.role)} />
                  {i < agents.length - 1 ? (
                    <span className={cx('min-h-4 w-px grow', live ? 'bg-signal' : 'bg-line-strong')} />
                  ) : null}
                </span>
                <span className="flex min-w-0 grow flex-col pb-5">
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{roleName[ma.role]}</span>
                    <Status tone={st.tone}>{st.label}</Status>
                  </span>
                  <Spec>
                    {agentOf(s, ma)?.name}
                    {workModeTag(workModeOf(ma)) ? ` · ${workModeTag(workModeOf(ma))}` : null}
                  </Spec>
                  {detail ? (
                    <Data
                      title={detail}
                      className={cx(
                        'mt-1 truncate',
                        detail.startsWith('error') ? 'text-danger' : 'text-ink-muted',
                      )}
                    >
                      {detail}
                    </Data>
                  ) : null}
                </span>
              </li>
            )
          })}
        </ul>
        <Link to="/setup/agents" className={inlineLinkClass}>
          + Connect an agent
        </Link>
      </section>
      <SpecList mission={mission} />
    </div>
  )
}
