import { ASTRA_CREDIT, ASTRA_MEMBER, creditSpendable, formatCredit, isMember } from '@astra/client'
import { buttonClass, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useBuiltinAgent } from '../builtin'
import { useAstraState, useClient } from '../context'
import { useCredit } from '../credit'

/** "1 June": the day a member's next allowance starts, in the reader's own calendar. */
function day(rfc3339: string): string | null {
  const at = new Date(rfc3339)
  if (Number.isNaN(at.getTime())) return null
  return at.toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
}

/**
 * Under the header once the built-in agent has nothing left to run on: it is connected on this machine, no key
 * of your own is saved here, and the credit is spent (or the sync server has paused free credit for today).
 * Says the two ways on: your own Anthropic key, or Astra Member, whose allowance comes back each month.
 */
export function CreditStrip() {
  const state = useAstraState()
  const client = useClient()
  const builtin = useBuiltinAgent()
  const { balance, ownKey, offer } = useCredit()
  if (!builtin.connected || builtin.agent?.nodeId !== client.nodeId) return null
  if (!balance || ownKey || creditSpendable(balance)) return null
  const member = isMember(state)
  const pausedOnly = balance.paused && balance.balanceMicros > 0
  const monthly = formatCredit(offer?.memberMonthlyMicros ?? ASTRA_CREDIT.memberMonthlyMicros, {
    whole: true,
  })
  const renews = balance.member ? day(balance.member.resetsAt) : null
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-surface-raised px-4 py-2 sm:px-6"
    >
      <Status tone="needsYou">{pausedOnly ? 'Free credit paused today' : 'Astra credit used up'}</Status>
      <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
        {pausedOnly
          ? 'This sync server has given out today’s free credit. Yours is back tomorrow (UTC); your own Anthropic key works now.'
          : member
            ? `The Astra agent waits for credit.${renews ? ` Your ${monthly} allowance comes back on ${renews}.` : ''} Your own Anthropic key works now.`
            : `The Astra agent waits for credit. Use your own Anthropic key, or become an ${ASTRA_MEMBER.name} for ${monthly} of credit each month.`}
      </span>
      <Link to="/setup/agents" className={buttonClass('text', 'sm')}>
        Add your Anthropic key →
      </Link>
      {member ? null : (
        <Link to="/settings" hash="membership" className={buttonClass('text', 'sm')}>
          Become a member →
        </Link>
      )}
    </div>
  )
}
