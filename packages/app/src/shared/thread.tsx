import { type Approval, approve, type Message, runEvents, type State } from '@astra/client'
import {
  AgentGlyph,
  ArrowRightIcon,
  Avatar,
  Button,
  CheckIcon,
  cx,
  LogWell,
  Markdown,
  Spec,
  Status,
} from '@astra/ui'
import { useMemo } from 'react'
import { useAstraState, useClient } from '../context'
import { agentOf, agentStatus, canApprove, hhmm, personName, roleLetter, roleName } from '../select'

const byTime = (a: Message, b: Message) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id.localeCompare(b.id))

/** The mission's main thread, oldest first. Side-thread messages stay out of it. */
export function messagesOf(s: State, missionId: string): Message[] {
  return Object.values(s.messages)
    .filter((m) => m.missionId === missionId && !m.side)
    .sort(byTime)
}

/** One side thread's messages, oldest first. */
export function sideMessagesOf(s: State, missionId: string, side: string): Message[] {
  return Object.values(s.messages)
    .filter((m) => m.missionId === missionId && m.side === side)
    .sort(byTime)
}

export interface SideThread {
  id: string
  /** The question that opened it. */
  title: string
  count: number
  at: string
}

/** The mission's side threads, newest activity first. */
export function sideThreadsOf(s: State, missionId: string): SideThread[] {
  const threads = new Map<string, SideThread>()
  for (const m of Object.values(s.messages).sort(byTime)) {
    if (m.missionId !== missionId || !m.side) continue
    const t = threads.get(m.side)
    if (t) {
      t.count += 1
      t.at = m.at
    } else threads.set(m.side, { id: m.side, title: m.body, count: 1, at: m.at })
  }
  return [...threads.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
}

/** Ids of the latest message per agent: only those carry the agent's live status. */
export function latestPerAgent(messages: Message[]): Set<string> {
  const latest = new Map<string, string>()
  for (const m of messages) if (m.author.type === 'agent') latest.set(m.author.missionAgentId, m.id)
  return new Set(latest.values())
}

export type ActionsVariant = 'desktop' | 'ios' | 'android'

/** Approve / Deny. iOS: equal width, approve first. Android: right-aligned, deny first. */
export function ApprovalActions({ approval, variant }: { approval: Approval; variant: ActionsVariant }) {
  const s = useAstraState()
  const client = useClient()
  if (approval.state !== 'pending') {
    const who = personName(s, approval.decidedBy)
    return approval.state === 'approved' ? (
      <Status tone="success" className="mt-2">
        Approved by {who}
      </Status>
    ) : (
      <Status tone="danger" className="mt-2">
        Denied by {who}
      </Status>
    )
  }
  if (!canApprove(s, s.me, approval.missionId, approval.missionAgentId)) {
    const owner = s.missions[approval.missionId]?.ownerId ?? null
    return (
      <p className="m-0 mt-2 text-[13px] text-ink-muted">Waiting for {personName(s, owner)} to approve.</p>
    )
  }
  const yes = (
    <Button
      size={variant === 'desktop' ? 'sm' : 'touch'}
      className={variant === 'ios' ? 'flex-1' : undefined}
      onClick={() => approve(client, approval.id, true)}
    >
      Approve
    </Button>
  )
  const no = (
    <Button
      variant="outline"
      size={variant === 'desktop' ? 'sm' : 'touch'}
      className={variant === 'ios' ? 'flex-1' : undefined}
      onClick={() => approve(client, approval.id, false)}
    >
      Deny
    </Button>
  )
  return (
    <div className={cx('mt-2 flex flex-wrap gap-2', variant === 'android' && 'justify-end')}>
      {variant === 'android' ? (
        <>
          {no}
          {yes}
        </>
      ) : (
        <>
          {yes}
          {no}
        </>
      )}
    </div>
  )
}

export function MessageItem({
  message,
  showStatus,
  variant = 'desktop',
  last,
  outputOpen = false,
  dense = false,
  docked = false,
}: {
  message: Message
  showStatus: boolean
  variant?: ActionsVariant
  last?: boolean
  /** Start with the agent's command output opened; it is folded by default. */
  outputOpen?: boolean
  /** Tighter rows for narrow panes (side chat, workbench). */
  dense?: boolean
  /** Pending approvals are answered in the dock above the composer; here they only say so. */
  docked?: boolean
}) {
  const s = useAstraState()
  // A hosted agent's run that reached the thread as its event stream reads as its answer and its tool calls.
  const run = useMemo(
    () => (message.author.type === 'agent' ? runEvents(message.body) : null),
    [message.author.type, message.body],
  )
  const body = run ? run.text : message.body
  const log = run && message.log.length === 0 ? run.log : message.log
  const mobile = variant !== 'desktop'
  const time = hhmm(message.at)
  let avatar: React.ReactNode
  let name: string
  let meta: string
  let status: React.ReactNode = null

  if (message.author.type === 'person') {
    const p = s.people[message.author.personId]
    name = p?.name ?? message.author.personId
    avatar = <Avatar initials={p?.initials ?? '?'} />
    const steering = message.steering ? s.missionAgents[message.steering] : undefined
    meta =
      message.author.personId === s.me
        ? `YOU · ${time}`
        : steering
          ? `STEERING ${roleName[steering.role].toUpperCase()} · ${time}`
          : time
  } else {
    const ma = s.missionAgents[message.author.missionAgentId]
    const agent = agentOf(s, ma)
    name = ma ? roleName[ma.role] : 'Agent'
    avatar = <AgentGlyph letter={ma ? roleLetter(ma.role) : 'A'} />
    meta = `${agent?.name.toUpperCase() ?? ''} · ${time}`
    if (showStatus && ma && (ma.status === 'working' || ma.status === 'needsYou')) {
      const st = agentStatus[ma.status]
      status = <Status tone={st.tone}>{st.label}</Status>
    }
  }
  const approval = message.approvalId ? s.approvals[message.approvalId] : undefined

  return (
    <li
      className={cx(
        'flex [content-visibility:auto]',
        mobile || dense ? 'gap-3 py-3' : 'gap-4 py-4',
        !last && 'border-b border-line-subtle',
      )}
    >
      {avatar}
      <div className="flex min-w-0 grow flex-col gap-1">
        <div className={cx('flex flex-wrap items-baseline', mobile ? 'gap-x-2 gap-y-1' : 'gap-2')}>
          <b className="font-semibold">{name}</b>
          <Spec>{meta}</Spec>
          {status}
        </div>
        {body ? <Markdown>{body}</Markdown> : null}
        {message.plan.length > 0 ? (
          <ul className="m-0 mt-1 list-none p-0 text-ink-muted">
            {message.plan.map((step) => (
              <li
                key={step.text}
                className={cx('flex items-center gap-2', step.state === 'active' && 'text-ink')}
              >
                {step.state === 'active' ? (
                  <ArrowRightIcon />
                ) : step.state === 'done' ? (
                  <CheckIcon />
                ) : (
                  <span aria-hidden="true" className="inline-block size-3.5" />
                )}
                {step.text}
              </li>
            ))}
          </ul>
        ) : null}
        {log.length > 0 ? (
          <LogWell
            key={outputOpen ? 'open' : 'folded'}
            lines={log}
            compact={mobile || dense}
            collapsible
            defaultOpen={outputOpen}
            className="mt-1"
          />
        ) : null}
        {approval ? (
          docked && approval.state === 'pending' ? (
            <Status tone="needsYou" className="mt-2">
              Waiting for an answer, below
            </Status>
          ) : (
            <ApprovalActions approval={approval} variant={variant} />
          )
        ) : null}
      </div>
    </li>
  )
}

/**
 * The command that is waiting, held over the composer so it never scrolls away: who asks, what they want to run,
 * and the answer. With several waiting it shows them one at a time, oldest first.
 */
export function ApprovalDock({
  missionId,
  variant = 'desktop',
  className,
}: {
  missionId: string
  variant?: ActionsVariant
  className?: string
}) {
  const s = useAstraState()
  const waiting = Object.values(s.approvals)
    .filter((a) => a.missionId === missionId && a.state === 'pending')
    .sort((a, b) => a.id.localeCompare(b.id))
  const approval = waiting[0]
  if (!approval) return null
  const ma = s.missionAgents[approval.missionAgentId]
  return (
    <section
      aria-label="Waiting for your answer"
      className={cx(
        'astra-pop flex flex-wrap items-end gap-x-6 gap-y-1 border border-line-strong bg-surface-raised p-4',
        className,
      )}
    >
      <div className="flex min-w-0 grow basis-60 flex-col gap-1.5">
        <Status tone="needsYou">
          {ma ? roleName[ma.role] : 'An agent'} needs you
          {waiting.length > 1 ? ` · 1 of ${waiting.length}` : ''}
        </Status>
        <p className="m-0">{approval.prompt}</p>
        {approval.command ? (
          <code className="block overflow-x-auto border border-line bg-surface px-3 py-2 font-mono text-data whitespace-pre">
            {approval.command}
          </code>
        ) : null}
      </div>
      <div className={variant === 'desktop' ? 'shrink-0' : 'w-full'}>
        <ApprovalActions approval={approval} variant={variant} />
      </div>
    </section>
  )
}
