// The sidebar's AI usage meter: how much of the signed-in person's Astra credit is spent, on every desktop screen
// of the web and desktop apps. Clicking it opens what the balance is made of (this month's member allowance and
// the one-time grant) and a way to Settings. Shown only once there is a balance, so only when signed in to a
// sync server that gives credit.

import { type CreditBalance, type CreditUsage, creditUsage, formatCredit } from '@astra/client'
import { Meter, Spec, SpecStatus, Status, type Tone } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useCredit } from '../credit'

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

/** The meter's colour: none while there is plenty, a warning when low, danger when nothing can be spent. */
export function usageTone(u: CreditUsage): Tone | undefined {
  return u.level === 'out' ? 'danger' : u.level === 'low' ? 'needsYou' : undefined
}

/** What the meter says in words, for the dialog and assistive technology. */
export function usageWords(b: CreditBalance, u: CreditUsage): { tone: Tone; text: string } {
  if (u.level === 'out')
    return b.paused && b.balanceMicros > 0
      ? { tone: 'danger', text: 'Free credit is paused until tomorrow (UTC)' }
      : { tone: 'danger', text: 'Astra credit is used up' }
  if (u.level === 'low') return { tone: 'needsYou', text: `Running low: ${formatCredit(u.leftMicros)} left` }
  return { tone: 'success', text: `${formatCredit(u.leftMicros)} left` }
}

function Row({
  label,
  used,
  granted,
  note,
}: {
  label: string
  used: number
  granted: number
  note?: string
}) {
  const spent = Math.min(Math.max(0, used), granted)
  const text = `${formatCredit(spent)} of ${formatCredit(granted)} used`
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <Spec>{label}</Spec>
        <span className="font-mono text-data text-ink">{text}</span>
      </div>
      <Meter value={spent} max={granted} label={label} valueText={text} />
      {note ? <span className="text-ink-muted text-[13px] leading-5">{note}</span> : null}
    </div>
  )
}

export function UsageMeter() {
  const { balance, refresh } = useCredit()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!balance) return null
  const usage = creditUsage(balance)
  const tone = usageTone(usage)
  const words = usageWords(balance, usage)
  const amount = `${formatCredit(usage.usedMicros)} of ${formatCredit(usage.totalMicros)} used`

  return (
    <div ref={ref} className="relative border-b border-line">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`AI usage: ${amount}. ${words.text}`}
        title={`Astra credit: ${amount}`}
        onClick={() => {
          if (!open) refresh()
          setOpen((o) => !o)
        }}
        className="flex h-10 w-full items-center gap-2 border-0 bg-transparent px-4 hover:bg-surface-raised"
      >
        {tone ? <SpecStatus tone={tone}>{usage.level === 'out' ? 'OUT' : 'LOW'}</SpecStatus> : null}
        <Spec className={tone ? undefined : 'text-ink'}>AI</Spec>
        <span className="block min-w-8 grow">
          <Meter
            value={usage.usedMicros}
            max={usage.totalMicros}
            label="AI usage"
            valueText={amount}
            tone={tone}
          />
        </span>
        <span className="whitespace-nowrap font-mono text-spec text-ink-muted">
          {formatCredit(usage.usedMicros)} / {formatCredit(usage.totalMicros, { whole: true })}
        </span>
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="AI usage"
          className="absolute bottom-11 left-2 z-50 flex w-80 flex-col gap-4 border border-line bg-surface-overlay p-4 shadow-lg"
        >
          <div className="flex flex-col gap-2">
            <Spec>AI usage · Astra credit</Spec>
            <Status tone={words.tone}>{words.text}</Status>
            <Meter
              value={usage.usedMicros}
              max={usage.totalMicros}
              label="All Astra credit"
              valueText={amount}
              tone={tone}
            />
            <span className="font-mono text-data text-ink">{amount}</span>
          </div>
          {balance.member ? (
            <Row
              label="This month"
              used={balance.member.usedMicros}
              granted={balance.member.grantedMicros}
              note={
                balance.member.resetsAt
                  ? `Member allowance, spent first. Renews ${day(balance.member.resetsAt)}.`
                  : 'Member allowance, spent first.'
              }
            />
          ) : null}
          <Row
            label="One-time credit"
            used={balance.usedMicros}
            granted={balance.grantedMicros}
            note={
              balance.paused ? 'Paused until tomorrow (UTC): the free budget for today is spent.' : undefined
            }
          />
          <p className="m-0 text-ink-muted text-[13px] leading-5">
            Pays for Claude requests Astra makes for you, at Anthropic’s list price.
            {balance.member ? '' : ' An Astra membership adds credit every month.'}
          </p>
          <Link
            to="/settings"
            hash="membership"
            className="font-mono text-spec uppercase text-signal no-underline hover:underline"
            onClick={() => setOpen(false)}
          >
            {balance.member ? 'Membership and credit →' : 'Get more credit →'}
          </Link>
        </div>
      ) : null}
    </div>
  )
}
