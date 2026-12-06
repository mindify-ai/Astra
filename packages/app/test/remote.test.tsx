import {
  type Auth,
  AuthError,
  demoSeed,
  MockAuth,
  MockClient,
  MockGithub,
  type Session,
  starterSeed,
} from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostAccount } from '../src'

describe('attaching agents to runner nodes', () => {
  it('lists this machine and the server node, and connects an agent on the server', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/setup/agents' }} />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'OpenCode' }))
    const runsOn = screen.getByRole('group', { name: 'Runs on' })
    expect(within(runsOn).getByRole('radio', { name: /This machine/ })).toHaveProperty('checked', true)
    await user.click(within(runsOn).getByRole('radio', { name: /build-01/ }))
    await user.click(screen.getByRole('button', { name: 'Connect agent' }))

    expect(await screen.findByText('Connected on build-01')).toBeTruthy()
    expect(client.getState().agents['a-opencode']).toMatchObject({
      nodeId: 'n-build-01',
      runsOn: 'server',
      status: 'connected',
    })
    expect(screen.getByText(/· on build-01/)).toBeTruthy()
  })

  it('a workspace on a sync server starts from the catalog, and says when no runner node has joined', async () => {
    const empty = { ...starterSeed, entities: [] }
    const client = new MockClient({ seed: empty, latency: 0 })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/setup/agents' }} />)

    expect(await screen.findByRole('button', { name: 'Claude Code' })).toBeTruthy()
    expect(screen.getByText(/No runner node has joined this workspace yet/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Connect agent' })).toHaveProperty('disabled', true)
  })
})

describe('command agents on the Connect screen', () => {
  it('shows an ACP server saved as a plain command as ACP, and saves it that way', async () => {
    const seed = {
      ...demoSeed,
      entities: demoSeed.entities.map((e) =>
        e.kind === 'agent' && e.id === 'a-opencode'
          ? { ...e, adapter: { type: 'command' as const, command: 'opencode', args: ['acp', ''] } }
          : e,
      ),
    }
    const client = new MockClient({ seed, latency: 0, nodeId: 'n-mark-desktop' })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/setup/agents' }} />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'OpenCode' }))
    expect((screen.getByLabelText('Command') as HTMLInputElement).value).toBe('opencode acp')
    expect((screen.getByLabelText('Speaks') as HTMLSelectElement).value).toBe('acp')
    await user.click(screen.getByRole('button', { name: 'Connect agent' }))
    await waitFor(() => expect(client.getState().agents['a-opencode']?.status).toBe('connected'))
    expect(client.getState().agents['a-opencode']?.adapter).toEqual({
      type: 'acp',
      command: 'opencode',
      args: ['acp'],
    })
  })

  it('keeps what you type, spaces and all, and switches to ACP for an ACP server', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/setup/agents' }} />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Custom command' }))
    await user.selectOptions(screen.getByLabelText('Speaks'), 'command')
    const input = screen.getByLabelText('Command') as HTMLInputElement
    await user.clear(input)
    await user.type(input, 'gemini  --experimental-acp ')
    expect(input.value).toBe('gemini  --experimental-acp ')
    expect((screen.getByLabelText('Speaks') as HTMLSelectElement).value).toBe('acp')
    await user.click(screen.getByRole('button', { name: 'Connect agent' }))
    await waitFor(() => expect(client.getState().agents['a-custom']?.status).toBe('connected'))
    expect(client.getState().agents['a-custom']?.adapter).toEqual({
      type: 'acp',
      command: 'gemini',
      args: ['--experimental-acp'],
    })
  })
})

