import { describe, expect, it, vi } from 'vitest'
import memberPlans from '../../../fixtures/member-plans.json'
import {
  BillingError,
  billingBeginUrl,
  billingLevel,
  billingReturn,
  clearPendingBilling,
  demoSeed,
  explainBillingError,
  isMember,
  MEMBER_LEVELS,
  MockClient,
  memberOfferOf,
  onTrial,
  type Plan,
  parseMemberOffer,
  pendingBilling,
  pendingBillingLevel,
  planLevel,
  planName,
  planPrice,
  planStatus,
  RelayBilling,
  savePendingBilling,
  starterSeed,
  tauriBilling,
  trialDaysLeft,
  trialEndsWords,
  trialLevelOf,
  trialOffer,
  trialReminder,
} from '../src'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

describe('RelayBilling', () => {
  it('asks the relay for a Stripe Checkout page with the session token', async () => {
    const fetchImpl = reply(200, { url: 'https://checkout.stripe.com/c/pay/cs_1' })
    const b = new RelayBilling('https://sync.example.com', 'tok', fetchImpl)
    expect(await b.checkout('https://app.example.com/settings')).toBe(
      'https://checkout.stripe.com/c/pay/cs_1',
    )
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(String(url)).toBe('https://sync.example.com/v1/billing/checkout')
    expect(init.headers.authorization).toBe('Bearer tok')
    expect(JSON.parse(init.body)).toEqual({ returnUrl: 'https://app.example.com/settings', level: 'sync' })
  })

  it('opens the billing portal', async () => {
    const b = new RelayBilling(
      'https://sync.example.com',
      'tok',
      reply(200, { url: 'https://billing.stripe.com/p/1' }),
    )
    expect(await b.portal('https://app.example.com/settings')).toBe('https://billing.stripe.com/p/1')
  })

  it('asks the portal for its page to switch to the plan picked', async () => {
    const fetchImpl = reply(200, { url: 'https://billing.stripe.com/p/switch' })
    const b = new RelayBilling('https://sync.example.com', 'tok', fetchImpl)
    expect(await b.portal('https://app.example.com/settings', 'max')).toBe(
      'https://billing.stripe.com/p/switch',
    )
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(String(url)).toBe('https://sync.example.com/v1/billing/portal')
    expect(JSON.parse(init.body)).toEqual({ returnUrl: 'https://app.example.com/settings', level: 'max' })
  })

  it("maps the relay's errors", async () => {
    const cases: [number, string, string][] = [
      [503, 'notConfigured', 'notConfigured'],
      [401, 'unauthorized', 'unauthorized'],
      [400, 'badRedirect', 'badRedirect'],
      [409, 'alreadyPro', 'alreadyPro'],
      [404, 'noSubscription', 'noSubscription'],
      [502, 'providerError', 'server'],
    ]
    for (const [status, error, code] of cases) {
      const b = new RelayBilling('https://sync.example.com', 'tok', reply(status, { error }))
      await expect(b.checkout('https://app.example.com/')).rejects.toMatchObject({ code })
    }
    const offline = new RelayBilling(
      'https://sync.example.com',
      'tok',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }) as unknown as typeof fetch,
    )
    await expect(offline.portal('https://app.example.com/')).rejects.toMatchObject({ code: 'network' })
  })

  it('never sends the browser to a page that is not https', async () => {
    const b = new RelayBilling('https://sync.example.com', 'tok', reply(200, { url: 'javascript:alert(1)' }))
    await expect(b.checkout('https://app.example.com/')).rejects.toBeInstanceOf(BillingError)
  })
})

