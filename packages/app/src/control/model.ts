// What Mission Control's three views draw, worked out from the workspace: plain data, so tests can read it.

import type { Id, State, TaskColumn } from '@astra/client'
import type { Tone } from '@astra/ui'
import {
  agentOf,
  agentStatus,
  columnStatus,
  hhmm,
  missionAgentName,
  missionAgents,
  missionNo,
  orderedMissions,
  personName,
  roleName,
} from '../select'
import { messagesOf } from '../shared/thread'
import { missionLine } from '../shell/Sidebar'

/** How near a mission is to you on the radar: it needs you, it is working, or nothing in it is running. */
export type Ring = 'needsYou' | 'working' | 'quiet'
export const RINGS: readonly Ring[] = ['needsYou', 'working', 'quiet']
export const ringStatus: Record<Ring, { tone: Tone; label: string }> = {
  needsYou: { tone: 'needsYou', label: 'Need you' },
  working: { tone: 'working', label: 'Working' },
  quiet: { tone: 'idle', label: 'Not running' },
}
/** How many missions a ring has room for, with a mouse and with a finger; the rest are counted. */
const RING_ROOM: Record<Ring, number> = { needsYou: 6, working: 10, quiet: 12 }
const TOUCH_ROOM: Record<Ring, number> = { needsYou: 4, working: 6, quiet: 8 }

export interface Blip {
  missionId: Id
  no: string
  title: string
  tone: Tone
  /** What it is doing, in a few words. */
  words: string
  agents: { id: Id; name: string; tone: Tone; word: string }[]
  ring: Ring
}

export interface RadarData {
  rings: Record<Ring, { blips: Blip[]; total: number }>
}

/** Every mission that is not archived, by how much it wants from you. */
export function radarOf(s: State, touch = false): RadarData {
  const room = touch ? TOUCH_ROOM : RING_ROOM
  const rings: RadarData['rings'] = {
    needsYou: { blips: [], total: 0 },
    working: { blips: [], total: 0 },
    quiet: { blips: [], total: 0 },
  }
  for (const m of orderedMissions(s)) {
    const line = missionLine(s, m)
    const ring: Ring = line.tone === 'needsYou' ? 'needsYou' : line.tone === 'working' ? 'working' : 'quiet'
    const at = rings[ring]
    at.total += 1
    if (at.blips.length >= room[ring]) continue
    at.blips.push({
      missionId: m.id,
      no: missionNo(m),
      title: m.title,
      tone: line.tone,
      words: line.words,
      agents: missionAgents(s, m.id).map((ma) => ({
        id: ma.id,
        name: missionAgentName(s, ma),
        tone: agentStatus[ma.status].tone,
        word: agentStatus[ma.status].label,
      })),
      ring,
    })
  }
  return { rings }
}

export type EventKind = 'person' | 'agent' | 'asked' | 'merged'
export interface ControlEvent {
  key: string
  missionId: Id
  at: string
  kind: EventKind
  /** A request nobody has answered yet. */
  open: boolean
  /** "Tester · I need to run migration 0042…" */
  text: string
}
export interface Lane {
  missionId: Id
  no: string
  title: string
  tone: Tone
  /** The time of its last event. */
  last: string
}
export interface ActivityData {
  /** The most recently active missions, newest first. */
  lanes: Lane[]
  /** Their latest events, oldest first. */
  events: ControlEvent[]
}

const MAX_LANES = 6
const MAX_EVENTS = 24
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 160)

