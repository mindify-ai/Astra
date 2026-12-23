import { describe, expect, it, vi } from 'vitest'
import {
  explainWorkspaceError,
  inviteCodeFrom,
  inviteLink,
  MockWorkspaces,
  RelayWorkspaces,
  type Session,
  savePendingInvite,
  takePendingInvite,
  WorkspaceError,
  workspacesHost,
} from '../src'

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

const calls = (f: typeof fetch) => (f as unknown as ReturnType<typeof vi.fn>).mock.calls
const CODE = 'eyJhbGciOiJIUzI1NiJ9.eyJ3cyI6IndzLWdoLWFsaWNlIn0.c2lnbmF0dXJl'

const session = (workspaceId: string): Session => ({
  token: `tok-${workspaceId}`,
  workspaceId,
  person: { kind: 'person', id: 'p-gh-bob', name: 'Bob', initials: 'BO' },
  expiresAt: '2099-01-01T00:00:00Z',
})

describe('RelayWorkspaces', () => {
  it('lists, switches, invites and accepts with the session token', async () => {
    const list = { workspaces: [{ id: 'ws-gh-bob', name: 'Bob', role: 'owner' }], current: 'ws-gh-bob' }
    let f = reply(200, list)
    expect(await new RelayWorkspaces('https://sync.example.com', 'tok', f).list()).toEqual(list)
    let [url, init] = calls(f)[0]!
    expect(String(url)).toBe('https://sync.example.com/v1/workspaces')
    expect(init.method).toBe('GET')
    expect(init.headers.authorization).toBe('Bearer tok')

    f = reply(200, { session: session('ws-gh-alice') })
    const w = new RelayWorkspaces('https://sync.example.com', 'tok', f)
    expect((await w.switchTo('ws-gh-alice')).workspaceId).toBe('ws-gh-alice')
    ;[url, init] = calls(f)[0]!
    expect(String(url)).toBe('https://sync.example.com/v1/workspaces/switch')
    expect(JSON.parse(init.body)).toEqual({ workspaceId: 'ws-gh-alice' })

    expect((await w.accept(CODE)).workspaceId).toBe('ws-gh-alice')
    ;[url, init] = calls(f)[1]!
    expect(String(url)).toBe('https://sync.example.com/v1/invites/accept')
    expect(JSON.parse(init.body)).toEqual({ code: CODE })

    const invite = { code: CODE, url: null, workspaceId: 'ws-gh-bob', expiresAt: '2099-01-01T00:00:00Z' }
    f = reply(200, invite)
    expect(
      await new RelayWorkspaces('https://sync.example.com', 'tok', f).createInvite('m-1', 'watch'),
    ).toEqual(invite)
    expect(JSON.parse(calls(f)[0]![1].body)).toEqual({ missionId: 'm-1', access: 'watch' })
  })

  it('previews a link without accepting when the person declines', async () => {
    const f = reply(200, { workspaceId: 'ws-a', inviterId: 'p-a' })
    const consent = vi.fn(() => false)
    const w = new RelayWorkspaces('https://sync.example.com', 'tok', f)
    expect(await w.confirmInvite(CODE, consent)).toBeNull()
    expect(consent).toHaveBeenCalledWith(expect.stringMatching(/ws-a.*p-a/))
    expect(calls(f)).toHaveLength(1)
    const [url, init] = calls(f)[0]!
    expect(url.pathname).toBe('/v1/invites/preview')
    expect(JSON.parse(init.body)).toEqual({ code: CODE })
    expect(init.headers.authorization).toBe('Bearer tok')
  })

  it('requires a valid preview and consent before accepting the same code', async () => {
    const consent = vi.fn(() => true)
    const invalid = new RelayWorkspaces(
      'https://sync.example.com',
      'tok',
      reply(400, { error: 'invalidInvite' }),
    )
    await expect(invalid.confirmInvite(CODE, consent)).rejects.toMatchObject({ code: 'invalidInvite' })
    expect(consent).not.toHaveBeenCalled()
    const f = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ workspaceId: 'ws-a', inviterId: 'p-a' }))
      .mockResolvedValueOnce(Response.json({ session: session('ws-a') }))
      .mockResolvedValueOnce(Response.json({ revoked: true }))
    const w = new RelayWorkspaces('https://sync.example.com', 'tok', f)
    expect(await w.confirmInvite(CODE, consent)).toEqual(session('ws-a'))
    expect(consent).toHaveBeenCalledOnce()
    await w.revokeInvites()
    expect(f.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/v1/invites/preview',
      '/v1/invites/accept',
      '/v1/invites/revoke',
    ])
    expect(f.mock.calls[0]![1].body).toBe(f.mock.calls[1]![1].body)
  })

  it("maps the relay's errors", async () => {
    const cases: [number, string, string][] = [
      [401, 'unauthorized', 'unauthorized'],
      [403, 'notMember', 'notMember'],
      [403, 'ownerRequired', 'ownerRequired'],
      [403, 'invitesDisabled', 'invitesDisabled'],
      [400, 'invalidInvite', 'invalidInvite'],
      [500, 'internal', 'server'],
    ]
    for (const [status, error, code] of cases) {
      const w = new RelayWorkspaces('https://sync.example.com', 'tok', reply(status, { error }))
      await expect(w.accept(CODE)).rejects.toMatchObject({ code })
    }
    const offline = new RelayWorkspaces(
      'https://sync.example.com',
      'tok',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }) as unknown as typeof fetch,
    )
    await expect(offline.list()).rejects.toMatchObject({ code: 'network' })
    expect(explainWorkspaceError(new WorkspaceError('invalidInvite'))).toMatch(/not valid/)
  })
})