describe('billing links', () => {
  it('reads what a page load came back from', () => {
    expect(billingReturn('?astraBilling=success')).toBe('success')
    expect(billingReturn('?astraBilling=upgrade&x=1')).toBe('upgrade')
    expect(billingReturn('?astraBilling=other')).toBeNull()
    expect(billingReturn('')).toBeNull()
  })

  it("builds the desktop app's link through the relay, with the plan an upgrade is for", () => {
    expect(billingBeginUrl('https://sync.example.com', 'manage')).toBe(
      'https://sync.example.com/v1/billing/begin?action=manage',
    )
    expect(billingBeginUrl('https://sync.example.com', 'upgrade', 'max')).toBe(
      'https://sync.example.com/v1/billing/begin?action=upgrade&level=max',
    )
    expect(billingBeginUrl('https://sync.example.com', 'manage', 'max')).toBe(
      'https://sync.example.com/v1/billing/begin?action=manage',
    )
    expect(billingLevel('?astraBilling=upgrade&astraLevel=pro')).toBe('pro')
    expect(billingLevel('?astraLevel=gold')).toBeNull()
  })

  it("keeps the desktop app's link across sign-in until Stripe opens", () => {
    const kept = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k),
    })
    expect(pendingBilling()).toBeNull()
    savePendingBilling('upgrade', 'max')
    // Still there after a page reload, which reads it again.
    expect(pendingBilling()).toBe('upgrade')
    expect(pendingBilling()).toBe('upgrade')
    expect(pendingBillingLevel()).toBe('max')
    clearPendingBilling()
    expect(pendingBilling()).toBeNull()
    expect(pendingBillingLevel()).toBeNull()
    kept.set('astra.pendingBilling', 'success')
    expect(pendingBilling()).toBeNull()
    vi.unstubAllGlobals()
  })

  it('does without storage when the browser blocks it', () => {
    const blocked = () => {
      throw new Error('blocked')
    }
    vi.stubGlobal('sessionStorage', { getItem: blocked, setItem: blocked, removeItem: blocked })
    savePendingBilling('manage')
    expect(pendingBilling()).toBeNull()
    clearPendingBilling()
    vi.unstubAllGlobals()
  })

  it('explains every error in plain words', () => {
    expect(explainBillingError(new BillingError('alreadyPro'))).toBe(
      'You are already an Astra Member. Change your plan in Manage billing.',
    )
    expect(explainBillingError(new Error('?'))).toMatch(/Try again/)
  })
})

describe('tauriBilling', () => {
  it("has the shell open Stripe's page in the browser, and explains the shell's errors", async () => {
    const billing = tauriBilling()
    invoke.mockResolvedValueOnce(null)
    await billing.upgrade()
    expect(invoke).toHaveBeenLastCalledWith('billing_open', { action: 'upgrade', level: null })
    invoke.mockResolvedValueOnce(null)
    await billing.manage()
    expect(invoke).toHaveBeenLastCalledWith('billing_open', { action: 'manage', level: null })
    invoke.mockResolvedValueOnce(null)
    await billing.manage('pro')
    expect(invoke).toHaveBeenLastCalledWith('billing_open', { action: 'manage', level: 'pro' })

    invoke.mockRejectedValueOnce('alreadyPro')
    await expect(billing.upgrade()).rejects.toMatchObject({ name: 'BillingError', code: 'alreadyPro' })
    invoke.mockRejectedValueOnce('something else')
    await expect(billing.manage()).rejects.toMatchObject({ code: 'server' })
  })

  it('says so when the browser does not open', async () => {
    const billing = tauriBilling()
    invoke.mockRejectedValueOnce('notOpened')
    const failed = await billing.upgrade().catch((e: unknown) => e)
    expect(failed).toMatchObject({ name: 'BillingError', code: 'notOpened' })
    expect(explainBillingError(failed)).toMatch(/could not open your browser/i)
  })
})

describe('isMember', () => {
  it('is true on the paid plan and false without one', () => {
    expect(isMember(new MockClient({ seed: demoSeed, latency: 0 }).getState())).toBe(true)
    expect(isMember(new MockClient({ seed: starterSeed, latency: 0 }).getState())).toBe(false)
  })

  it('does not connect an agent on its own', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    await new Promise((r) => setTimeout(r, 10))
    expect(client.getState().agents['a-astra']?.status).toBe('notConnected')
  })
})

