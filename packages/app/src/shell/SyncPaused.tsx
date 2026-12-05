import { ASTRA_MEMBER } from '@astra/client'
import { buttonClass, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useConnectivity } from '../context'

/**
 * Under the header while the sync server refuses this account: syncing is part of Astra Member. The session is
 * still good and the client keeps retrying, so this goes away by itself once the subscription is on. Settings
 * stays reachable, which is where BECOME A MEMBER opens Stripe.
 */
export function SyncPaused() {
  const { relay } = useConnectivity()
  if (relay !== 'proRequired') return null
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-surface-raised px-4 py-2 sm:px-6"
    >
      <Status tone="needsYou">Sync paused</Status>
      <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
        Syncing through the sync server is part of {ASTRA_MEMBER.name} ({ASTRA_MEMBER.price} a{' '}
        {ASTRA_MEMBER.interval}). Your work stays on this device until then.
      </span>
      <Link to="/settings" hash="membership" className={buttonClass('text', 'sm')}>
        Become a member →
      </Link>
    </div>
  )
}
