// Mission Control: the conversation a person has with the commander, the built-in Astra Agent, about how every
// mission stands. It is carried by messages and `sendMessage` under a reserved mission id (PROTOCOL.md, "Mission
// Control"), so clients and nodes from before it are unaffected.

import { ulid } from './hlc'
import { DEFAULT_NODE } from './nodes'
import type { AstraClient, CommandOutcome } from './store'
import type { Id, Message, State } from './types'

/**
 * How long a question waits for its runner node to pick it up before it is considered not picked up. The node
 * answers a command at once when it is running; this only bounds how long a client that never got an answer
 * keeps waiting on one.
 */
export const COMMAND_ACK_MS = 20_000

/** The `missionId` of the messages of Mission Control. It names no mission. */
export const MISSION_CONTROL = 'mission-control'
/** The author (`missionAgentId`) of the commander's answers. No mission agent has this id. */
export const COMMANDER = 'commander'

const byTime = (a: Message, b: Message) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id.localeCompare(b.id))

/** One conversation with the commander, oldest first. */
export function commanderMessages(s: Pick<State, 'messages'>, thread: Id | null): Message[] {
  if (!thread) return []
  return Object.values(s.messages)
    .filter((m) => m.missionId === MISSION_CONTROL && m.side === thread)
    .sort(byTime)
}

/** The conversation `personId` last asked something in; null before their first question. */
export function latestCommanderThread(s: Pick<State, 'messages'>, personId: Id): Id | null {
  let latest: Message | null = null
  for (const m of Object.values(s.messages)) {
    if (m.missionId !== MISSION_CONTROL || m.author.type !== 'person' || m.author.personId !== personId)
      continue
    if (!latest || byTime(latest, m) < 0) latest = m
  }
  return latest?.side ?? null
}

/**
 * The runner node whose commander answers this person: this computer's, else the one of theirs that started last.
 * Never a teammate's (it would spend their key or credit, and refuses). Null when nobody's node is theirs.
 */
export function commanderNode(state: State, localNodeId: Id | null): Id | null {
  if (localNodeId && state.nodes[localNodeId]?.ownerId === state.me) return localNodeId
  const nodes = Object.values(state.nodes)
  const mine = nodes
    .filter((n) => n.ownerId === state.me)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id))
  if (mine[0]) return mine[0].id
  // A computer nobody owns (`astrad` run as nobody in particular), or a workspace no node has announced itself in.
  const unowned = nodes.find((n) => n.ownerId === n.id)
  return unowned?.id ?? (nodes.length === 0 ? DEFAULT_NODE : null)
}

export interface CommanderAsk {
  /** The conversation the question went to; null when it was not sent. */
  thread: Id | null
  /** The node's answer to the command; null when it has not picked the question up yet. */
  outcome: CommandOutcome | null
}

/**
 * Asks the commander a question, in `thread` or a new conversation. `about` is the mission the person has selected.
 * The answer arrives as a message in the same conversation.
 */
export async function askCommander(
  client: AstraClient,
  question: string,
  { thread = null, about = null }: { thread?: Id | null; about?: Id | null } = {},
): Promise<CommanderAsk> {
  const body = question.trim()
  if (!body) return { thread, outcome: null }
  const state = client.getState()
  const node = commanderNode(state, client.nodeId)
  if (!node)
    return {
      thread,
      outcome: {
        ok: false,
        error: 'The commander runs on your own computer. Open the Astra desktop app there to ask it.',
      },
    }
  const side = thread ?? `side-${ulid().toLowerCase()}`
  const ops = await client.submit([
    {
      type: 'put',
      entity: {
        kind: 'message',
        id: `msg-${ulid().toLowerCase()}`,
        missionId: MISSION_CONTROL,
        author: { type: 'person', personId: state.me },
        steering: null,
        to: about,
        body,
        plan: [],
        log: [],
        approvalId: null,
        side,
        at: new Date().toISOString(),
      },
    },
    {
      type: 'command',
      node,
      command: { type: 'sendMessage', missionId: MISSION_CONTROL, to: about, body, side },
    },
  ])
  const command = ops.find((o) => o.body.type === 'command')
  const outcome = command ? await client.commandResult(command.id, COMMAND_ACK_MS) : null
  // A node from before Mission Control takes the reserved id for a mission it does not know.
  if (outcome?.error?.includes(`mission ${MISSION_CONTROL}`))
    return {
      thread: side,
      outcome: {
        ok: false,
        error: `Update Astra on ${state.nodes[node]?.name ?? 'your computer'} to use Mission Control.`,
      },
    }
  return { thread: side, outcome }
}

/** The numbers of the missions a text names, written `#014`, in the order it names them. */
export function missionsNamed(s: Pick<State, 'missions'>, text: string): Id[] {
  const out: Id[] = []
  for (const [, digits] of text.matchAll(/#(\d+)/g)) {
    const m = Object.values(s.missions).find((x) => x.number === Number(digits))
    if (m && !out.includes(m.id)) out.push(m.id)
  }
  return out
}

const no = (n: number) => `#${String(n).padStart(3, '0')}`

/** The demo node's commander: a report read straight from the state, where a runner node asks Astra Agent. */
export function demoCommanderAnswer(s: State, question: string, about: Id | null): string {
  const named = missionsNamed(s, question)
  const focus = named.length > 0 ? named : about && s.missions[about] ? [about] : []
  const open = Object.values(s.missions)
    .filter((m) => !m.archivedAt && m.status !== 'done' && m.status !== 'merged')
    .sort((a, b) => b.number - a.number)
  const pending = (id: Id) =>
    Object.values(s.approvals).filter((a) => a.missionId === id && a.state === 'pending')
  const missions = focus.length > 0 ? focus.flatMap((id) => s.missions[id] ?? []) : open
  const lines = missions.map((m) => {
    const parts = pending(m.id).map((a) => `waits for you: ${a.prompt}`)
    const results = Object.values(s.results).filter((r) => r.missionId === m.id)
    if (m.status === 'needsYou' && results.length > 0)
      parts.push(`has ${results.length} results to pick from`)
    const working = Object.values(s.missionAgents).filter(
      (a) => a.missionId === m.id && a.enabled && a.status === 'working',
    )
    for (const a of working) parts.push(`${a.role} is on "${a.task ?? 'its task'}"`)
    if (focus.length > 0)
      for (const t of Object.values(s.tasks))
        if (t.missionId === m.id && t.column === 'queued') parts.push(`still to do: ${t.title}`)
    if (parts.length === 0) parts.push(m.status === 'merged' ? 'is merged' : `is ${m.status}`)
    return `- **${no(m.number)} ${m.title}**: ${parts.join('; ')}`
  })
  return [
    lines.length > 0 ? lines.join('\n') : 'Nothing is under way.',
    '',
    '_The demo reads this from the workspace; on your computer Astra Agent answers._',
  ].join('\n')
}
