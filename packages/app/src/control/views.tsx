// Mission Control's three views of the same missions: how near each is to you (Radar), what happened last (Activity)
// and where every ticket stands (Tickets). Pointing at a mission in one lights it in all three; choosing it asks the
// commander about it. Each view is one tab stop: the arrow keys move between its marks.

import type { Id } from '@astra/client'
import { Avatar, CheckIcon, cx, Dot, Eyebrow, Spec, Status, type Tone } from '@astra/ui'
import { type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from 'react'
import { useAstraState } from '../context'
import {
  activityOf,
  ago,
  type Blip,
  type ControlEvent,
  type EventKind,
  eventSpan,
  eventTime,
  RINGS,
  type Ring,
  radarOf,
  ringStatus,
  ticketsOf,
} from './model'

export type ViewId = 'radar' | 'activity' | 'tickets'
export const VIEWS: readonly { value: ViewId; label: string }[] = [
  { value: 'radar', label: 'Radar' },
  { value: 'activity', label: 'Activity' },
  { value: 'tickets', label: 'Tickets' },
]

export interface Pointed {
  /** The view the mark is in; null when it is a mission named in the conversation. */
  view: ViewId | null
  missionId: Id
  /** What the mark is, for the line under its view. */
  text: string
}

export interface ViewProps {
  selected: Id | null
  onSelect: (missionId: Id | null) => void
  pointed: Pointed | null
  onPoint: (pointed: Pointed | null) => void
  /** Bigger targets for fingers. */
  touch?: boolean
  className?: string
}

const toneBorder: Record<Tone, string> = {
  working: 'border-signal',
  success: 'border-success',
  needsYou: 'border-warning',
  idle: 'border-line-strong',
  danger: 'border-danger',
}

/** The frame of a view: its name, the picture, and a line that says what you are pointing at (else a summary). */
function View({
  id,
  title,
  note,
  summary,
  pointed,
  touch,
  className,
  children,
}: {
  id: ViewId
  title: string
  note: string
  summary: ReactNode
  pointed: Pointed | null
  touch?: boolean
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLElement>(null)
  const onKeyDown = (e: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
    if (!step) return
    const marks = [...(ref.current?.querySelectorAll<HTMLElement>('[data-mark]') ?? [])]
    const at = marks.indexOf(document.activeElement as HTMLElement)
    if (at < 0) return
    e.preventDefault()
    marks[(at + step + marks.length) % marks.length]?.focus()
  }
  return (
    <section
      ref={ref}
      aria-label={title}
      onKeyDown={onKeyDown}
      className={cx('flex min-h-0 min-w-0 flex-col', className)}
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-3 px-4">
        {/* On a phone the tab above already says which view this is. */}
        <Eyebrow as="h2" className={touch ? 'sr-only' : undefined}>
          {title}
        </Eyebrow>
        <Spec className="truncate">{note}</Spec>
      </div>
      <div className="relative min-h-0 grow px-4">{children}</div>
      <div className="flex h-9 shrink-0 items-center gap-4 overflow-hidden px-4 text-[13px] whitespace-nowrap">
        {pointed?.view === id ? <span className="truncate">{pointed.text}</span> : summary}
      </div>
    </section>
  )
}

/** One tab stop for a view's marks: the one last focused, else the first. */
function useRoving(keys: string[]) {
  const [last, setLast] = useState<string | null>(null)
  const current = last && keys.includes(last) ? last : keys[0]
  return { tabIndex: (key: string) => (key === current ? 0 : -1), focused: setLast }
}

function Mark({
  view,
  id,
  missionId,
  text,
  roving,
  className,
  style,
  children,
  selected,
  onSelect,
  pointed,
  onPoint,
}: ViewProps & {
  view: ViewId
  id: string
  missionId: Id
  text: string
  roving: ReturnType<typeof useRoving>
  style?: React.CSSProperties
  children: ReactNode
}) {
  // What is lit: the mission pointed at in any view, else the chosen one.
  const lit = pointed?.missionId ?? selected
  const point = () => onPoint({ view, missionId, text })
  return (
    <button
      type="button"
      data-mark={missionId}
      aria-label={text}
      aria-pressed={selected === missionId}
      tabIndex={roving.tabIndex(id)}
      onClick={() => onSelect(selected === missionId ? null : missionId)}
      onMouseEnter={point}
      onMouseLeave={() => onPoint(null)}
      onFocus={() => {
        roving.focused(id)
        point()
      }}
      onBlur={() => onPoint(null)}
      style={style}
      className={cx(
        'cursor-pointer p-0 text-ink transition-[opacity,left,top,background-color] duration-200',
        lit !== null && lit !== missionId && 'opacity-35',
        className,
      )}
    >
      {children}
    </button>
  )
}

// ── Radar ──────────────────────────────────────────────────────────────────

/** Each ring's half width and height in percent of the picture, and where its first mission sits (degrees). */
const ringShape: Record<Ring, { rx: number; ry: number; from: number }> = {
  needsYou: { rx: 17, ry: 17, from: -20 },
  working: { rx: 31, ry: 30, from: 145 },
  quiet: { rx: 44, ry: 43, from: 35 },
}

const blipText = (b: Blip) =>
  [`${b.no} ${b.title}`, b.words, ...b.agents.map((a) => `${a.name}: ${a.word.toLowerCase()}`)].join(' · ')

export function Radar(props: ViewProps) {
  const s = useAstraState()
  const { rings } = useMemo(() => radarOf(s, props.touch), [s, props.touch])
  const blips = RINGS.flatMap((r) => rings[r].blips)
  const hidden = RINGS.reduce((n, r) => n + rings[r].total, 0) - blips.length
  const roving = useRoving(blips.map((b) => b.missionId))
  const me = s.people[s.me]
  return (
    <View
      id="radar"
      title="Radar"
      note={hidden > 0 ? `${hidden} more on the board` : 'Closer needs you more'}
      pointed={props.pointed}
      touch={props.touch}
      className={props.className}
      summary={RINGS.map((r) => (
        <Status key={r} tone={ringStatus[r].tone}>
          {rings[r].total} {ringStatus[r].label.toLowerCase()}
        </Status>
      ))}
    >
      <div className="relative mx-auto h-full max-w-[460px]">
        <svg
          aria-hidden="true"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 size-full"
        >
          {rings.working.total > 0 ? (
            <g className="astra-orbit fill-signal">
              <ellipse cx="50" cy="50" rx="44" ry="43" fill="none" />
              <path d="M50 50 94 50A44 43 0 0 0 84 22.5Z" opacity="0.1" />
            </g>
          ) : null}
          {RINGS.map((r) => (
            <ellipse
              key={r}
              cx="50"
              cy="50"
              rx={ringShape[r].rx}
              ry={ringShape[r].ry}
              fill="none"
              vectorEffect="non-scaling-stroke"
              className="stroke-line"
            />
          ))}
        </svg>
        <span className="absolute top-1/2 left-1/2 -translate-1/2">
          <Avatar initials={me?.initials ?? 'YOU'} size={24} />
        </span>
        {RINGS.flatMap((r) =>
          rings[r].blips.map((b, i) => {
            const { rx, ry, from } = ringShape[r]
            const angle = ((from + (360 / rings[r].blips.length) * i) * Math.PI) / 180
            return (
              <Mark
                key={b.missionId}
                {...props}
                view="radar"
                id={b.missionId}
                missionId={b.missionId}
                text={blipText(b)}
                roving={roving}
                style={{ left: `${50 + rx * Math.cos(angle)}%`, top: `${50 + ry * Math.sin(angle)}%` }}
                // The target is a finger's size on a phone; what is drawn stays small, so rings do not cover each other.
                className={cx(
                  'group absolute flex -translate-1/2 items-center justify-center border-0 bg-transparent',
                  props.touch && 'h-11 min-w-11',
                )}
              >
                <span
                  className={cx(
                    'flex h-7 min-w-10 flex-col items-center justify-center gap-0.5 border px-1 group-hover:bg-surface-raised',
                    props.selected === b.missionId ? 'bg-surface-raised' : 'bg-surface',
                    toneBorder[b.tone],
                  )}
                >
                  <span className="font-mono text-[11px] leading-3">{b.no}</span>
                  <span className="flex gap-0.5">
                    {b.agents.map((a) => (
                      <Dot key={a.id} tone={a.tone} className="size-1!" />
                    ))}
                  </span>
                </span>
              </Mark>
            )
          }),
        )}
      </div>
    </View>
  )
}

// ── Activity ───────────────────────────────────────────────────────────────

const eventWord: Record<EventKind, string> = {
  person: 'Person',
  agent: 'Agent',
  asked: 'Request',
  merged: 'Merge',
}

/** Who did it, by shape: people are filled squares and agents outlined ones, as everywhere in Astra. */
function EventShape({ kind, open }: { kind: EventKind; open?: boolean }) {
  if (kind === 'merged') return <CheckIcon size={12} className="text-success" strokeWidth={3} />
  return (
    <span
      aria-hidden="true"
      className={cx(
        'box-border inline-block size-2.5 shrink-0 border',
        kind === 'person' && 'border-ink bg-ink',
        kind === 'agent' && 'border-ink-muted',
        kind === 'asked' && 'rotate-45 border-warning',
        kind === 'asked' && open && 'bg-warning',
      )}
    />
  )
}

const eventText = (e: ControlEvent) => `${eventTime(e.at)} · ${e.text}`

export function Activity(props: ViewProps) {
  const s = useAstraState()
  const { lanes, events } = useMemo(() => activityOf(s), [s])
  const roving = useRoving(events.map((e) => e.key))
  const lit = props.pointed?.missionId ?? props.selected
  const first = events[0]
  const lastEvent = events[events.length - 1]
  // Evenly spaced, in order: a burst of messages stays as readable as a quiet night.
  const x = (i: number) => (events.length < 2 ? 50 : (i / (events.length - 1)) * 100)
  return (
    <View
      id="activity"
      title="Activity"
      note={first && lastEvent ? `${eventSpan(first.at, lastEvent.at)}, in order` : ''}
      pointed={props.pointed}
      touch={props.touch}
      className={props.className}
      summary={
        events.length === 0 ? (
          <span className="text-ink-muted">Nothing has happened yet.</span>
        ) : (
          (['person', 'agent', 'asked', 'merged'] as const).map((k) => (
            <span key={k} className="inline-flex items-center gap-2 text-ink-muted">
              <EventShape kind={k} open />
              {eventWord[k]}
            </span>
          ))
        )
      }
    >
      <div className="flex h-full max-h-[264px] flex-col">
        {lanes.map((lane) => {
          const mine = events.flatMap((e, i) => (e.missionId === lane.missionId ? [{ e, i }] : []))
          const from = mine[0]?.i ?? 0
          const to = mine[mine.length - 1]?.i ?? 0
          return (
            <div
              key={lane.missionId}
              className={cx(
                'flex min-h-0 max-h-14 flex-[1_1_0] items-center gap-3 border-b border-line-subtle transition-opacity duration-200 last:border-b-0',
                lit !== null && lit !== lane.missionId && 'opacity-35',
              )}
            >
              <span className="flex w-11 shrink-0 items-center gap-1.5 font-mono text-[11px]">
                <Dot tone={lane.tone} />
                {lane.no}
              </span>
              <div className="relative h-full min-w-0 grow">
                <div className="absolute inset-x-2 inset-y-0">
                  <span
                    aria-hidden="true"
                    className="absolute top-1/2 h-px bg-line-strong"
                    style={{ left: `${x(from)}%`, width: `${x(to) - x(from)}%` }}
                  />
                  {mine.map(({ e, i }) => (
                    <Mark
                      key={e.key}
                      {...props}
                      view="activity"
                      id={e.key}
                      missionId={e.missionId}
                      text={`${lane.no} · ${eventText(e)}`}
                      roving={roving}
                      style={{ left: `${x(i)}%` }}
                      className="absolute top-0 flex h-full w-4 -translate-x-1/2 items-center justify-center border-0 bg-transparent opacity-100! hover:bg-surface-raised"
                    >
                      <span className="flex bg-surface p-px">
                        <EventShape kind={e.kind} open={e.open} />
                      </span>
                    </Mark>
                  ))}
                </div>
              </div>
              <Spec className="w-8 shrink-0 text-right" title="Since its last activity">
                {ago(lane.last)}
              </Spec>
            </div>
          )
        })}
      </div>
    </View>
  )
}

// ── Tickets ────────────────────────────────────────────────────────────────

export function Tickets(props: ViewProps) {
  const s = useAstraState()
  const columns = useMemo(() => ticketsOf(s), [s])
  const total = columns.reduce((n, c) => n + c.total, 0)
  const roving = useRoving(columns.flatMap((c) => c.tickets.map((t) => t.id)))
  return (
    <View
      id="tickets"
      title="Tickets"
      note={`${total} in all`}
      pointed={props.pointed}
      touch={props.touch}
      className={props.className}
      summary={
        <span className="truncate text-ink-muted">Each square is a ticket, by its mission's number.</span>
      }
    >
      <div className="grid h-full grid-cols-[repeat(4,minmax(max-content,1fr))] grid-rows-[minmax(0,1fr)]">
        {columns.map((c) => (
          <div
            key={c.column}
            className="flex min-h-0 flex-col gap-2 border-l border-line-subtle px-1.5 pt-1 first:border-l-0 first:pl-0 last:pr-0"
          >
            <span className="text-title tabular-nums">{c.total}</span>
            <Status tone={c.tone} className="gap-1.5! whitespace-nowrap">
              {c.label}
            </Status>
            {/* As wide as its label and its share of the row, never as wide as its tickets in one line. */}
            <div className="flex min-h-0 w-0 min-w-full flex-wrap content-start gap-1 overflow-y-auto pt-1">
              {c.tickets.map((t) => (
                <Mark
                  key={t.id}
                  {...props}
                  view="tickets"
                  id={t.id}
                  missionId={t.missionId}
                  text={`${t.no} · ${t.text} · ${c.label}`}
                  roving={roving}
                  className={cx(
                    'border bg-surface-raised font-mono text-[11px] hover:bg-surface-overlay',
                    props.touch ? 'h-11 w-11' : 'h-6 w-9',
                    toneBorder[c.tone],
                  )}
                >
                  {t.no}
                </Mark>
              ))}
              {c.total > c.tickets.length ? (
                <Spec className="py-1">+{c.total - c.tickets.length}</Spec>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </View>
  )
}
