// Astra credit through the relay (docs/PROTOCOL.md "Credit and the Claude gateway"): what is paid for
// with Astra's own Claude account before anyone has an API key. The relay keeps Astra's provider key and the ledger; this only
// reads the balance. Amounts are micro-USD (a millionth of a US dollar).

import type { PlanLevel } from './types'

/** Astra credit, as shown in the apps. The relay's settings decide the real amounts (`GET /v1/credit/offer`). */
export const ASTRA_CREDIT = {
  name: 'Astra credit',
  /** What a new account gets, once. */
  grantMicros: 5_000_000,
  /** What an Astra Member gets each calendar month. */
  memberMonthlyMicros: 5_000_000,
  provider: 'Anthropic',
} as const

/** A model the credit covers. */
export interface CreditModel {
  id: string
  name: string
  /** The one used unless another is chosen. */
  default: boolean
}

/** An Astra Member's allowance for one calendar month (UTC). */
export interface MemberCredit {
  /** `YYYY-MM`. */
  period: string
  grantedMicros: number
  usedMicros: number
  /** When the next month's allowance replaces this one (RFC 3339). */
  resetsAt: string
}

/** The signed-in person's credit. */
export interface CreditBalance {
  /** What can be spent now: what is left of the grant, plus what is left of this month's allowance. */
  balanceMicros: number
  /** The one-time grant, and what was spent from it. */
  grantedMicros: number
  usedMicros: number
  member: MemberCredit | null
  /** The relay's daily budget for free credit is spent: the grant can be used again tomorrow (UTC). */
  paused: boolean
  models: CreditModel[]
}

/** What a relay offers, to anyone who asks. */
export interface CreditOffer {
  enabled: boolean
  grantMicros: number
  /** A Sync member's monthly allowance (the field predates the levels). */
  memberMonthlyMicros: number
  /** Each membership's monthly allowance; absent from relays before levels. */
  levels?: Record<PlanLevel, { monthlyMicros: number }>
  /** Astra Agent on Astra Cloud is offered here, for Astra Members and their free trial. */
  astraAgent?: boolean
  /** The relay asks a decision model how to organise a mission's agents, for Astra Members. */
  decisions?: boolean
  models: CreditModel[]
}

export type CreditErrorCode =
  /** The sync server has no provider key: no credit there. */
  | 'notConfigured'
  /** The Astra session is missing or expired: sign in again. */
  | 'unauthorized'
  | 'network'
  | 'server'

export class CreditError extends Error {
  constructor(
    readonly code: CreditErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'CreditError'
  }
}

/** Reads the signed-in person's credit. Rejects with a `CreditError`. */
export interface Credit {
  balance(): Promise<CreditBalance>
}

type Fetch = typeof fetch

const micros = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0)

function models(v: unknown): CreditModel[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((m) => {
    const o = m as Partial<CreditModel> | null
    return o && typeof o.id === 'string' && typeof o.name === 'string'
      ? [{ id: o.id, name: o.name, default: o.default === true }]
      : []
  })
}

/** A balance from the relay's JSON. Anything missing reads as nothing, so a bad answer never shows as money. */
export function parseCreditBalance(json: unknown): CreditBalance {
  const o = (json ?? {}) as Record<string, unknown>
  const m = o.member as Record<string, unknown> | null | undefined
  return {
    balanceMicros: Math.max(0, micros(o.balanceMicros)),
    grantedMicros: Math.max(0, micros(o.grantedMicros)),
    usedMicros: Math.max(0, micros(o.usedMicros)),
    member:
      m && typeof m.period === 'string'
        ? {
            period: m.period,
            grantedMicros: Math.max(0, micros(m.grantedMicros)),
            usedMicros: Math.max(0, micros(m.usedMicros)),
            resetsAt: typeof m.resetsAt === 'string' ? m.resetsAt : '',
          }
        : null,
    paused: o.paused === true,
    models: models(o.models),
  }
}

/** A `CreditError` from an error code the relay or the desktop shell answered with. */
export function creditErrorFrom(code: unknown, status?: number): CreditError {
  if (code === 'notConfigured' || code === 'unauthorized' || code === 'network') return new CreditError(code)
  return new CreditError('server', status === undefined ? undefined : `The sync server answered ${status}.`)
}

export class RelayCredit implements Credit {
  constructor(
    private readonly relayUrl: string,
    private readonly token: string,
    private readonly fetchImpl: Fetch = (...args) => fetch(...args),
  ) {}

  async balance(): Promise<CreditBalance> {
    let res: Response
    try {
      res = await this.fetchImpl(new URL('/v1/credit', this.relayUrl), {
        headers: { authorization: `Bearer ${this.token}` },
      })
    } catch (e) {
      throw new CreditError('network', `Could not reach the sync server (${String(e)}).`)
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) throw creditErrorFrom(json.error, res.status)
    return parseCreditBalance(json)
  }
}

const NO_OFFER: CreditOffer = { enabled: false, grantMicros: 0, memberMonthlyMicros: 0, models: [] }

/** Each level's monthly allowance from the relay's JSON; undefined when it sent none. */
function levels(v: unknown): CreditOffer['levels'] {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, { monthlyMicros?: unknown } | undefined>
  const of = (l: PlanLevel) => ({ monthlyMicros: Math.max(0, micros(o[l]?.monthlyMicros)) })
  return { sync: of('sync'), pro: of('pro'), max: of('max') }
}

