// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  AuthError,
  isAppRedirect,
  isLoopbackRedirect,
  isPhoneAppRedirect,
  PHONE_APP_CALLBACK,
  type RedirectDriver,
  RelayAuth,
  type Session,
} from '../src/auth'

const session: Session = {
  token: 't',
  workspaceId: 'ws-ck-user_1',
  person: { kind: 'person', id: 'p-ck-user_1', name: 'Lin Park', initials: 'LP' },
  expiresAt: '2099-01-01T00:00:00Z',
}

const sha256url = async (s: string) => {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  return btoa(String.fromCharCode(...d))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/** A relay with the Clerk endpoints, keeping the handoff challenge like the real one. */
function fakeRelay() {
  const calls: { path: string; body: Record<string, string> }[] = []
  let challenge = ''
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>
    calls.push({ path, body })
    const reply = (status: number, json: unknown) =>
      new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } })
    if (path === '/v1/auth/clerk/exchange')
      return body.token === 'clerk-ok' ? reply(200, { session }) : reply(401, { error: 'invalidToken' })
    if (path === '/v1/auth/clerk/handoff') {
      challenge = body.challenge ?? ''
      return reply(200, { url: `${body.redirect}?astraCode=one-time` })
    }
    if (path === '/v1/auth/redirect/exchange') {
      const ok = body.code === 'one-time' && (await sha256url(body.verifier ?? '')) === challenge
      return ok ? reply(200, { session }) : reply(400, { error: 'invalidCode' })
    }
    return reply(404, {})
  }) as typeof fetch
  return { fetchImpl, calls, setChallenge: (c: string) => (challenge = c) }
}

describe('Astra accounts (Clerk) through the relay', () => {
  it('trades a Clerk token for an Astra session, and says when the relay refuses it', async () => {
    const relay = fakeRelay()
    const auth = new RelayAuth('https://sync.example.com', relay.fetchImpl)
    expect(await auth.memberExchange('clerk-ok')).toEqual(session)
    await expect(auth.memberExchange('forged')).rejects.toMatchObject({ code: 'memberRejected' })
    expect(relay.calls[0]).toEqual({ path: '/v1/auth/clerk/exchange', body: { token: 'clerk-ok' } })
  })

  it('hands off only to a loopback address', async () => {
    const relay = fakeRelay()
    const auth = new RelayAuth('https://sync.example.com', relay.fetchImpl)
    expect(await auth.memberHandoff('clerk-ok', 'http://127.0.0.1:5000/callback', 'c'.repeat(43))).toBe(
      'http://127.0.0.1:5000/callback?astraCode=one-time',
    )
    await expect(auth.memberHandoff('clerk-ok', 'https://evil.example.com/', 'c'.repeat(43))).rejects.toThrow(
      AuthError,
    )
    expect(relay.calls).toHaveLength(1)
    expect(isLoopbackRedirect('http://localhost:1/x')).toBe(true)
    expect(isLoopbackRedirect('http://user@127.0.0.1:1/')).toBe(false)
    expect(isLoopbackRedirect('https://127.0.0.1/')).toBe(false)
  })

  it('hands off to the phone apps at their one callback', async () => {
    const auth = new RelayAuth('https://sync.example.com', fakeRelay().fetchImpl)
    expect(await auth.memberHandoff('clerk-ok', PHONE_APP_CALLBACK, 'c'.repeat(43))).toBe(
      `${PHONE_APP_CALLBACK}?astraCode=one-time`,
    )
    expect(isPhoneAppRedirect('http://127.0.0.1:1/')).toBe(false)
    for (const other of [
      'ai.mindify.astra:/signin/other',
      'ai.mindify.astra://evil/signin',
      'ai.mindify.astra.evil:/signin',
      'javascript:alert(1)',
    ])
      expect(isAppRedirect(other)).toBe(false)
  })

  it('desktop: opens the relay begin page, and trades the code the browser sends back', async () => {
    const relay = fakeRelay()
    const opened: string[] = []
    let deliver: (q: URLSearchParams) => void = () => {}
    const driver: RedirectDriver = {
      prepare: async () => ({
        redirectUri: 'http://127.0.0.1:5000/callback',
        wait: new Promise<URLSearchParams>((r) => {
          deliver = r
        }),
      }),
      open: (url) => opened.push(url),
    }
    const auth = new RelayAuth('https://sync.example.com', relay.fetchImpl, driver)
    const done = auth.memberSignIn?.()
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))
    const begin = new URL(opened[0] ?? '')
    expect(begin.origin + begin.pathname).toBe('https://sync.example.com/v1/auth/clerk/begin')
    expect(begin.searchParams.get('redirect')).toBe('http://127.0.0.1:5000/callback')
    // The browser signs in, the web app hands off with the challenge, the relay sends the code to the loopback.
    relay.setChallenge(begin.searchParams.get('challenge') ?? '')
    deliver(new URLSearchParams('astraCode=one-time'))
    expect(await done).toEqual(session)
  })

  it('is not offered on the web, which signs in on its own page', async () => {
    const { browserRedirect } = await import('../src/auth')
    expect(new RelayAuth('https://s.example.com', undefined, browserRedirect).memberSignIn).toBeUndefined()
    expect(new RelayAuth('https://s.example.com').memberSignIn).toBeUndefined()
  })
})
