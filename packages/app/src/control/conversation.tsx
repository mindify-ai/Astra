// The conversation with the commander: the built-in Astra Agent, which reads how every mission stands and answers.
// It only reads. What you do about an answer happens on the missions it names.

import {
  askCommander,
  commanderMessages,
  type Id,
  latestCommanderThread,
  type Message,
  missionsNamed,
  newSideThreadId,
} from '@astra/client'
import { Avatar, buttonClass, cx, LogoMark, Markdown, Spec, Status } from '@astra/ui'
import { useEffect, useState } from 'react'
import { useAstraState, useClient } from '../context'
import { hhmm, missionNo, personName } from '../select'
import type { ViewProps } from './views'

/** A runner node gives an answer three minutes; after this long, none is coming. */
const ANSWER_WITHIN = 4 * 60_000

export interface Commander {
  messages: Message[]
  /** The commander is working on the last question. */
  answering: boolean
  /** Why the last question has no answer, when it will not get one; or that it is still on its way. */
  notice: { tone: 'danger' | 'needsYou'; text: string } | null
  ask: (question: string, about: Id | null) => void
  /** Asks the last question again. */
  again: () => void
  /** Starts a new conversation; the old one stays in the workspace. */
  startOver: () => void
}

/** One conversation with the commander: the one you last asked something in, until you start another. */
export function useCommander(): Commander {
  const s = useAstraState()
  const client = useClient()
  // Undefined until something is asked here: show the latest. Null is a new conversation.
  const [chosen, setChosen] = useState<Id | null | undefined>(undefined)
  const [sent, setSent] = useState<{ thread: Id | null; ok: boolean; text: string } | null>(null)
  const thread = chosen === undefined ? latestCommanderThread(s, s.me) : chosen
  const messages = commanderMessages(s, thread)
  const last = messages[messages.length - 1]
  const open = last?.author.type === 'person' ? last : null
  const problem = open && sent && sent.thread === thread ? sent : null

  // Look again when the time for an answer has passed.
  const [, tick] = useState(0)
  const openAt = open?.at ?? null
  useEffect(() => {
    if (!openAt) return
    const left = Date.parse(openAt) + ANSWER_WITHIN - Date.now()
    if (left <= 0) return
    const timer = setTimeout(() => tick((n) => n + 1), left + 50)
    return () => clearTimeout(timer)
  }, [openAt])
  const late = open !== null && Date.now() - Date.parse(open.at) >= ANSWER_WITHIN

  const ask = (question: string, about: Id | null) => {
    if (!question.trim()) return
    const to = thread ?? newSideThreadId()
    setChosen(to)
    setSent(null)
    void askCommander(client, question, { thread: to, about }).then(
      ({ outcome }) => {
        if (!outcome)
          setSent({
            thread: to,
            ok: true,
            text: 'Your computer has not picked this up yet. It answers when it is online.',
          })
        else if (!outcome.ok)
          setSent({ thread: to, ok: false, text: outcome.error ?? 'The question was not delivered.' })
      },
      (e: unknown) =>
        setSent({
          thread: to,
          ok: false,
          text: e instanceof Error ? e.message : 'The question was not sent.',
        }),
    )
  }

  // A question that never left (no computer of yours to ask) has no message to stand under.
  const unsent = !open && sent && !sent.ok && sent.thread === thread ? sent : null
  const failed = problem && !problem.ok ? problem : unsent
  return {
    messages,
    answering: open !== null && !late && !failed && !problem,
    notice: failed
      ? { tone: 'danger', text: failed.text }
      : late
        ? { tone: 'danger', text: 'No answer arrived.' }
        : problem
          ? { tone: 'needsYou', text: problem.text }
          : null,
    ask,
    again: () => (open ? ask(open.body, open.to) : undefined),
    startOver: () => {
      setChosen(null)
      setSent(null)
    },
  }
}

/** The missions an answer names, to point at and choose in the views. */
function Named({
  ids,
  selected,
  onSelect,
  onPoint,
  touch,
}: { ids: Id[] } & Pick<ViewProps, 'selected' | 'onSelect' | 'onPoint' | 'touch'>) {
  const s = useAstraState()
  return (
    <ul aria-label="Missions in this answer" className="m-0 mt-2 flex list-none flex-wrap gap-2 p-0">
      {ids.map((id) => {
        const m = s.missions[id]
        if (!m || m.archivedAt) return null
        // Pointing here lights the mission in every view, under no view in particular.
        const point = () => onPoint({ view: null, missionId: id, text: '' })
        return (
          <li key={id} className="min-w-0">
            <button
              type="button"
              aria-pressed={selected === id}
              onClick={() => onSelect(selected === id ? null : id)}
              onMouseEnter={point}
              onMouseLeave={() => onPoint(null)}
              onFocus={point}
              onBlur={() => onPoint(null)}
              className={cx(
                'flex max-w-full cursor-pointer items-center gap-2 border bg-transparent px-2 text-[13px] text-ink hover:bg-surface-raised',
                touch ? 'h-11' : 'h-7',
                selected === id ? 'border-signal' : 'border-line-strong',
              )}
            >
              <span className="font-mono text-[11px]">{missionNo(m)}</span>
              <span className="truncate">{m.title}</span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export function Conversation({
  commander,
  touch,
  ...views
}: { commander: Commander } & Pick<ViewProps, 'selected' | 'onSelect' | 'onPoint' | 'touch'>) {
  const s = useAstraState()
  const { messages, answering, notice, again } = commander
  const lastIsMine = messages[messages.length - 1]?.author.type === 'person'
  return (
    <>
      <ol aria-label="Conversation with the commander" aria-live="polite" className="m-0 list-none p-0">
        {messages.map((m) => {
          const person = m.author.type === 'person' ? s.people[m.author.personId] : null
          const about = m.to ? s.missions[m.to] : undefined
          const named = person ? [] : missionsNamed(s, m.body)
          const using = m.log.find((l) => l.verb === 'using')?.target
          return (
            <li key={m.id} className="flex gap-4 border-b border-line-subtle py-4 last:border-b-0">
              {m.author.type === 'person' ? (
                <Avatar initials={person?.initials ?? '?'} />
              ) : (
                <span
                  aria-hidden="true"
                  className="box-border inline-flex size-7 shrink-0 items-center justify-center border border-line-strong"
                >
                  <LogoMark size={13} />
                </span>
              )}
              <div className="flex min-w-0 grow flex-col gap-1">
                <div className="flex flex-wrap items-baseline gap-2">
                  <b className="font-semibold">
                    {m.author.type === 'person' ? personName(s, m.author.personId) : 'Commander'}
                  </b>
                  <Spec>
                    {[
                      m.author.type === 'person' ? null : 'Astra Agent',
                      using,
                      about ? `About ${missionNo(about)}` : null,
                      hhmm(m.at),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Spec>
                </div>
                <Markdown>{m.body}</Markdown>
                {named.length > 0 ? <Named ids={named} touch={touch} {...views} /> : null}
              </div>
            </li>
          )
        })}
      </ol>
      {answering ? (
        <div role="status" className="py-3">
          <Status tone="working">Reading your missions</Status>
        </div>
      ) : null}
      {notice ? (
        <div role="alert" className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3 text-[13px]">
          <Status tone={notice.tone}>{notice.text}</Status>
          {lastIsMine && notice.tone === 'danger' ? (
            <button
              type="button"
              className={buttonClass('outline', touch ? 'touchSm' : 'sm')}
              onClick={again}
            >
              Ask again
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
