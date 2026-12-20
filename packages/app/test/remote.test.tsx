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
    // A first launch opens on the account: one button, and the server it signs in to in a line.
    const button = await screen.findByRole('button', { name: 'Sign up or log in →' })
    expect(screen.getByText('Syncs with sync.example.com')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Continue with GitHub/ })).toBeNull()
    await user.click(button)

    await vi.waitFor(() => expect(signIn).toHaveBeenCalledOnce(), { timeout: 3000 })
    expect(signIn.mock.calls[0]?.[0]).toBe('https://sync.example.com')
    expect(signIn.mock.calls[0]?.[1].workspaceId).toBe('ws-mindify')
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
    const button = () => screen.getByRole('button', { name: 'Sign up or log in →' })
    // The server is a detail: said in a line, and a field only when you ask to change it.
    expect(await screen.findByText('Syncs with goastra.cloud.run')).toBeTruthy()
    expect(screen.queryByLabelText('Sync server')).toBeNull()
    expect(button()).toHaveProperty('disabled', false)
    await user.click(screen.getByRole('button', { name: 'Change' }))
    const field = screen.getByLabelText('Sync server')
    expect(field).toHaveProperty('value', 'https://goastra.cloud.run')
    expect(document.activeElement).toBe(field)
    await user.clear(field)
    expect(button()).toHaveProperty('disabled', true)
    expect(screen.queryByRole('button', { name: /Continue with GitHub/ })).toBeNull()
    await user.type(field, 'https://')
    expect(button()).toHaveProperty('disabled', true)
    await user.type(field, 'sync.example.com')
    expect(button()).toHaveProperty('disabled', false)

    await user.click(screen.getByRole('link', { name: 'Use Astra without an account →' }))
    expect(await screen.findByRole('heading', { name: 'Choose a project.' })).toBeTruthy()
    expect(screen.queryByLabelText('Sync server')).toBeNull()
  })

  it('without a folder picker (web), says where agents run instead of offering a dead end', async () => {
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/' }} />)
    expect(await screen.findByRole('heading', { name: 'Choose a project.' })).toBeTruthy()
    const panel = screen.getByRole('region', { name: 'Agents run on your computer' })
    expect(within(panel).getByRole('link', { name: 'Get the desktop app →' }).getAttribute('href')).toMatch(
      /^https:\/\/github\.com\/mindify-ai\/Astra\/releases/,
    )
    expect(screen.queryByRole('button', { name: /Open a folder/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Clone from GitHub/ })).toBeNull()
  })

  it('goes Home by itself when a project opened on a computer arrives (web)', async () => {
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/' }} />)
    expect(await screen.findByRole('heading', { name: 'Choose a project.' })).toBeTruthy()
    await client.submit([
      {
        type: 'put',
        entity: {
          kind: 'repository',
          id: 'r-gateway',
          name: 'you/gateway',
          source: 'local',
          defaultBranch: 'main',
          path: '/Users/you/code/gateway',
          remoteUrl: null,
        },
      },
    ])
    expect(await screen.findByLabelText('Goal')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Choose a project.' })).toBeNull()
  })
})

