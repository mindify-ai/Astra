// Astra Member through the relay's Stripe endpoints (docs/PROTOCOL.md "Billing"). The relay keeps the Stripe keys;
// this only asks it for a Checkout or billing-portal page and sends the browser there.

import type { Plan, PlanLevel } from './types'

/**
 * Astra Member, as shown in the apps. Every membership includes syncing through the sync server, remote access to
 * your computers and monitoring their agents from anywhere; the relay enforces each (`proRequired`). Each also adds
 * Astra Agent on Astra Cloud, and Astra credit every month: a little with Sync, more with Pro and
 * Max.
 * Stripe's prices (`STRIPE_PRO_PRICE_ID` for Sync, `STRIPE_MEMBER_PRO_PRICE_ID`, `STRIPE_MEMBER_MAX_PRICE_ID` on
 * the relay) are what is charged; the wire names (`pro`, `alreadyPro`, `proRequired`) predate the name.
 */
export const ASTRA_MEMBER = {
  name: 'Astra Member',
  /** The base membership's price, for one-line offers. */
  price: '$10',
  currency: 'USD',
  interval: 'month',
  /**
   * The no-card trial a new account starts with (`STRIPE_TRIAL_DAYS` on the relay), of `trialLevel`: Sync, which
   * has every feature. A sync server says which level its own trial is of (`MemberOffer.trialLevel`).
   */
  trialDays: 7,
  trialLevel: 'sync' as PlanLevel,
  /** What every membership includes. */
  includes: [
    'Sync: your workspace on the sync server, across your devices, the web app and your teammates',
    'Remote access: open your computers’ workspaces from your phone or a browser, anywhere',
    'Monitoring: see which computers are online, and follow their missions, agents and approvals',
    'Notes: pages for ideas across every repository, shared by link with view, comment or edit access',
  ],
} as const

/** One Astra Member plan, as the apps show it. */
export interface MemberLevel {
  level: PlanLevel
  /** "Sync", "Pro", "Max". */
  name: string
  /** "$10". */
  price: string
  /** US dollars a month, for comparing. */
  usd: number
  /** One sentence: who it is for. */
  pitch: string
  /** Astra credit each month, in US dollars (the relay's settings decide the real amount). */
  monthlyCreditUsd: number
  /** What it adds to the plan below it. */
  adds: string[]
}

/** The memberships, cheapest first. Each includes everything in the one before it. */
export const MEMBER_LEVELS: readonly MemberLevel[] = [
  {
    level: 'sync',
    name: 'Sync',
    price: '$10',
    usd: 10,
    pitch: 'Your workspace everywhere: sync, remote access and monitoring.',
    monthlyCreditUsd: 5,
    adds: [
      ...ASTRA_MEMBER.includes,
      'Astra Agent on Astra Cloud, without keys of your own',
      'A little Astra credit each month',
    ],
  },
  {
    level: 'pro',
    name: 'Pro',
    price: '$20',
    usd: 20,
    pitch: 'Everything in Sync, with room for everyday work on your code.',
    monthlyCreditUsd: 15,
    adds: ['Three times the Astra credit of Sync each month'],
  },
  {
    level: 'max',
    name: 'Max',
    price: '$100',
    usd: 100,
    pitch: 'Everything in Pro, with room for long missions and many agents at once.',
    monthlyCreditUsd: 90,
    adds: ['Six times the Astra credit of Pro each month', 'Room for long missions and parallel agents'],
  },
]

/** A membership by its level. */
export const memberLevel = (level: PlanLevel): MemberLevel =>
  MEMBER_LEVELS.find((l) => l.level === level) ?? (MEMBER_LEVELS[0] as MemberLevel)

/**
 * A plan's full name, "Astra Member Pro": the same on Stripe's checkout page, invoices and billing portal
 * (`fixtures/member-plans.json`).
 */
export const planName = (level: PlanLevel): string => `${ASTRA_MEMBER.name} ${memberLevel(level).name}`

/** A plan's price as Stripe charges it, "$20 a month (USD)" (`fixtures/member-plans.json`). */
export const planPrice = (level: PlanLevel): string =>
  `${memberLevel(level).price} a ${ASTRA_MEMBER.interval} (${ASTRA_MEMBER.currency})`

/** The membership a plan is, if it is one: plans from before levels are Sync. */
export const planLevel = (plan: Plan | null | undefined): PlanLevel | null =>
  plan?.tier === 'pro' ? (plan.level ?? 'sync') : null

/** True while the plan is the no-card trial the relay starts at sign-up (no subscription behind it yet). */
export const onTrial = (plan: Plan | null | undefined, now: number = Date.now()): boolean =>
  plan?.tier === 'pro' &&
  plan.trialEndsAt !== null &&
  plan.cancelAtPeriodEnd &&
  plan.renewsAt === plan.trialEndsAt &&
  Date.parse(plan.trialEndsAt) > now

