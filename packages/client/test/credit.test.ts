import { describe, expect, it, vi } from 'vitest'
import {
  CreditError,
  creditOffer,
  creditSummary,
  creditTotalMicros,
  creditUsage,
  creditUsedUp,
  DEFAULT_CREDIT_MODELS,
  explainCreditError,
  formatCredit,
  MockCredit,
  parseCreditBalance,
  parseCreditOffer,
  RelayCredit,
  tauriCredit,
} from '../src'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

const balance = {
  enabled: true,
  balanceMicros: 4_120_000,
  grantedMicros: 5_000_000,
  usedMicros: 880_000,
  member: null,
  paused: false,
  models: DEFAULT_CREDIT_MODELS,
}

describe('RelayCredit', () => {
  it('reads the balance with the session token', async () => {
    const fetchImpl = reply(200, balance)
    const b = await new RelayCredit('https://sync.example.com', 'tok', fetchImpl).balance()
    expect(b.balanceMicros).toBe(4_120_000)
    expect(b.models[0]).toEqual({ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', default: true })
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(String(url)).toBe('https://sync.example.com/v1/credit')
    expect(init.headers.authorization).toBe('Bearer tok')
  })

  it("maps the relay's errors", async () => {
    const cases: [number, string, string][] = [
      [503, 'notConfigured', 'notConfigured'],
      [401, 'unauthorized', 'unauthorized'],
      [500, 'internal', 'server'],
      [429, 'rateLimited', 'server'],
    ]
    for (const [status, error, code] of cases) {
      const c = new RelayCredit('https://sync.example.com', 'tok', reply(status, { error }))
      await expect(c.balance()).rejects.toMatchObject({ code })
    }
    const offline = vi.fn(async () => {
      throw new TypeError('failed to fetch')
    }) as unknown as typeof fetch
    await expect(new RelayCredit('https://sync.example.com', 'tok', offline).balance()).rejects.toMatchObject(
      { code: 'network' },
    )
  })
})

describe('parseCreditBalance', () => {
  it('reads a member allowance', () => {
    const b = parseCreditBalance({
      ...balance,
      balanceMicros: 9_000_000,
      member: {
        period: '2026-12',
        grantedMicros: 5_000_000,
        usedMicros: 120_000,
        resetsAt: '2027-01-01T00:00:00Z',
      },
    })
    expect(b.member?.period).toBe('2026-12')
    expect(creditTotalMicros(b)).toBe(10_000_000)
    expect(creditSummary(b)).toBe('$9.00 of $10.00')
  })

  it('never turns a bad answer into money', () => {
    const b = parseCreditBalance({ balanceMicros: 'lots', grantedMicros: -5, models: [{ id: 1 }, null] })
    expect(b).toEqual({
      balanceMicros: 0,
      grantedMicros: 0,
      usedMicros: 0,
      member: null,
      paused: false,
      models: [],
    })
    expect(creditUsedUp(b)).toBe(true)
    expect(creditUsedUp(parseCreditBalance(null))).toBe(true)
  })
})

describe('creditOffer', () => {
  it('says what a relay offers without a session', async () => {
    const fetchImpl = reply(200, {
      enabled: true,
      grantMicros: 5_000_000,
      memberMonthlyMicros: 5_000_000,
      models: DEFAULT_CREDIT_MODELS,
    })
    const offer = await creditOffer('https://sync.example.com', fetchImpl)
    expect(offer.enabled).toBe(true)
    expect(offer.grantMicros).toBe(5_000_000)
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(String(url)).toBe('https://sync.example.com/v1/credit/offer')
    expect(init).toBeUndefined()
  })

  it('offers nothing when the relay has none, is older, or cannot be reached', async () => {
    const none = { enabled: false, grantMicros: 0, memberMonthlyMicros: 0, models: [] }
    expect(await creditOffer('https://sync.example.com', reply(200, none))).toEqual(none)
    expect(await creditOffer('https://sync.example.com', reply(404, {}))).toEqual(none)
    const offline = vi.fn(async () => {
      throw new TypeError('failed to fetch')
    }) as unknown as typeof fetch
    expect(await creditOffer('https://sync.example.com', offline)).toEqual(none)
  })
})

describe('parseCreditOffer', () => {
  it('reads each level’s monthly allowance and whether Astra Agent is offered', () => {
    const offer = parseCreditOffer({
      enabled: true,
      grantMicros: 5_000_000,
      memberMonthlyMicros: 5_000_000,
      levels: {
        sync: { monthlyMicros: 5_000_000 },
        pro: { monthlyMicros: 15_000_000 },
        max: { monthlyMicros: -1 },
      },
      astraAgent: true,
      models: DEFAULT_CREDIT_MODELS,
    })
    expect(offer.levels).toEqual({
      sync: { monthlyMicros: 5_000_000 },
      pro: { monthlyMicros: 15_000_000 },
      max: { monthlyMicros: 0 },
    })
    expect(offer.astraAgent).toBe(true)
  })

  it('keeps Astra Agent where Claude credit is off, and reads relays from before levels', () => {
    const agentOnly = parseCreditOffer({ enabled: false, astraAgent: true })
    expect(agentOnly.enabled).toBe(false)
    expect(agentOnly.astraAgent).toBe(true)
    const old = parseCreditOffer({ enabled: true, grantMicros: 5_000_000, memberMonthlyMicros: 5_000_000 })
    expect(old.levels).toBeUndefined()
    expect(old.astraAgent).toBeUndefined()
  })
})

describe('formatCredit', () => {
  it('rounds down to the cent', () => {
    expect(formatCredit(5_000_000)).toBe('$5.00')
    expect(formatCredit(5_000_000, { whole: true })).toBe('$5')
    expect(formatCredit(7_500_000, { whole: true })).toBe('$7.50')
    expect(formatCredit(4_129_999)).toBe('$4.12')
    expect(formatCredit(10_000)).toBe('$0.01')
    expect(formatCredit(9_999)).toBe('under $0.01')
    expect(formatCredit(0)).toBe('$0.00')
    expect(formatCredit(-3)).toBe('$0.00')
  })
})

describe('tauriCredit', () => {
  it('reads the balance through the shell', async () => {
    invoke.mockResolvedValueOnce(balance)
    expect((await tauriCredit().balance()).balanceMicros).toBe(4_120_000)
    expect(invoke).toHaveBeenCalledWith('credit_get')
  })

  it("maps the shell's errors", async () => {
    for (const [thrown, code] of [
      ['unauthorized', 'unauthorized'],
      ['notConfigured', 'notConfigured'],
      ['network', 'network'],
      ['anything else', 'server'],
    ]) {
      invoke.mockRejectedValueOnce(thrown)
      await expect(tauriCredit().balance()).rejects.toMatchObject({ code })
    }
  })
})

describe('MockCredit', () => {
  it('answers with the balance it was given, or the error', async () => {
    const credit = new MockCredit({ balanceMicros: 0 })
    expect(creditUsedUp(await credit.balance())).toBe(true)
    credit.set({ balanceMicros: 2_000_000, paused: true })
    expect(await credit.balance()).toMatchObject({ balanceMicros: 2_000_000, paused: true })
    credit.error = new CreditError('unauthorized')
    await expect(credit.balance()).rejects.toBe(credit.error)
    expect(explainCreditError(credit.error)).toMatch(/Sign in again/)
    expect(explainCreditError(new Error('x'))).toMatch(/Try again/)
  })
})

describe('creditUsage', () => {
  const member = {
    period: '2026-12',
    grantedMicros: 5_000_000,
    usedMicros: 1_500_000,
    resetsAt: '2027-01-01T00:00:00Z',
  }

  it('measures what is spent of the grant and the month’s allowance together', () => {
    const u = creditUsage(
      parseCreditBalance({ ...balance, balanceMicros: 7_500_000, usedMicros: 1_000_000, member }),
    )
    expect(u).toEqual({
      usedMicros: 2_500_000,
      totalMicros: 10_000_000,
      leftMicros: 7_500_000,
      fraction: 0.25,
      level: 'ok',
    })
  })

  it('warns at a fifth or less left, and reads out when nothing can be spent', () => {
    expect(creditUsage(parseCreditBalance({ ...balance, balanceMicros: 1_000_000 })).level).toBe('low')
    expect(creditUsage(parseCreditBalance({ ...balance, balanceMicros: 1_000_001 })).level).toBe('ok')
    const out = creditUsage(parseCreditBalance({ ...balance, balanceMicros: 0, usedMicros: 5_000_000 }))
    expect(out).toMatchObject({ usedMicros: 5_000_000, fraction: 1, level: 'out' })
    // A paused grant cannot be spent today; a member's allowance still can.
    expect(creditUsage(parseCreditBalance({ ...balance, paused: true })).level).toBe('out')
    expect(creditUsage(parseCreditBalance({ ...balance, paused: true, member })).level).toBe('ok')
  })

  it('never shows more left than was given, nor a negative balance', () => {
    expect(creditUsage(parseCreditBalance({ ...balance, balanceMicros: 9_000_000 })).usedMicros).toBe(0)
    expect(creditUsage(parseCreditBalance(null))).toMatchObject({
      usedMicros: 0,
      totalMicros: 0,
      fraction: 1,
      level: 'out',
    })
  })
})