/** The latest things said, asked and merged, across missions, in the order they happened. */
export function activityOf(s: State): ActivityData {
  const events: ControlEvent[] = []
  for (const m of orderedMissions(s)) {
    for (const msg of messagesOf(s, m.id)) {
      const approval = msg.approvalId ? s.approvals[msg.approvalId] : undefined
      const ma = msg.author.type === 'agent' ? s.missionAgents[msg.author.missionAgentId] : undefined
      const who =
        msg.author.type === 'person'
          ? personName(s, msg.author.personId)
          : ma
            ? missionAgentName(s, ma)
            : 'Agent'
      events.push({
        key: msg.id,
        missionId: m.id,
        at: msg.at,
        kind: approval ? 'asked' : msg.author.type,
        open: approval?.state === 'pending',
        text: `${who} · ${oneLine(msg.body)}`,
      })
    }
    const merge = s.merges[m.id]
    if (merge)
      events.push({
        key: `merge-${m.id}`,
        missionId: m.id,
        at: merge.at,
        kind: 'merged',
        open: false,
        text: `Merged into ${merge.into} by ${personName(s, merge.approvedBy)}`,
      })
  }
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.key.localeCompare(b.key)))
  const last = new Map<Id, string>()
  for (const e of events) last.set(e.missionId, e.at)
  const lanes = [...last]
    .sort((a, b) => (a[1] < b[1] ? 1 : -1))
    .slice(0, MAX_LANES)
    .flatMap(([id, at]): Lane[] => {
      const m = s.missions[id]
      return m
        ? [{ missionId: id, no: missionNo(m), title: m.title, tone: missionLine(s, m).tone, last: at }]
        : []
    })
  const recent = new Set(lanes.map((l) => l.missionId))
  const shown = events.filter((e) => recent.has(e.missionId)).slice(-MAX_EVENTS)
  // A lane whose events are all older than the ones shown would be empty.
  const drawn = new Set(shown.map((e) => e.missionId))
  return { lanes: lanes.filter((l) => drawn.has(l.missionId)), events: shown }
}

export interface Ticket {
  id: Id
  missionId: Id
  no: string
  /** "Run the integration tests · Tester · LangGraph" */
  text: string
}
export interface TicketColumn {
  column: TaskColumn
  tone: Tone
  label: string
  tickets: Ticket[]
  total: number
}

const COLUMNS: readonly TaskColumn[] = ['queued', 'working', 'needsYou', 'done']
const COLUMN_ROOM = 15

/** Every ticket of the missions that are not archived, by where it stands; the newest missions' first. */
export function ticketsOf(s: State): TicketColumn[] {
  const tasks = Object.values(s.tasks)
    .filter((t) => s.missions[t.missionId] && !s.missions[t.missionId]?.archivedAt)
    .sort(
      (a, b) =>
        (s.missions[b.missionId]?.number ?? 0) - (s.missions[a.missionId]?.number ?? 0) ||
        a.order - b.order ||
        a.id.localeCompare(b.id),
    )
  return COLUMNS.map((column) => {
    const all = tasks.filter((t) => t.column === column)
    return {
      column,
      ...columnStatus[column],
      total: all.length,
      tickets: all.slice(0, COLUMN_ROOM).map((t) => {
        const m = s.missions[t.missionId]
        const ma = t.missionAgentId ? s.missionAgents[t.missionAgentId] : undefined
        return {
          id: t.id,
          missionId: t.missionId,
          no: m ? missionNo(m) : '',
          text: [t.title, ma ? roleName[ma.role] : null, agentOf(s, ma)?.name].filter(Boolean).join(' · '),
        }
      }),
    }
  })
}

/** "09:21" today, "21 Nov 09:21" before that. */
export function eventTime(iso: string, now = new Date()): string {
  const d = new Date(iso)
  if (d.toDateString() === now.toDateString()) return hhmm(iso)
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${hhmm(iso)}`
}

/** What a run of events covers: "09:21 → 14:02" within a day, "20 Nov → 21 Nov" across days. */
export function eventSpan(from: string, to: string): string {
  const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
  if (day(from) !== day(to)) return `${day(from)} → ${day(to)}`
  return from === to ? eventTime(from) : `${eventTime(from)} → ${hhmm(to)}`
}

/** How long ago, in one unit: "3m", "2h", "5d". */
export function ago(iso: string, now = Date.now()): string {
  const min = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000))
  if (min < 1) return 'now'
  if (min < 60) return `${min}m`
  if (min < 48 * 60) return `${Math.floor(min / 60)}h`
  return `${Math.floor(min / (24 * 60))}d`
}
