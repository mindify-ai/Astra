import { describe, expect, it, vi } from 'vitest'
import {
  BillingError,
  billingBeginUrl,
  billingReturn,
  demoSeed,
  enableAstraAgent,
  explainBillingError,
  isPro,
  MockClient,
  RelayBilling,
  starterSeed,
} from '../src'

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

  it('explains every error in plain words', () => {
    expect(explainBillingError(new BillingError('alreadyPro'))).toBe('You already have Astra Pro.')
    expect(explainBillingError(new Error('?'))).toMatch(/Try again/)
  })
})

describe('enableAstraAgent', () => {
  it('connects the Astra agent for a Pro member', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    expect(isPro(client.getState())).toBe(true)
    const outcome = await enableAstraAgent(client)
    expect(outcome?.ok).toBe(true)
    expect(client.getState().agents['a-astra']?.status).toBe('connected')
    // Already connected: nothing more to do.
    expect(await enableAstraAgent(client)).toBeNull()
  })

  it('does nothing without Pro', async () => {
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    expect(isPro(client.getState())).toBe(false)
    expect(await enableAstraAgent(client)).toBeNull()
    expect(client.getState().agents['a-astra']?.status).toBe('notConnected')
  })
})