/** Whole days left of a trial (at least 1 while it runs); 0 when it is over or there is none. */
export const trialDaysLeft = (plan: Plan | null | undefined, now: number = Date.now()): number =>
  onTrial(plan, now) && plan?.trialEndsAt
    ? Math.max(1, Math.ceil((Date.parse(plan.trialEndsAt) - now) / 86_400_000))
    : 0

/** How a plan stands, in a word (usage data and cohorts): free, on the no-card trial, or the paid level. */
export type PlanStatus = 'free' | 'trial' | PlanLevel

export const planStatus = (plan: Plan | null | undefined, now: number = Date.now()): PlanStatus => {
  if (onTrial(plan, now)) return 'trial'
  const level = planLevel(plan)
  if (!plan || !level) return 'free'
  // A trial whose time is up, before the sync server has put the plan as free.
  const lapsed = plan.trialEndsAt !== null && plan.cancelAtPeriodEnd && plan.renewsAt === plan.trialEndsAt
  return lapsed ? 'free' : level
}

/** The app reminds a person on the trial to set up billing from this many days before it ends. */
export const TRIAL_REMINDER_DAYS = 3

/**
 * Checkout keeps a trial's remaining days (the first payment is taken when it ends) only while its end is this
 * far off; nearer, the membership starts the day you subscribe. `MIN_CHECKOUT_TRIAL_SECS` in the relay's
 * `billing.rs`, with a margin for the time Stripe's page stays open.
 */
const CHECKOUT_KEEPS_TRIAL_MS = 48 * 3_600_000 + 30 * 60_000

export interface TrialReminder {
  /** `soon` from three days out, `last` in the final day: putting one away does not put away the next. */
  stage: 'soon' | 'last'
  daysLeft: number
  /** The plan the trial is of, which is the one billing carries on. */
  level: PlanLevel
  endsAt: string
  /** Subscribing now takes the first payment when the trial ends; false when it would start today. */
  paysLater: boolean
}

/** What to remind a person on the trial of, once its end is near; null before that, after it, or off the trial. */
export const trialReminder = (
  plan: Plan | null | undefined,
  now: number = Date.now(),
): TrialReminder | null => {
  const daysLeft = trialDaysLeft(plan, now)
  const level = planLevel(plan)
  if (!plan?.trialEndsAt || !level || daysLeft === 0 || daysLeft > TRIAL_REMINDER_DAYS) return null
  return {
    stage: daysLeft === 1 ? 'last' : 'soon',
    daysLeft,
    level,
    endsAt: plan.trialEndsAt,
    paysLater: Date.parse(plan.trialEndsAt) - now >= CHECKOUT_KEEPS_TRIAL_MS,
  }
}

/** "in 3 days", "tomorrow", "today": when a trial ends, by the calendar where the person is in its last day. */
export const trialEndsWords = (
  reminder: Pick<TrialReminder, 'daysLeft' | 'endsAt'>,
  now: number = Date.now(),
): string => {
  if (reminder.daysLeft > 1) return `in ${reminder.daysLeft} days`
  return new Date(reminder.endsAt).getDate() === new Date(now).getDate() ? 'today' : 'tomorrow'
}

/** "7 days free, then $10 a month". */
export const memberOffer = (): string =>
  `${ASTRA_MEMBER.trialDays} days free, then ${ASTRA_MEMBER.price} a ${ASTRA_MEMBER.interval}`

/** "Start with 7 days of Sync, free. No card." */
export const trialOffer = (
  days: number = ASTRA_MEMBER.trialDays,
  level: PlanLevel = ASTRA_MEMBER.trialLevel,
): string => `Start with ${days} days of ${memberLevel(level).name}, free. No card.`

/** What a sync server sells, before anyone signs in (`GET /v1/billing/offer`). */
export interface MemberOffer {
  enabled: boolean
  /** The memberships it sells, cheapest first. */
  levels: PlanLevel[]
  /** The no-card trial a new account starts with; 0 when there is none. */
  trialDays: number
  /** The membership the trial is of; absent from a sync server that does not say (read it with `trialLevelOf`). */
  trialLevel?: PlanLevel
}

const NO_MEMBER_OFFER: MemberOffer = { enabled: false, levels: [], trialDays: 0 }

/** The membership a sync server's trial is of: what it says, else Sync. */
export const trialLevelOf = (offer: MemberOffer | null | undefined): PlanLevel =>
  offer?.trialLevel ?? ASTRA_MEMBER.trialLevel