describe('GitHub on this machine (desktop app)', () => {
  const account = (signIn: HostAccount['signIn']): HostAccount => ({
    server: 'https://goastra.cloud.run',
    person: null,
    auth: () => new MockAuth(undefined, 1),
    signIn,
  })

  it('signs in with GitHub in place, never to the sync server, and lists your repositories', async () => {
    const signIn = vi.fn<(server: string, s: Session) => Promise<void>>(async () => {})
    const github = new MockGithub(null, new MockAuth(undefined, 1))
    // Approving the code leaves this machine signed in to GitHub.
    const afterSignIn = vi.fn(() => github.signedInAs('octocat'))
    github.afterSignIn = afterSignIn
    const copy = vi.fn(async () => {})
    const openUrl = vi.fn()
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/' }}
        host={{ account: account(signIn), github, copy, openUrl, pickFolder: async () => null }}
      />,
    )
    const user = userEvent.setup()
    // The account comes first; GitHub is one of the two ways to choose a project, a step later.
    await user.click(await screen.findByRole('link', { name: 'Use Astra without an account →' }))
    expect(screen.getByRole('button', { name: /Open a folder/ })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /Clone from GitHub/ }))

    // No other screen: the code is here, already copied, with GitHub open in the browser.
    expect(await screen.findByLabelText('Your code')).toBeTruthy()
    expect(
      screen.getByText(/to let Astra see your profile and list and clone your repositories/),
    ).toBeTruthy()
    expect(copy).toHaveBeenCalledWith('WDJB-MJHT')
    expect(openUrl).toHaveBeenCalledWith('https://github.com/login/device')
    expect(screen.queryByLabelText('Sync server')).toBeNull()

    const list = await screen.findByRole('list', { name: 'GitHub repositories' }, { timeout: 3000 })
    expect(within(list).getByText('octocat/hello-world')).toBeTruthy()
    expect(afterSignIn).toHaveBeenCalledOnce()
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

    const search = screen.getByRole('searchbox', { name: 'Search GitHub repositories' })
    expect(document.activeElement).toBe(search)
    await user.type(search, 'pay')
    expect(within(list).queryByText('octocat/hello-world')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Change' }))
    expect(screen.getByText('Clones go to ~/Code')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Clone octo-org/payments' }))
    // The first project goes straight on: no agent is connected here, so Connect is next.
    expect(await screen.findByRole('heading', { name: 'Astra Agent' })).toBeTruthy()
    expect(github.cloned).toEqual(['octo-org/payments'])
    const repo = client.getState().repositories['r-gh-octo-org-payments']
    expect(repo).toMatchObject({
      name: 'octo-org/payments',
      source: 'github',
      defaultBranch: 'trunk',
      path: '/Users/you/Code/payments',
      remoteUrl: 'https://github.com/octo-org/payments.git',
    })
  })

  it('adds a later repository and stays, so you can add more', async () => {
    const github = new MockGithub('octocat')
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/setup/repo?source=github' }}
        host={{ github }}
      />,
    )
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Clone octocat/hello-world' }))
    expect(await screen.findByText('Cloned octocat/hello-world into ~/Astra/hello-world')).toBeTruthy()
    expect(client.getState().repositories['r-gh-octocat-hello-world']?.defaultBranch).toBe('main')
    // Cloned once: the row now selects it.
    expect(screen.getByRole('button', { name: 'Select octocat/hello-world' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Select a repository' })).toBeTruthy()
  })

  it('says so when GitHub cannot be reached, and can try again', async () => {
    const client = new MockClient({ seed: starterSeed, latency: 0 })
    const github = new MockGithub(null)
    const start = vi.spyOn(github.auth, 'start')
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/setup/repo?source=github' }}
        host={{ github }}
      />,
    )
    const user = userEvent.setup()
    const alert = await screen.findByRole('alert')
    expect(
      within(alert).getByText('Astra could not reach GitHub. Check your connection and try again.'),
    ).toBeTruthy()
    const calls = start.mock.calls.length
    await user.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(start.mock.calls.length).toBe(calls + 1)
    // Back to the two choices.
    await user.click(screen.getByRole('button', { name: '← Back' }))
    expect(screen.getByRole('button', { name: /Clone from GitHub/ })).toBeTruthy()
  })

  it('connects GitHub from Settings on its own page', async () => {
    const github = new MockGithub(null, new MockAuth(undefined, 1))
    const afterSignIn = vi.fn()
    github.afterSignIn = afterSignIn
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    render(
      <AstraApp client={client} platform="mac" history={{ memory: '/signin/github' }} host={{ github }} />,
    )
    expect(await screen.findByRole('heading', { name: 'Connect GitHub.' })).toBeTruthy()
    expect(await screen.findByLabelText('Your code')).toBeTruthy()
    expect(screen.getByText(/does not sign you in to sync/)).toBeTruthy()
    // Not a step of the way in.
    expect(screen.queryByRole('list', { name: 'Getting started' })).toBeNull()
    await vi.waitFor(() => expect(afterSignIn).toHaveBeenCalledOnce(), { timeout: 3000 })
  })
})
