import { missionWorkMode, workModeOf } from '@astra/client'
import {
  Button,
  buttonClass,
  cx,
  Data,
  Eyebrow,
  formatDiffStats,
  inlineLinkClass,
  ResizeHandle,
  Select,
  Spec,
  SpecStatus,
  Status,
  useResizable,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useAstraState, useClient, useUi } from '../context'
import {
  agentOf,
  agentStatus,
  canSteer,
  members,
  missionAgents,
  missionNo,
  missionRoute,
  missionStatus,
  orderedMissions,
  roleName,
} from '../select'
import { Composer } from '../shared/composer'
import { DecisionBanner } from '../shared/decision'
import { agentMentions, commandsFor, missionHarnesses } from '../shared/harness'
import { ArchivedBanner, MissionActions } from '../shared/missionActions'
import { SideChat, sendFromComposer } from '../shared/sideChat'
import { latestPerAgent, MessageItem, messagesOf } from '../shared/thread'
import { useWorkMode, WorkModeToggles, workModeTag } from '../shared/workMode'
import { AppHeader, NewMissionButton, Page, ShareButton } from '../shell/AppHeader'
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
  const [asideWidth, asideHandle] = useResizable({
    storageKey: 'astra.size.thread.aside',
    initial: 240,
    min: 200,
    max: 520,
    axis: 'x',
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll to the newest message whenever one arrives
  useEffect(() => {
    listEnd.current?.scrollIntoView?.({ block: 'end' })
  }, [messages.length])

  if (!mission) return <MissionNotFound />
  const agents = missionAgents(s, missionId)
  const people = members(s, missionId)
  const latest = latestPerAgent(messages)
  const mayWrite = canSteer(s, s.me, missionId)
  const settled = mission.status === 'merged' || mission.archivedAt !== null
  const shared = missionWorkMode(s, missionId)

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
      // With the side chat open, the thread and the side chat scroll on their own so both composers stay in view.
      className={ui.sideOpen ? 'h-dvh' : undefined}
      header={
        <AppHeader
          repoSelect
          nav="thread"
          people={people.map((p) => p.person)}
          actions={
            <>
              <MissionActions missionId={missionId} />
              <ShareButton missionId={missionId} />
              <NewMissionButton />
            </>
          }
        />
      }
    >
      <div className={cx('flex grow', ui.sideOpen ? 'min-h-0' : 'flex-wrap')}>
        <aside
          style={{ flexBasis: asideWidth }}
          className={cx(
            'relative box-border flex flex-[1_1_240px] flex-col gap-8 border-r border-line bg-surface-alt px-3 py-6',
            ui.sideOpen && 'overflow-y-auto',
          )}
        >
          <ResizeHandle {...asideHandle} label="Resize sidebar" />
          <section className="flex flex-col gap-2">
            <Eyebrow as="h2" className="px-3">
              Missions
            </Eyebrow>
            {orderedMissions(s).map((m) => {
              const st = missionStatus[m.status]
              const current = m.id === missionId
              return (
                <Link
                  key={m.id}
                  to={current ? '/missions/$missionId' : missionRoute(s, m)}
                  params={{ missionId: m.id }}
                  aria-current={current ? 'true' : undefined}
                  className={cx(
                    'flex flex-col gap-0.5 px-3 py-2.5 text-ink no-underline',
                    current && 'bg-signal-soft',
                  )}
                >
                  <span>{m.title}</span>
                  <SpecStatus tone={st.tone}>
                    {missionNo(m)} · {st.label}
                  </SpecStatus>
                </Link>
              )
            })}
          </section>
          <section className="flex flex-col gap-2">
            <Eyebrow as="h2" className="px-3">
              Agents
            </Eyebrow>
            <ul className="m-0 list-none p-0">
              {agents.map((ma) => {
                const st = agentStatus[ma.status]
                // Live activity while it works; otherwise why it stopped ("interrupted", "error: …").
                const now = ma.status === 'working' ? ma.latest[ma.latest.length - 1] : undefined
                const detail = now ? `${now.verb} ${now.target}` : ma.statusDetail
                return (
                  <li key={ma.id} className="flex items-center gap-3 px-3 py-2">
                    <span className="flex min-w-0 grow flex-col">
                      <span>{roleName[ma.role]}</span>
                      <Spec>
                        {agentOf(s, ma)?.name}
                        {workModeTag(workModeOf(ma)) ? ` · ${workModeTag(workModeOf(ma))}` : null}
                      </Spec>
                      {detail ? (
                        <Data
                          title={detail}
                          className={cx(
                            'truncate',
                            detail.startsWith('error') ? 'text-danger' : 'text-ink-muted',
                          )}
                        >
                          {detail}
                        </Data>
                      ) : null}
                    </span>
                    <Status tone={st.tone}>{st.label}</Status>
                  </li>
                )
              })}
            </ul>
            <Link to="/setup/agents" className={cx(inlineLinkClass, 'px-3 py-2')}>
              + Connect an agent
            </Link>
          </section>
        </aside>

        <main
          className={cx('flex min-w-0 flex-[999_1_560px] flex-col', ui.sideOpen && 'min-h-0 overflow-y-auto')}
        >
          <ArchivedBanner missionId={missionId} />
          <DecisionBanner missionId={missionId} />
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4 border-b border-line px-8 py-6">
            <div className="flex flex-col gap-2">
              <Eyebrow>Mission {missionNo(mission)}</Eyebrow>
              <h1 className="m-0 text-title">{mission.title}</h1>
              <Data className="text-ink-muted">
                {mission.branch} · {agents.length} agents · {people.length} people
                {shared && shared !== 'build' ? ` · ${workModeTag(shared)?.toLowerCase()}` : null}
              </Data>
            </div>
            <div className="flex items-center gap-4">
              {mission.stats ? (
                <Data className="text-ink-muted">{formatDiffStats(mission.stats, 'files changed')}</Data>
              ) : null}
              <button
                type="button"
                aria-pressed={showOutput}
                title="Agents' command output is folded; open one to examine it, or show them all"
                onClick={toggleOutput}
                className={buttonClass('text', 'sm', showOutput ? 'text-ink' : 'text-ink-muted')}
              >
                {showOutput ? 'FOLD OUTPUT' : 'SHOW OUTPUT'}
              </button>
              <button
                type="button"
                className={buttonClass('text', 'sm', ui.sideOpen ? 'text-ink' : 'text-ink-muted')}
                aria-pressed={ui.sideOpen}
                title="Ask questions beside the thread without interrupting the agents"
                onClick={() => ui.setSideOpen(!ui.sideOpen)}
              >
                SIDE CHAT
              </button>
            </div>
          </div>

          <ol aria-label="Thread" className="m-0 max-w-[880px] grow list-none px-8 py-0">
            {messages.map((m, i) => (
              <MessageItem
                key={m.id}
                message={m}
                showStatus={latest.has(m.id)}
                last={i === messages.length - 1}
                outputOpen={showOutput}
              />
            ))}
            <div ref={listEnd} />
          </ol>

          <form
            className={cx(
              'flex flex-wrap items-center gap-3 border-t border-line px-8 pt-4 pb-6',
              ui.sideOpen && 'sticky bottom-0 z-10 bg-surface',
            )}
            onSubmit={(e) => {
              e.preventDefault()
              void send()
            }}
          >
            <label htmlFor="thread-to" className="text-kicker uppercase text-ink-muted">
              To
            </label>
            <Select id="thread-to" value={to} onChange={(e) => setTo(e.target.value)} disabled={!mayWrite}>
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
            <Composer
              label="Message"
              value={draft}
              onChange={setDraft}
              onSubmit={() => void send()}
              disabled={!mayWrite}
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
              className="flex-[1_1_320px]"
            />
            <Button type="submit" disabled={!mayWrite}>
              Send
            </Button>
            {sendError || work.error ? (
              <div role="alert" className="basis-full text-[13px]">
                <Status tone="danger">{sendError ?? work.error}</Status>
              </div>
            ) : null}
          </form>
        </main>
        {ui.sideOpen ? (
          <aside
            style={{ width: sideWidth }}
            className="relative box-border flex min-h-0 shrink-0 flex-col border-l border-line"
          >
            <ResizeHandle {...sideHandle} label="Resize side chat" />
            <SideChat missionId={missionId} onClose={() => ui.setSideOpen(false)} className="min-h-0 grow" />
          </aside>
        ) : null}
      </div>
    </Page>
  )
}
