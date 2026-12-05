import { ASTRA_MEMBER, explainBillingError } from '@astra/client'
import { Button, buttonClass, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useConnectivity, useHost, useTelemetry } from '../context'

/**
 * Under the header while the sync server refuses this account: syncing is part of Astra Member. BECOME A MEMBER
 * goes straight to Stripe's payment page (the web app in this tab; the desktop and phone apps in the browser).
 * The session is still good and the client keeps retrying, so this goes away by itself once Stripe has confirmed
 * the payment. Without a way to open Stripe from here, it points at the membership in Settings instead.
 */
export function SyncPaused() {
  const { relay } = useConnectivity()
  const { billing } = useHost()
  const telemetry = useTelemetry()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState(false)
  if (relay !== 'proRequired') return null
  // Back from Stripe's payment page: the plan turns on when Stripe's confirmation reaches the sync server.
  const paid = billing?.returned === 'success'
  const checkout = () => {
    if (!billing) return
    setBusy(true)
    setError(null)
    telemetry.capture('billing_opened', { action: 'upgrade', from: 'syncPaused' })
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
      {paid ? <Status tone="working">Turning sync on</Status> : <Status tone="needsYou">Sync paused</Status>}
      <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
        {paid
          ? 'Thanks! Sync starts by itself as soon as Stripe confirms the payment, usually within a minute.'
          : opened
            ? 'Stripe’s payment page is open in your browser. Sync starts by itself as soon as Stripe confirms the payment.'
            : `Syncing through the sync server is part of ${ASTRA_MEMBER.name} (${ASTRA_MEMBER.price} a ${ASTRA_MEMBER.interval}). Your work stays on this device until then.`}
      </span>
      {error ? <Status tone="danger">{error}</Status> : null}
      {paid ? null : billing ? (
        <Button variant="text" size="sm" disabled={busy} onClick={checkout}>
          {busy ? 'Opening Stripe…' : opened ? 'Open it again →' : 'Become a member →'}
        </Button>
      ) : (
        <Link to="/settings" hash="membership" className={buttonClass('text', 'sm')}>
          Become a member →
        </Link>
      )}
    </div>
  )
}
