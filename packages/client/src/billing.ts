// Astra Member through the relay's Stripe endpoints (docs/PROTOCOL.md "Billing"). The relay keeps the Stripe keys;
// this only asks it for a Checkout or billing-portal page and sends the browser there.

/**
 * Astra Member, as shown in the apps: syncing through the sync server, remote access to your computers and
 * monitoring their agents from anywhere. The relay enforces each (`proRequired`).
 * Stripe's price (`STRIPE_PRO_PRICE_ID` on the relay) is what is charged; the wire names (`pro`, `alreadyPro`,
 * `proRequired`) predate the name.
 */
export const ASTRA_MEMBER = {
  name: 'Astra Member',
  price: '$10',
  currency: 'USD',
  interval: 'month',
  includes: [
    'Sync: your workspace on the sync server, across your devices, the web app and your teammates',
    'Remote access: open your computers’ workspaces from your phone or a browser, anywhere',
    'Monitoring: see which computers are online, and follow their missions, agents and approvals',
  ],
} as const

export type BillingErrorCode =
  /** The sync server has no Stripe keys. */
  | 'notConfigured'
  /** The Astra session is missing or expired: sign in again. */
  | 'unauthorized'
  /** The server refused to send the browser back to this app's address (not an allowed origin). */
  | 'badRedirect'
  /** Already an Astra Member: manage the subscription instead. */
  | 'alreadyPro'
  /** Never subscribed: nothing to manage yet. */
  | 'noSubscription'
  /** The desktop or phone app could not open Stripe's page in the browser. */
  | 'notOpened'
  | 'network'
  | 'server'

export class BillingError extends Error {
  constructor(
    readonly code: BillingErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'BillingError'
  }
}

/** Starts Stripe pages for the signed-in person; each resolves with the page to send the browser to. */
export interface Billing {
  /** Stripe Checkout for Astra Member; Stripe comes back to `returnUrl` with `astraBilling=success|cancelled`. */
  checkout(returnUrl: string): Promise<string>
  /** Stripe's billing portal (card, invoices, cancel); it comes back to `returnUrl`. */
  portal(returnUrl: string): Promise<string>
}

type Fetch = typeof fetch

const KNOWN: BillingErrorCode[] = [
  'notConfigured',
  'unauthorized',
  'badRedirect',
  'alreadyPro',
  'noSubscription',
]

export class RelayBilling implements Billing {
  constructor(
    private readonly relayUrl: string,
    private readonly token: string,
    private readonly fetchImpl: Fetch = (...args) => fetch(...args),
  ) {}

  private async post(path: string, returnUrl: string): Promise<string> {
    let res: Response
    try {
      res = await this.fetchImpl(new URL(path, this.relayUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ returnUrl }),
      })
    } catch (e) {
      throw new BillingError('network', `Could not reach the sync server (${String(e)}).`)
    }
    const json = (await res.json().catch(() => ({}))) as { url?: string; error?: string }
    if (!res.ok) {
      const code = KNOWN.find((c) => c === json.error)
      throw code
        ? new BillingError(code)
        : new BillingError('server', `The sync server answered ${res.status}.`)
    }
    if (typeof json.url !== 'string' || !/^https:\/\//.test(json.url)) throw new BillingError('server')
    return json.url
  }

  checkout(returnUrl: string) {
    return this.post('/v1/billing/checkout', returnUrl)
  }

  portal(returnUrl: string) {
    return this.post('/v1/billing/portal', returnUrl)
  }
}

/** What a page load came back from: the desktop's upgrade link (`upgrade`, `manage`) or Stripe (`success`, `cancelled`). */
export type BillingReturn = 'upgrade' | 'manage' | 'success' | 'cancelled'

/** Reads `astraBilling` from a query string; null when absent or unknown. */
export function billingReturn(search: string): BillingReturn | null {
  const v = new URLSearchParams(search).get('astraBilling')
  return v === 'upgrade' || v === 'manage' || v === 'success' || v === 'cancelled' ? v : null
}

const PENDING = 'astra.pendingBilling'

/** Keeps the desktop app's upgrade or manage link across sign-in (the redirect flow replaces the page). */
export function savePendingBilling(action: 'upgrade' | 'manage'): void {
  try {
    sessionStorage.setItem(PENDING, action)
  } catch {
    /* storage blocked: BECOME A MEMBER is still on the page after signing in */
  }
}

/** The link kept by `savePendingBilling`. It stays until `clearPendingBilling`, so a page reload doesn't lose it. */
export function pendingBilling(): 'upgrade' | 'manage' | null {
  try {
    const action = sessionStorage.getItem(PENDING)
    return action === 'upgrade' || action === 'manage' ? action : null
  } catch {
    return null
  }
}

/** Forgets the kept link: Stripe's page is opening, or Stripe has answered. */
export function clearPendingBilling(): void {
  try {
    sessionStorage.removeItem(PENDING)
  } catch {
    /* nothing was kept */
  }
}

const SIGN_UP = 'astra.memberSignUp'
/** How long a kept sign-up waits for the app to come back signed in. */
const SIGN_UP_TTL_MS = 10 * 60 * 1000

/**
 * "Sign in to become a member" in the desktop app: signing in restarts the app on the new workspace, so the
 * sign-up is kept in `localStorage` (which survives the restart) and taken by `takeMemberSignUp` on the way back.
 */
export function saveMemberSignUp(now = Date.now()): void {
  try {
    localStorage.setItem(SIGN_UP, String(now))
  } catch {
    /* storage blocked: BECOME A MEMBER is still in Settings after signing in */
  }
}

/** True once after `saveMemberSignUp`, within ten minutes of it: continue to Stripe Checkout. */
export function takeMemberSignUp(now = Date.now()): boolean {
  try {
    const at = Number(localStorage.getItem(SIGN_UP))
    localStorage.removeItem(SIGN_UP)
    return at > 0 && now - at >= 0 && now - at < SIGN_UP_TTL_MS
  } catch {
    return false
  }
}

/** The address for the desktop app to open: the relay sends the browser to the web app, which continues to Stripe. */
export function billingBeginUrl(relayUrl: string, action: 'upgrade' | 'manage'): string {
  const u = new URL('/v1/billing/begin', relayUrl)
  u.searchParams.set('action', action)
  return u.toString()
}

/** A plain-language reason for a failed billing step. */
export function explainBillingError(e: unknown): string {
  const code = e instanceof BillingError ? e.code : 'server'
  switch (code) {
    case 'notConfigured':
      return 'Astra Member is not available on this sync server.'
    case 'unauthorized':
      return 'Your session has ended. Sign in again, then try again.'
    case 'badRedirect':
      return 'This sync server does not allow this app’s address. Ask its admin to add it.'
    case 'alreadyPro':
      return 'You are already an Astra Member.'
    case 'noSubscription':
      return 'There is no Astra Member subscription to manage yet.'
    case 'notOpened':
      return 'Astra could not open your browser for Stripe’s page. Try again, or become a member in the web app.'
    case 'network':
      return 'Could not reach the sync server. Check your connection and try again.'
    default:
      return 'Something went wrong with billing. Try again in a moment.'
  }
}
