import { ASTRA_MEMBER, explainBillingError, memberOffer } from '@astra/client'
import { Button, buttonClass, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useAstraState, useConnectivity, useHost, useTelemetry } from '../context'
import { readStored, writeStored } from '../preferences'

const HIDDEN_KEY = 'astra.syncPaused.hidden'

/**
 * Under the header while the sync server does not sync this account: syncing is part of Astra Member. A free
 * account is an ordinary way to use Astra, so this informs rather than warns, and HIDE puts it away on this device; Settings keeps saying how sync stands. BECOME A MEMBER goes
 * straight to Stripe's payment page (the web app in this tab; the desktop and phone apps in the browser). The
 * session is still good and the client keeps retrying, so this goes away by itself once Stripe has confirmed the
 * payment. Without a way to open Stripe from here, it points at the membership in Settings instead.
 */
export function SyncPaused() {
  const { relay } = useConnectivity()
  const { billing } = useHost()
  const telemetry = useTelemetry()
  const s = useAstraState()
  // A trial is once per person: after it, the way on is a plan, not another trial. Within a month of its end
  // nobody has paid for a plan and left it again, so the trial ending is why sync paused.
  const ended = s.plans[s.me]?.trialEndsAt ? Date.parse(s.plans[s.me]?.trialEndsAt ?? '') : null
  const hadTrial = ended !== null
  const trialEnded = ended !== null && Date.now() - ended < 30 * 86_400_000
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState(false)
  const [hidden, setHidden] = useState(() => readStored(HIDDEN_KEY) === '1')
  if (relay !== 'proRequired') return null
  // Back from Stripe's payment page: the plan turns on when Stripe's confirmation reaches the sync server.
  const paid = billing?.returned === 'success'
  // Hidden on this device, unless there is news: a payment on its way, or a checkout page left open.
  if (hidden && !paid && !opened) return null
  const checkout = () => {
    if (!billing) return
    setBusy(true)
    setError(null)
    telemetry.capture('billing_opened', { action: 'upgrade', from: 'syncPaused', trial_ended: trialEnded })
    billing.upgrade().then(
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
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-surface-raised px-4 py-2 sm:px-6"
    >
      {paid ? <Status tone="working">Turning sync on</Status> : <Status tone="idle">Sync paused</Status>}
      <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
        {paid
          ? 'Thanks! Sync starts by itself as soon as Stripe confirms your membership, usually within a minute.'
          : opened
            ? 'Stripe’s checkout page is open in your browser. Sync starts by itself as soon as Stripe confirms your membership.'
            : hadTrial
              ? `${trialEnded ? 'Your free trial has ended, and your' : 'Your'} work stays on this device. Choose a plan to sync it across your devices and teammates again, from ${ASTRA_MEMBER.price} a ${ASTRA_MEMBER.interval}.`
              : `Your work stays on this device. Syncing it across your devices and teammates is part of ${ASTRA_MEMBER.name} (${memberOffer()}).`}
      </span>
      {error ? <Status tone="danger">{error}</Status> : null}
      {paid ? null : billing ? (
        <Button variant="text" size="sm" disabled={busy} onClick={checkout}>
          {busy
            ? 'Opening Stripe…'
            : opened
              ? 'Open it again →'
              : hadTrial
                ? 'Choose a plan →'
                : 'Become a member →'}
        </Button>
      ) : (
        <Link to="/settings" hash="membership" className={buttonClass('text', 'sm')}>
          {hadTrial ? 'Choose a plan →' : 'Become a member →'}
        </Link>
      )}
      {paid || opened ? null : (
        <Button
          variant="text"
          size="sm"
          onClick={() => {
            writeStored(HIDDEN_KEY, '1')
            setHidden(true)
          }}
        >
          Hide
        </Button>
      )}
    </div>
  )
}