describe('membership levels', () => {
  const plan = (over: Partial<Plan>): Plan => ({
    kind: 'plan',
    id: 'p-me',
    personId: 'p-me',
    tier: 'pro',
    renewsAt: '2027-01-01T00:00:00Z',
    cancelAtPeriodEnd: false,
    level: 'sync',
    trialEndsAt: null,
    ...over,
  })
  const now = Date.parse('2026-12-14T12:00:00Z')

  it('names and prices each plan as the relay and Stripe do (fixtures/member-plans.json)', () => {
    expect(memberPlans.plans.map((p) => p.level)).toEqual(MEMBER_LEVELS.map((l) => l.level))
    for (const p of memberPlans.plans) {
      const level = p.level as Plan['level'] & string
      expect(planName(level)).toBe(p.name)
      expect(planPrice(level)).toBe(p.price)
      expect(MEMBER_LEVELS.find((l) => l.level === level)?.usd).toBe(p.usd)
      expect(`${planName(level)} · ${planPrice(level)}`).toBe(p.stripeNickname)
    }
  })

  it('sells Sync, Pro and Max for $10, $20 and $100, each with more credit', () => {
    expect(MEMBER_LEVELS.map((l) => [l.level, l.usd])).toEqual([
      ['sync', 10],
      ['pro', 20],
      ['max', 100],
    ])
    const credit = MEMBER_LEVELS.map((l) => l.monthlyCreditUsd)
    expect([...credit].sort((a, b) => a - b)).toEqual(credit)
  })

  it('reads the level of a plan, and plans from before levels as Sync', () => {
    expect(planLevel(plan({ level: 'max' }))).toBe('max')
    expect(planLevel(plan({ level: null }))).toBe('sync')
    expect(planLevel(plan({ tier: 'free', level: null }))).toBeNull()
    expect(planLevel(null)).toBeNull()
  })

  it('tells the no-card trial from a paid plan, and counts its days', () => {
    const ends = '2026-12-17T09:00:00Z'
    const trial = plan({ level: 'pro', trialEndsAt: ends, renewsAt: ends, cancelAtPeriodEnd: true })
    expect(onTrial(trial, now)).toBe(true)
    expect(trialDaysLeft(trial, now)).toBe(3)
    expect(onTrial(trial, Date.parse(ends) + 1)).toBe(false)
    expect(trialDaysLeft(trial, Date.parse(ends) + 1)).toBe(0)
    // Paying after a trial: the trial date stays, but it renews.
    expect(onTrial(plan({ trialEndsAt: ends, renewsAt: '2027-01-17T09:00:00Z' }), now)).toBe(false)
    expect(onTrial(plan({ tier: 'free', trialEndsAt: ends, renewsAt: null }), now)).toBe(false)
  })

  it('reminds a person on the trial to set up billing from three days out, and says when they would pay', () => {
    const trialEnding = (ms: number) => {
      const ends = new Date(now + ms).toISOString()
      return plan({ trialEndsAt: ends, renewsAt: ends, cancelAtPeriodEnd: true })
    }
    const hour = 3_600_000
    // Early in the trial there is nothing to say yet.
    expect(trialReminder(trialEnding(5 * 24 * hour), now)).toBeNull()
    // Three days out: subscribing now keeps the days left, and the first payment waits for the trial to end.
    expect(trialReminder(trialEnding(60 * hour), now)).toMatchObject({
      stage: 'soon',
      daysLeft: 3,
      level: 'sync',
      paysLater: true,
    })
    // Under two days: Stripe cannot hold the first payment that briefly, so the membership starts on the day.
    expect(trialReminder(trialEnding(40 * hour), now)).toMatchObject({
      stage: 'soon',
      daysLeft: 2,
      paysLater: false,
    })
    expect(trialReminder(trialEnding(5 * hour), now)).toMatchObject({
      stage: 'last',
      daysLeft: 1,
      paysLater: false,
    })
    // Over, paid for, or never on one: no reminder.
    expect(trialReminder(trialEnding(-hour), now)).toBeNull()
    expect(trialReminder(plan({ trialEndsAt: '2026-12-15T00:00:00Z' }), now)).toBeNull()
    expect(trialReminder(plan({ tier: 'free', level: null }), now)).toBeNull()
    expect(trialReminder(null, now)).toBeNull()
  })

  it('says when the trial ends in words, by the calendar in its last day', () => {
    const noon = new Date(2026, 11, 14, 12, 0).getTime()
    const at = (y: number, m: number, d: number, h: number) => new Date(y, m, d, h).toISOString()
    expect(trialEndsWords({ daysLeft: 3, endsAt: at(2026, 11, 17, 9) }, noon)).toBe('in 3 days')
    expect(trialEndsWords({ daysLeft: 2, endsAt: at(2026, 11, 16, 9) }, noon)).toBe('in 2 days')
    expect(trialEndsWords({ daysLeft: 1, endsAt: at(2026, 11, 15, 9) }, noon)).toBe('tomorrow')
    expect(trialEndsWords({ daysLeft: 1, endsAt: at(2026, 11, 14, 18) }, noon)).toBe('today')
  })

  it('puts a plan in one word for cohorts: free, trial, or the level paid for', () => {
    const ends = '2026-12-17T09:00:00Z'
    const trial = plan({ level: 'sync', trialEndsAt: ends, renewsAt: ends, cancelAtPeriodEnd: true })
    expect(planStatus(trial, now)).toBe('trial')
    // Its time is up, and the sync server has not said so yet.
    expect(planStatus(trial, Date.parse(ends) + 1)).toBe('free')
    expect(planStatus(plan({ tier: 'free', level: null, trialEndsAt: ends, renewsAt: null }), now)).toBe(
      'free',
    )
    expect(planStatus(plan({ level: 'pro', trialEndsAt: ends, renewsAt: '2027-01-17T09:00:00Z' }), now)).toBe(
      'pro',
    )
    // A paid plan that is ending keeps its level until it has ended.
    expect(planStatus(plan({ level: 'max', cancelAtPeriodEnd: true }), now)).toBe('max')
    expect(planStatus(null, now)).toBe('free')
  })

  it('reads what a relay sells, and nothing from one before levels', async () => {
    expect(parseMemberOffer({ enabled: true, levels: ['max', 'sync', 'gold'], trialDays: 7.9 })).toEqual({
      enabled: true,
      levels: ['sync', 'max'],
      trialDays: 7,
    })
    // The trial is of the plan the relay names; one that names none, or one unknown here, is read as Sync.
    const named = parseMemberOffer({
      enabled: true,
      levels: ['sync', 'pro'],
      trialDays: 7,
      trialLevel: 'pro',
    })
    expect(named.trialLevel).toBe('pro')
    expect(trialLevelOf(named)).toBe('pro')
    expect(trialLevelOf(parseMemberOffer({ enabled: true, levels: ['sync'], trialDays: 7 }))).toBe('sync')
    expect(
      trialLevelOf(parseMemberOffer({ enabled: true, levels: ['sync'], trialDays: 7, trialLevel: 'gold' })),
    ).toBe('sync')
    expect(trialLevelOf(null)).toBe('sync')
    expect(trialOffer()).toBe('Start with 7 days of Sync, free. No card.')
    expect(trialOffer(14, 'pro')).toBe('Start with 14 days of Pro, free. No card.')
    expect(parseMemberOffer({ enabled: true, levels: [] }).enabled).toBe(false)
    expect(parseMemberOffer({ enabled: false, levels: ['sync'] }).enabled).toBe(false)
    expect(parseMemberOffer(null).enabled).toBe(false)
    const fetchImpl = reply(200, { enabled: true, levels: ['sync', 'pro', 'max'], trialDays: 7 })
    expect(await memberOfferOf('https://sync.example.com', fetchImpl)).toEqual({
      enabled: true,
      levels: ['sync', 'pro', 'max'],
      trialDays: 7,
    })
    expect(String((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0])).toBe(
      'https://sync.example.com/v1/billing/offer',
    )
    expect((await memberOfferOf('https://old.example.com', reply(404, {}))).enabled).toBe(false)
    const down = vi.fn(async () => Promise.reject(new Error('down'))) as unknown as typeof fetch
    expect((await memberOfferOf('https://sync.example.com', down)).enabled).toBe(false)
  })

  it('checks out the plan chosen', async () => {
    const fetchImpl = reply(200, { url: 'https://checkout.stripe.com/c/pay/cs_2' })
    await new RelayBilling('https://sync.example.com', 'tok', fetchImpl).checkout(
      'https://a.example/s',
      'max',
    )
    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(JSON.parse(init.body)).toEqual({ returnUrl: 'https://a.example/s', level: 'max' })
  })
})