/** An offer from the relay's JSON; nothing on offer when it is not one. */
export function parseCreditOffer(json: unknown): CreditOffer {
  const o = (json ?? {}) as Record<string, unknown>
  const astraAgent = o.astraAgent === true
  const decisions = o.decisions === true
  if (o.enabled !== true) {
    // Astra Agent and topology decisions can be on where Claude credit is not.
    return astraAgent || decisions
      ? { ...NO_OFFER, ...(astraAgent ? { astraAgent } : {}), ...(decisions ? { decisions } : {}) }
      : NO_OFFER
  }
  const lv = levels(o.levels)
  return {
    enabled: true,
    grantMicros: Math.max(0, micros(o.grantMicros)),
    memberMonthlyMicros: Math.max(0, micros(o.memberMonthlyMicros)),
    ...(lv ? { levels: lv } : {}),
    ...(astraAgent ? { astraAgent } : {}),
    ...(decisions ? { decisions } : {}),
    models: models(o.models),
  }
}

/**
 * What a relay offers, without signing in. Never rejects: a relay that cannot be reached, or one from before
 * credit existed, offers nothing, so an app only promises credit it can see.
 */
export async function creditOffer(
  relayUrl: string,
  fetchImpl: Fetch = (...args) => fetch(...args),
): Promise<CreditOffer> {
  try {
    const res = await fetchImpl(new URL('/v1/credit/offer', relayUrl))
    if (!res.ok) return NO_OFFER
    return parseCreditOffer(await res.json())
  } catch {
    return NO_OFFER
  }
}

/** The models offered before a relay has said which it covers. */
export const DEFAULT_CREDIT_MODELS: CreditModel[] = [
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', default: true },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', default: false },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', default: false },
]

/** Credit for the demo workspace and for tests: a balance you set, or an error to answer with. */
export class MockCredit implements Credit {
  private current: CreditBalance
  /** Set to make `balance()` reject. */
  error: CreditError | null = null

  constructor(balance: Partial<CreditBalance> = {}) {
    this.current = {
      balanceMicros: 4_120_000,
      grantedMicros: ASTRA_CREDIT.grantMicros,
      usedMicros: 880_000,
      member: null,
      paused: false,
      models: DEFAULT_CREDIT_MODELS,
      ...balance,
    }
  }

  set(balance: Partial<CreditBalance>): void {
    this.current = { ...this.current, ...balance }
  }

  async balance(): Promise<CreditBalance> {
    if (this.error) throw this.error
    return this.current
  }
}

/** Everything the person was given for now: the grant, plus this month's allowance. */
export function creditTotalMicros(b: CreditBalance): number {
  return b.grantedMicros + (b.member?.grantedMicros ?? 0)
}

/** True when there is nothing left to spend. */
export function creditUsedUp(b: CreditBalance): boolean {
  return b.balanceMicros <= 0
}

/** What is left of this month's member allowance. */
export function memberCreditLeft(b: CreditBalance): number {
  return b.member ? Math.max(0, b.member.grantedMicros - b.member.usedMicros) : 0
}

/**
 * True when a request would be paid right now: there is a balance, and it is not all in a grant the sync server
 * has paused for today (a member's allowance is never paused).
 */
export function creditSpendable(b: CreditBalance): boolean {
  if (b.balanceMicros <= 0) return false
  return !b.paused || memberCreditLeft(b) > 0
}

/**
 * Micro-USD as dollars and cents, rounded down so a balance never reads as more than it is: "$4.12". Whole
 * dollars drop the cents when `whole` is set ("$5"). Something under a cent reads "under $0.01".
 */
export function formatCredit(microUsd: number, options: { whole?: boolean } = {}): string {
  const m = Math.max(0, Math.trunc(microUsd))
  if (m > 0 && m < 10_000) return 'under $0.01'
  const cents = Math.floor(m / 10_000)
  const dollars = Math.floor(cents / 100)
  const rest = cents % 100
  if (options.whole && rest === 0) return `$${dollars}`
  return `$${dollars}.${String(rest).padStart(2, '0')}`
}

/** "$4.12 of $5.00". */
export function creditSummary(b: CreditBalance): string {
  return `${formatCredit(b.balanceMicros)} of ${formatCredit(creditTotalMicros(b))}`
}

/** A plain-language reason the balance could not be read. */
export function explainCreditError(e: unknown): string {
  const code = e instanceof CreditError ? e.code : 'server'
  switch (code) {
    case 'notConfigured':
      return 'Astra credit is not available on this sync server.'
    case 'unauthorized':
      return 'Your session has ended. Sign in again to use your credit.'
    case 'network':
      return 'Could not reach the sync server to read your credit. Check your connection.'
    default:
      return 'Could not read your credit. Try again in a moment.'
  }
}

/** How close the credit is to running out, for a usage meter. */
export type CreditUsageLevel = 'ok' | 'low' | 'out'

/** The share of the credit left at or under which a meter warns. */
export const CREDIT_LOW_FRACTION = 0.2

/** What has been spent of everything the person was given for now, as one meter reads it. */
export interface CreditUsage {
  usedMicros: number
  /** The grant plus this month's allowance. */
  totalMicros: number
  leftMicros: number
  /** How much of the total is spent, from 0 to 1. */
  fraction: number
  level: CreditUsageLevel
}

/**
 * The balance as a usage meter: spent of given (the grant plus a member's allowance for the month). Reads `out`
 * when nothing can be spent right now, a paused grant included, and `low` at a fifth or less left.
 */
export function creditUsage(b: CreditBalance): CreditUsage {
  const totalMicros = creditTotalMicros(b)
  const leftMicros = Math.min(Math.max(0, b.balanceMicros), totalMicros)
  const usedMicros = totalMicros - leftMicros
  const fraction = totalMicros > 0 ? usedMicros / totalMicros : 1
  const level: CreditUsageLevel = !creditSpendable(b)
    ? 'out'
    : leftMicros <= totalMicros * CREDIT_LOW_FRACTION
      ? 'low'
      : 'ok'
  return { usedMicros, totalMicros, leftMicros, fraction, level }
}