describe('invite links', () => {
  it('finds the code in a join link, an app link, or on its own', () => {
    expect(inviteCodeFrom(`https://app.astra.dev/#astraInvite=${CODE}`)).toBe(CODE)
    expect(inviteCodeFrom(`https://app.astra.dev/?astraInvite=${CODE}`)).toBe(CODE)
    expect(inviteCodeFrom(`astra://join?invite=${CODE}`)).toBe(CODE)
    expect(inviteCodeFrom(`  ${CODE}\n`)).toBe(CODE)
    expect(inviteCodeFrom('https://app.astra.dev/settings')).toBeNull()
    expect(inviteCodeFrom('not a code')).toBeNull()
    expect(inviteCodeFrom('')).toBeNull()
  })

  it('shares the web link when there is one, else the code', () => {
    const base = { code: CODE, workspaceId: 'ws', expiresAt: '' }
    expect(inviteLink({ ...base, url: 'https://app/?astraInvite=x' })).toBe('https://app/?astraInvite=x')
    expect(inviteLink({ ...base, url: null })).toBe(CODE)
  })

  it('keeps an invite across sign-in, once', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    })
    savePendingInvite(CODE)
    expect(takePendingInvite()).toBe(CODE)
    expect(takePendingInvite()).toBeNull()
    vi.unstubAllGlobals()
  })
})

describe('workspacesHost', () => {
  it('joins with a pasted link and opens the new session', async () => {
    const alice = new MockWorkspaces(session('ws-gh-alice'))
    const invite = await alice.createInvite()
    const opened: Session[] = []
    const host = workspacesHost(alice, (s) => {
      opened.push(s)
    })
    const link = await host.invite('m-1', 'steer')
    expect(link).toMatch(/^mock\./)
    await host.join(`https://app.astra.dev/?astraInvite=${invite.code}`)
    await expect(host.join(invite.code)).rejects.toMatchObject({ code: 'invalidInvite' })
    await host.revokeInvites()
    await expect(host.join(link)).rejects.toMatchObject({ code: 'invalidInvite' })
    await host.join(await host.invite(null, null))
    expect(opened.map((s) => s.workspaceId)).toEqual(['ws-gh-alice', 'ws-gh-alice'])
    await expect(host.join('nonsense')).rejects.toMatchObject({ code: 'invalidInvite' })
    await expect(host.switchTo('ws-nope')).rejects.toMatchObject({ code: 'notMember' })
  })
})
