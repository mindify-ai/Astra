import { describe, expect, it, vi } from 'vitest'
import {
  BillingError,
  billingBeginUrl,
  billingReturn,
  clearPendingBilling,
  demoSeed,
  explainBillingError,
  isMember,
  MockClient,
  pendingBilling,
  RelayBilling,
  saveMemberSignUp,
  savePendingBilling,
  starterSeed,
  takeMemberSignUp,
  tauriBilling,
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
    expect(JSON.parse(init.body)).toEqual({ returnUrl: 'https://app.example.com/settings' })
  })

  it('opens the billing portal', async () => {
    const b = new RelayBilling(
      'https://sync.example.com',
      'tok',
      reply(200, { url: 'https://billing.stripe.com/p/1' }),
    )
    expect(await b.portal('https://app.example.com/settings')).toBe('https://billing.stripe.com/p/1')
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

  it("builds the desktop app's link through the relay", () => {
    expect(billingBeginUrl('https://sync.example.com', 'manage')).toBe(
      'https://sync.example.com/v1/billing/begin?action=manage',
    )
  })

  it("keeps the desktop app's link across sign-in until Stripe opens", () => {
    const kept = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k),
    })
    expect(pendingBilling()).toBeNull()
    savePendingBilling('upgrade')
    // Still there after a page reload, which reads it again.
    expect(pendingBilling()).toBe('upgrade')
    expect(pendingBilling()).toBe('upgrade')
    clearPendingBilling()
    expect(pendingBilling()).toBeNull()
    kept.set('astra.pendingBilling', 'success')
    expect(pendingBilling()).toBeNull()
    vi.unstubAllGlobals()
  })

  it("keeps the desktop app's member sign-up across its restart, once and for ten minutes", () => {
    const kept = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k),
    })
    expect(takeMemberSignUp(1_000)).toBe(false)
    saveMemberSignUp(1_000)
    expect(takeMemberSignUp(1_000 + 60_000)).toBe(true)
    // Taken: a later restart does not open Stripe again.
    expect(takeMemberSignUp(1_000 + 61_000)).toBe(false)
    // A sign-up that never finished is forgotten.
    saveMemberSignUp(1_000)
    expect(takeMemberSignUp(1_000 + 11 * 60_000)).toBe(false)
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
    expect(explainBillingError(new BillingError('alreadyPro'))).toBe('You are already an Astra Member.')
    expect(explainBillingError(new Error('?'))).toMatch(/Try again/)
  })
})

describe('tauriBilling', () => {
  it("has the shell open Stripe's page in the browser, and explains the shell's errors", async () => {
    const billing = tauriBilling()
    invoke.mockResolvedValueOnce(null)
    await billing.upgrade()
    expect(invoke).toHaveBeenLastCalledWith('billing_open', { action: 'upgrade' })
    invoke.mockResolvedValueOnce(null)
    await billing.manage()
    expect(invoke).toHaveBeenLastCalledWith('billing_open', { action: 'manage' })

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

  it('no longer connects the Astra agent on its own', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    await new Promise((r) => setTimeout(r, 10))
    expect(client.getState().agents['a-astra']?.status).toBe('notConnected')
  })
})