describe('signing in to sync', () => {
  const session: Session = {
    token: 'demo',
    workspaceId: 'ws-mindify',
    person: { kind: 'person', id: 'p-lin', name: 'Lin Park', initials: 'LP' },
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  }
  /** A sync server with Astra accounts: sign up or log in in the browser. */
  const memberAuth = (): Auth => ({
    start: () => Promise.reject(new AuthError('network')),
    poll: () => Promise.reject(new AuthError('network')),
    memberSignIn: async () => session,
  })
  const account = (signIn: HostAccount['signIn']): HostAccount => ({
    server: 'sync.example.com',
    person: null,
    auth: memberAuth,
    signIn,
  })

  it('signs in to the sync server with an Astra account only, never with GitHub', async () => {
    const signIn = vi.fn<(server: string, s: Session) => Promise<void>>(async () => {})
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/' }}
        host={{ account: account(signIn) }}
      />,
    )
    const user = userEvent.setup()
    // No GitHub on this device (a phone): signing in to sync comes first.
    await user.click(await screen.findByRole('link', { name: 'Sign in to sync →' }))
    expect(screen.getByLabelText('Sync server')).toHaveProperty('value', 'sync.example.com')
    expect(screen.getByText(/Signing in with GitHub is separate/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Continue with GitHub/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Sign up or log in →' }))

    await vi.waitFor(() => expect(signIn).toHaveBeenCalledOnce(), { timeout: 3000 })
    expect(signIn.mock.calls[0]?.[0]).toBe('https://sync.example.com')
    expect(signIn.mock.calls[0]?.[1].workspaceId).toBe('ws-mindify')
  })

  it('Sign in to become a member keeps the sign-up across the restart, so the app continues to Stripe', async () => {
    const signIn = vi.fn<(server: string, s: Session) => Promise<void>>(async () => {
      // The app restarts here; the sign-up is already kept.
      expect(localStorage.getItem('astra.memberSignUp')).toMatch(/^\d+$/)
    })
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/signin?next=member' }}
        host={{ account: account(signIn) }}
      />,
    )
    const user = userEvent.setup()
    expect(await screen.findByText(/to become an Astra Member/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Sign up or log in →' }))
    await vi.waitFor(() => expect(signIn).toHaveBeenCalledOnce(), { timeout: 3000 })
    localStorage.removeItem('astra.memberSignUp')
  })

  it('a plain sign-in to sync keeps no sign-up', async () => {
    const signIn = vi.fn<(server: string, s: Session) => Promise<void>>(async () => {})
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/signin' }}
        host={{ account: account(signIn) }}
      />,
    )
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Sign up or log in →' }))
    await vi.waitFor(() => expect(signIn).toHaveBeenCalledOnce(), { timeout: 3000 })
    expect(localStorage.getItem('astra.memberSignUp')).toBeNull()
  })

  it('offers goastra.cloud.run by default, needs a valid address, and can stay local', async () => {
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/signin' }}
        host={{ account: { ...account(async () => {}), server: '' } }}
      />,
    )
    const user = userEvent.setup()
    const field = await screen.findByLabelText('Sync server')
    const button = () => screen.getByRole('button', { name: 'Sign up or log in →' })
    expect(field).toHaveProperty('value', 'https://goastra.cloud.run')
    expect(button()).toHaveProperty('disabled', false)
    await user.clear(field)
    expect(button()).toHaveProperty('disabled', true)
    expect(screen.queryByRole('button', { name: /Continue with GitHub/ })).toBeNull()
    await user.type(field, 'https://')
    expect(button()).toHaveProperty('disabled', true)
    await user.type(field, 'sync.example.com')
    expect(button()).toHaveProperty('disabled', false)

    await user.click(screen.getByRole('link', { name: 'Open a local folder' }))
    expect((await screen.findAllByText(/local folder/i)).length).toBeGreaterThan(0)
    expect(screen.queryByLabelText('Sync server')).toBeNull()
  })

  it('without the capability (web), Continue with GitHub goes straight to repositories', async () => {
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/' }} />)
    const link = await screen.findByRole('link', { name: 'Continue with GitHub →' })
    expect(link.getAttribute('href')).toContain('/setup/repo')
  })
})

describe('GitHub on this machine (desktop app)', () => {
  const account = (signIn: HostAccount['signIn']): HostAccount => ({
    server: 'https://goastra.cloud.run',
    person: null,
    auth: () => new MockAuth(undefined, 1),
    signIn,
  })

  it('signs in with GitHub only, never to the sync server', async () => {
    const signIn = vi.fn<(server: string, s: Session) => Promise<void>>(async () => {})
    const github = new MockGithub(null, new MockAuth(undefined, 1))
    const afterSignIn = vi.fn()
    github.afterSignIn = afterSignIn
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/' }}
        host={{ account: account(signIn), github }}
      />,
    )
    const user = userEvent.setup()
    // Both are offered, separately.
    expect((await screen.findByRole('link', { name: 'Sign in to sync' })).getAttribute('href')).toMatch(
      /\/signin$/,
    )
    await user.click(screen.getByRole('link', { name: 'Continue with GitHub →' }))
    expect(await screen.findByLabelText('Your code')).toBeTruthy()
    expect(
      screen.getByText(/to let Astra see your profile and list and clone your repositories/),
    ).toBeTruthy()
    expect(screen.getByText(/does not sign you in to sync/)).toBeTruthy()
    expect(screen.queryByLabelText('Sync server')).toBeNull()
    await vi.waitFor(() => expect(afterSignIn).toHaveBeenCalledOnce(), { timeout: 3000 })
    expect(signIn).not.toHaveBeenCalled()
  })

  it('lists your repositories and clones one into the workspace in one click', async () => {
    const github = new MockGithub('octocat')
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/setup/repo?source=github' }}
        host={{ github, pickFolder: async () => '/Users/you/Code' }}
      />,
    )
    const user = userEvent.setup()
    const list = await screen.findByRole('list', { name: 'GitHub repositories' })
    expect(within(list).getByText('octo-org/payments')).toBeTruthy()
    expect(within(list).getByText('PRIVATE')).toBeTruthy()
    expect(screen.getByText(/@octocat/)).toBeTruthy()

    await user.type(screen.getByRole('searchbox', { name: 'Search repositories' }), 'pay')
    expect(within(list).queryByText('octocat/hello-world')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Change' }))
    await user.click(screen.getByRole('button', { name: 'Clone octo-org/payments' }))
    expect(await screen.findByText('Cloned octo-org/payments into ~/Code/payments')).toBeTruthy()
    expect(github.cloned).toEqual(['octo-org/payments'])
    const repo = client.getState().repositories['r-gh-octo-org-payments']
    expect(repo).toMatchObject({
      name: 'octo-org/payments',
      source: 'github',
      defaultBranch: 'trunk',
      path: '/Users/you/Code/payments',
      remoteUrl: 'https://github.com/octo-org/payments.git',
    })
    // Added and selected: on to connecting agents.
    expect(screen.getByRole('button', { name: 'Selected' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Continue →' })).toHaveProperty('disabled', false)
  })

  it('offers to sign in when GitHub is not signed in on this machine', async () => {
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/setup/repo?source=github' }}
        host={{ github: new MockGithub(null) }}
      />,
    )
    const link = await screen.findByRole('link', { name: 'Sign in with GitHub →' })
    expect(link.getAttribute('href')).toContain('/signin/github')
  })
})
