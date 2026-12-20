import {
  ASTRA_MEMBER,
  explainBillingError,
  memberLevel,
  type TrialReminder as Reminder,
  trialEndsWords,
  trialReminder,
} from '@astra/client'
import { Button, buttonClass, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useAstraState, useConnectivity, useHost, useTelemetry } from '../context'
import { readStored, writeStored } from '../preferences'

const HIDDEN_KEY = 'astra.trialReminder.hidden'
const SEEN_KEY = 'astra.trialReminder.seen'

/** One trial's one stage: putting a reminder away, or counting it, never carries over to the next. */
const stageKey = (r: Reminder) => `${r.endsAt}:${r.stage}`

/**
 * Under the header while the no-card trial is in its last three days: the trial has no card behind it, so nothing
 * carries it on unless its person sets up billing. SET UP BILLING goes straight to Stripe's checkout for the plan
 * the trial is of (the web app in this tab; the desktop and phone apps in the browser); with more than two days
 * left the first payment waits for the trial to end, which the line says. LATER puts it away on this device until
 * the last day, when it comes back once. It goes away by itself once Stripe confirms a subscription, and when
 * the trial is over `SyncPaused` takes its place.
 */
export function TrialReminder() {
  const s = useAstraState()
  const { relay } = useConnectivity()
  const { billing } = useHost()
  const telemetry = useTelemetry()
  const reminder = trialReminder(s.plans[s.me])
  const key = reminder ? stageKey(reminder) : null
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState(false)
  const [hidden, setHidden] = useState(() => readStored(HIDDEN_KEY))
  // Back from Stripe's payment page: the plan stops being a trial when Stripe's confirmation arrives.
  const paid = billing?.returned === 'success'
  const showing = reminder !== null && relay !== 'proRequired' && !paid && (hidden !== key || opened)
  const stage = reminder?.stage
  const daysLeft = reminder?.daysLeft

  useEffect(() => {
    if (!showing || !key || !stage || readStored(SEEN_KEY) === key) return
    writeStored(SEEN_KEY, key)
    telemetry.capture('trial_reminder_shown', { stage, days_left: daysLeft ?? null })
  }, [showing, key, stage, daysLeft, telemetry])

  if (!showing || !reminder || !key) return null
  const plan = memberLevel(reminder.level)
  const checkout = () => {
    if (!billing) return
    setBusy(true)
    setError(null)
    telemetry.capture('billing_opened', {
      action: 'upgrade',
      from: 'trialReminder',
      level: reminder.level,
      days_left: reminder.daysLeft,
    })
    billing.upgrade(reminder.level).then(
      () => {
        setBusy(false)
        // The app stays on screen while Stripe's page is open in the browser: say where to look.
        setOpened(!!billing.elsewhere)
      },
      (e: unknown) => {
        setBusy(false)
        setError(explainBillingError(e))
      },
    )
  }
  const price = `${plan.price} a ${ASTRA_MEMBER.interval}`
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-surface-raised px-4 py-2 sm:px-6"
    >
      <Status tone="needsYou">Trial ends {trialEndsWords(reminder)}</Status>
      <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
        {opened
          ? `Stripe’s checkout page is open in your browser. ${plan.name} carries on by itself once Stripe confirms it.`
          : reminder.paysLater
            ? `Set up billing to keep ${plan.name}: ${price}, and nothing is charged until the trial is over. Without it, syncing stops then and your work stays on this device.`
            : `Set up billing to keep ${plan.name}: ${price}, from the day you subscribe. Without it, syncing stops when the trial ends and your work stays on this device.`}
      </span>
      {error ? <Status tone="danger">{error}</Status> : null}
      {billing ? (
        <Button variant="text" size="sm" disabled={busy} onClick={checkout}>
          {busy ? 'Opening Stripe…' : opened ? 'Open it again →' : 'Set up billing →'}
        </Button>
      ) : (
        <Link to="/settings" hash="membership" className={buttonClass('text', 'sm')}>
          Set up billing →
        </Link>
      )}
      {opened ? null : (
        <Button
          variant="text"
          size="sm"
          onClick={() => {
            writeStored(HIDDEN_KEY, key)
            setHidden(key)
            telemetry.capture('trial_reminder_dismissed', { stage: reminder.stage })
          }}
        >
          Later
        </Button>
      )}
    </div>
  )
}