/** A membership offer from the relay's JSON; nothing on offer when it is not one. */
export function parseMemberOffer(json: unknown): MemberOffer {
  const o = (json ?? {}) as Record<string, unknown>
  if (o.enabled !== true || !Array.isArray(o.levels)) return NO_MEMBER_OFFER
  const levels = MEMBER_LEVELS.map((l) => l.level).filter((l) => (o.levels as unknown[]).includes(l))
  const days =
    typeof o.trialDays === 'number' && Number.isFinite(o.trialDays) ? Math.max(0, Math.trunc(o.trialDays)) : 0
  if (!levels.length) return NO_MEMBER_OFFER
  const trialLevel = MEMBER_LEVELS.find((l) => l.level === o.trialLevel)?.level
  return trialLevel
    ? { enabled: true, levels, trialDays: days, trialLevel }
    : { enabled: true, levels, trialDays: days }
}

/** What a relay sells. Never rejects: one that cannot be reached, or from before levels, offers nothing here. */
export async function memberOfferOf(
  relayUrl: string,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): Promise<MemberOffer> {
  try {
    const res = await fetchImpl(new URL('/v1/billing/offer', relayUrl))
    if (!res.ok) return NO_MEMBER_OFFER
    return parseMemberOffer(await res.json())
  } catch {
    return NO_MEMBER_OFFER
  }
}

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
  /**
   * Stripe Checkout for an Astra Member level (Sync when absent); Stripe comes back to `returnUrl` with
   * `astraBilling=success|cancelled`.
   */
  checkout(returnUrl: string, level?: PlanLevel): Promise<string>
  /**
   * Stripe's billing portal (card, invoices, cancel); it comes back to `returnUrl`. With `level`, a paying member
   * gets the portal's page to switch to that plan.
   */
  portal(returnUrl: string, level?: PlanLevel): Promise<string>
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

  private async post(path: string, body: Record<string, unknown>): Promise<string> {
    let res: Response
    try {
      res = await this.fetchImpl(new URL(path, this.relayUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify(body),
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

  checkout(returnUrl: string, level: PlanLevel = 'sync') {
    return this.post('/v1/billing/checkout', { returnUrl, level })
  }

  portal(returnUrl: string, level?: PlanLevel) {
    return this.post('/v1/billing/portal', level ? { returnUrl, level } : { returnUrl })
  }
}

/** What a page load came back from: the desktop's upgrade link (`upgrade`, `manage`) or Stripe (`success`, `cancelled`). */
export type BillingReturn = 'upgrade' | 'manage' | 'success' | 'cancelled'

/** Reads `astraBilling` from a query string; null when absent or unknown. */
export function billingReturn(search: string): BillingReturn | null {
  const v = new URLSearchParams(search).get('astraBilling')
  return v === 'upgrade' || v === 'manage' || v === 'success' || v === 'cancelled' ? v : null
}

/** Reads the membership an upgrade link asks for (`astraLevel`); null when absent or unknown. */
export function billingLevel(search: string): PlanLevel | null {
  const v = new URLSearchParams(search).get('astraLevel')
  return v === 'sync' || v === 'pro' || v === 'max' ? v : null
}

const PENDING = 'astra.pendingBilling'
const PENDING_LEVEL = 'astra.pendingBillingLevel'

/**
 * Keeps the desktop app's upgrade or manage link across sign-in (the redirect flow replaces the page), with the
 * plan an upgrade link asked for.
 */
export function savePendingBilling(action: 'upgrade' | 'manage', level?: PlanLevel | null): void {
  try {
    sessionStorage.setItem(PENDING, action)
    if (action === 'upgrade' && level) sessionStorage.setItem(PENDING_LEVEL, level)
    else sessionStorage.removeItem(PENDING_LEVEL)
  } catch {
    /* storage blocked: the plans are still on the page after signing in */
  }
}

/** The plan the kept upgrade link asked for; null when none was kept. */
export function pendingBillingLevel(): PlanLevel | null {
  try {
    const level = sessionStorage.getItem(PENDING_LEVEL)
    return level === 'sync' || level === 'pro' || level === 'max' ? level : null
  } catch {
    return null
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
    sessionStorage.removeItem(PENDING_LEVEL)
  } catch {
    /* nothing was kept */
  }
}

/** The address for the desktop app to open: the relay sends the browser to the web app, which continues to Stripe. */
export function billingBeginUrl(relayUrl: string, action: 'upgrade' | 'manage', level?: PlanLevel): string {
  const u = new URL('/v1/billing/begin', relayUrl)
  u.searchParams.set('action', action)
  if (action === 'upgrade' && level) u.searchParams.set('level', level)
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
      return 'You are already an Astra Member. Change your plan in Manage billing.'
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
