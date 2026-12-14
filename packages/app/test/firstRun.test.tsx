import {
  type AgentSecretName,
  BUILTIN_AGENT_ID,
  type Connectivity,
  type CreditBalance,
  CreditError,
  DEFAULT_CREDIT_MODELS,
  demoSeed,
  MockAgentSecrets,
  MockAuth,
  MockClient,
  MockCredit,
  type Op,
  type SeedFile,
  starterSeed,
} from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'
import { defaultTeam } from '../src/team'

afterEach(() => window.localStorage.clear())

const OFFER = {
  enabled: true,
  grantMicros: 5_000_000,
  memberMonthlyMicros: 5_000_000,
  models: DEFAULT_CREDIT_MODELS,
}

/** A new workspace in the desktop app: the catalog, no repository, and this app as its own runner node. */
const firstRunSeed: SeedFile = {
  ...starterSeed,
  entities: [
    ...starterSeed.entities,
    {
      kind: 'node',
      id: 'n-browser',
      name: 'This computer',
      ownerId: starterSeed.me,
      platform: 'macos',
      startedAt: '2026-12-01T09:00:00Z',
    },
  ],
}

/** Records every op the UI submits, to prove a key never enters one. */
class RecordingClient extends MockClient {
  sent: Op[] = []
  protected override async send(ops: Op[]): Promise<void> {
    this.sent.push(...ops)
    return super.send(ops)
  }
}

interface Setup {
  signedIn?: boolean
  /** The sync server gives new accounts credit. */
  offer?: boolean
  /** The sync server sells memberships, with a no-card trial of this many days. */
  trialDays?: number
  balance?: Partial<CreditBalance>
  /** Keys already saved on this machine. */
  keys?: Partial<Record<AgentSecretName, string>>
  /** The sync server refuses to say what the balance is. */
  creditError?: CreditError
  path?: string
  seed?: SeedFile
  folder?: string | null
}

function mount(setup: Setup = {}) {
  const client = new RecordingClient({ seed: setup.seed ?? firstRunSeed, latency: 0 })
  const credit = new MockCredit({ balanceMicros: 5_000_000, usedMicros: 0, ...setup.balance })
  credit.error = setup.creditError ?? null
  const agentSecrets = new MockAgentSecrets(setup.keys)
  const pickFolder = vi.fn(async () =>
    setup.folder === undefined ? '/Users/you/code/gateway' : setup.folder,
  )
  const host: HostCapabilities = {
    account: {
      server: 'goastra.cloud.run',
      person: setup.signedIn ? { kind: 'person', id: 'p-me', name: 'Ada', initials: 'AD' } : null,
      auth: () => new MockAuth(),
      signIn: async () => {},
    },
    pickFolder,
    agentSecrets,
    credit: {
      balance: setup.signedIn ? () => credit.balance() : undefined,
      offer: async () => (setup.offer === false ? { ...OFFER, enabled: false } : OFFER),
      members:
        setup.trialDays === undefined
          ? undefined
          : async () => ({ enabled: true, levels: ['sync', 'pro', 'max'], trialDays: setup.trialDays ?? 0 }),
    },
  }
  const { unmount } = render(
    <AstraApp client={client} platform="mac" history={{ memory: setup.path ?? '/' }} host={host} />,
  )
  return { client, credit, agentSecrets, pickFolder, unmount, user: userEvent.setup() }
}

const builtin = (client: MockClient) => client.getState().agents[BUILTIN_AGENT_ID]

describe('first launch', () => {
  it('offers an account first where its credit runs the built-in agent', async () => {
    mount()
    const start = await screen.findByRole('link', { name: 'Start free →' })
    expect(start.getAttribute('href')).toMatch(/\/signin$/)
    expect(screen.getByText(/\$5 of Claude credit for the built-in agent\. No card\./)).toBeTruthy()
    // A folder without an account is still one click away, and GitHub is not the headline.
    expect(screen.getByRole('button', { name: 'Open a local folder' })).toBeTruthy()
    expect(screen.queryByText(/Continue with GitHub/)).toBeNull()
  })

  it('puts the Astra Member account first: signing up starts the free trial, then three plans', async () => {
    mount({ trialDays: 7 })
    const start = await screen.findByRole('link', { name: 'Start 7-day free trial →' })
    expect(start.getAttribute('href')).toMatch(/\/signin$/)
    expect(screen.getByRole('link', { name: 'Log in' }).getAttribute('href')).toMatch(/\/signin$/)
    expect(screen.getByText(/Your first 7 days of Pro are free, with no card/)).toBeTruthy()
    const plans = screen.getByRole('list', { name: 'Astra Member plans' })
    expect(within(plans).getByLabelText('Sync, $10 a month')).toBeTruthy()
    expect(within(plans).getByLabelText('Pro, $20 a month')).toBeTruthy()
    expect(within(plans).getByLabelText('Max, $100 a month')).toBeTruthy()
    expect(within(plans).getByText('Free for 7 days')).toBeTruthy()
    // Before signing in the cards only describe the plans.
    expect(within(plans).queryByRole('button')).toBeNull()
    // Astra without an account is still a line below.
    expect(screen.getByRole('button', { name: 'Open a local folder' })).toBeTruthy()
  })

  it('promises no credit on a sync server that gives none', async () => {
    mount({ offer: false })
    await screen.findByRole('link', { name: 'Sign in to sync →' })
    expect(screen.queryByText('Start free →')).toBeNull()
    expect(screen.queryByText(/Claude credit/)).toBeNull()
  })

  it('says what the account comes with on the sign-in screen', async () => {
    mount({ path: '/signin' })
    expect(await screen.findByText(/comes with \$5 of Claude credit for the built-in agent/)).toBeTruthy()
  })

  it('signed in: a folder is all it takes to reach the goal box with the agent connected', async () => {
    const { client, pickFolder, user } = mount({ signedIn: true })
    expect(await screen.findByText('Astra credit: $5.00 of $5.00')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Open a local folder →' }))
    expect(pickFolder).toHaveBeenCalledOnce()

    // Home, on the goal box, with the built-in agent connected by itself.
    const goal = await screen.findByRole('textbox', { name: 'Goal' })
    await waitFor(() => expect(builtin(client)?.status).toBe('connected'))
    expect(Object.values(client.getState().repositories).map((r) => r.name)).toEqual(['~/code/gateway'])
    await waitFor(() => expect(document.activeElement).toBe(goal))
    expect(screen.queryByText('No agent is connected')).toBeNull()
    expect(screen.getByRole('meter', { name: 'Astra credit' }).getAttribute('aria-valuetext')).toBe(
      '$5.00 of $5.00',
    )

    // One agent on its own builds: a planner alone would change nothing.
    await user.type(goal, 'Add a health check')
    await user.click(screen.getByRole('button', { name: 'Start mission →' }))
    await waitFor(() => expect(Object.keys(client.getState().missions)).toHaveLength(1))
    const agents = Object.values(client.getState().missionAgents)
    expect(agents.map((ma) => [ma.agentId, ma.role])).toEqual([[BUILTIN_AGENT_ID, 'builder']])
  })

  it('closing the folder dialog changes nothing', async () => {
    const { client, user } = mount({ signedIn: true, folder: null })
    await user.click(await screen.findByRole('button', { name: 'Open a local folder →' }))
    expect(Object.keys(client.getState().repositories)).toHaveLength(0)
    expect(builtin(client)?.status ?? 'notConnected').toBe('notConnected')
    expect(screen.getByRole('button', { name: 'Open a local folder →' })).toBeTruthy()
  })

  it('without credit or a key, a folder leads to Connect with the built-in agent open', async () => {
    const { client, user } = mount()
    await user.click(await screen.findByRole('button', { name: 'Open a local folder' }))
    expect(await screen.findByRole('heading', { name: 'Astra agent' })).toBeTruthy()
    expect(builtin(client)?.status ?? 'notConnected').toBe('notConnected')
    // The two ways to pay for it are in front of you.
    expect(screen.getByRole('link', { name: 'Sign in with an Astra account' })).toBeTruthy()
    expect(screen.getByLabelText('Your Anthropic API key (optional)')).toBeTruthy()
  })

  it('a key of your own runs the built-in agent without an account', async () => {
    const { client, user } = mount({ keys: { anthropic_api_key: 'sk-ant-test' } })
    await user.click(await screen.findByRole('button', { name: 'Open a local folder' }))
    await screen.findByRole('textbox', { name: 'Goal' })
    await waitFor(() => expect(builtin(client)?.status).toBe('connected'))
    expect(await screen.findByText('Astra agent · paid by your Anthropic key')).toBeTruthy()
  })

  it('choosing a repository from the list goes on the same way', async () => {
    const { client, user } = mount({ signedIn: true, path: '/setup/repo' })
    await screen.findByRole('heading', { name: 'Select a repository' })
    expect(screen.queryByText(/STEP 1 OF 2/)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Open a local folder' }))
    await screen.findByRole('textbox', { name: 'Goal' })
    await waitFor(() => expect(builtin(client)?.status).toBe('connected'))
  })
})

/** A workspace with a repository and no agent connected. */
const repoOnlySeed: SeedFile = {
  ...firstRunSeed,
  entities: [
    ...firstRunSeed.entities,
    {
      kind: 'repository',
      id: 'r-gateway',
      name: '~/code/gateway',
      source: 'local',
      defaultBranch: 'main',
      path: '/Users/you/code/gateway',
      remoteUrl: null,
    },
  ],
}

describe('Home with no agent connected', () => {
  it('does not start a mission nobody would work on, and offers the built-in agent', async () => {
    const { client, user } = mount({ signedIn: true, seed: repoOnlySeed })
    const goal = await screen.findByRole('textbox', { name: 'Goal' })
    await user.type(goal, 'Add a health check')
    const start = screen.getByRole('button', { name: 'Start mission →' }) as HTMLButtonElement
    expect(start.disabled).toBe(true)
    await user.keyboard('{Control>}{Enter}{/Control}')
    expect(Object.keys(client.getState().missions)).toHaveLength(0)

    await user.click(await screen.findByRole('button', { name: 'Use the Astra agent' }))
    await waitFor(() => expect(builtin(client)?.status).toBe('connected'))
    await waitFor(() => expect(start.disabled).toBe(false))
    expect(screen.queryByText('No agent is connected')).toBeNull()
    await user.click(start)
    await waitFor(() => expect(Object.keys(client.getState().missions)).toHaveLength(1))
  })

  it('points at an account or Connect when the built-in agent cannot be paid for', async () => {
    mount({ seed: repoOnlySeed })
    expect(await screen.findByText('No agent is connected')).toBeTruthy()
    expect(
      (await screen.findByRole('link', { name: 'Start free: $5 of Claude credit →' })).getAttribute('href'),
    ).toMatch(/\/signin$/)
    const notice = screen.getByText('No agent is connected').closest('[role="status"]') as HTMLElement
    expect(within(notice).getByRole('link', { name: 'Connect an agent →' }).getAttribute('href')).toMatch(
      /\/setup\/agents$/,
    )
    expect(screen.queryByRole('button', { name: 'Use the Astra agent' })).toBeNull()
  })

  it('offers goals to try until there is a mission', async () => {
    const { user } = mount({ signedIn: true, seed: repoOnlySeed })
    const goal = (await screen.findByRole('textbox', { name: 'Goal' })) as HTMLTextAreaElement
    await user.click(screen.getByRole('button', { name: /Find a function with no tests/ }))
    expect(goal.value).toMatch(/^Find a function with no tests/)
    expect(document.activeElement).toBe(goal)
  })

  it('a lone agent builds, whatever role it would take in a team', () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const s = client.getState()
    const one = Object.values(s.agents).find((a) => a.name === 'Claude Code')
    if (!one) throw new Error('the demo seed has Claude Code')
    const alone = {
      ...s,
      agents: { [one.id]: { ...one, status: 'connected' as const } },
    }
    expect(defaultTeam(alone, 'split').map((t) => t.role)).toEqual(['builder'])
    expect(defaultTeam(alone, 'race').map((t) => t.role)).toEqual(['builder'])
  })
})

describe('the built-in agent on Connect', () => {
  it('is the agent open on arrival, with its models and what pays for it', async () => {
    mount({
      signedIn: true,
      seed: repoOnlySeed,
      path: '/setup/agents',
      balance: { balanceMicros: 4_120_000, usedMicros: 880_000 },
    })
    expect(await screen.findByRole('heading', { name: 'Astra agent' })).toBeTruthy()
    const model = screen.getByLabelText('Model') as HTMLSelectElement
    expect([...model.options].map((o) => o.textContent)).toEqual(DEFAULT_CREDIT_MODELS.map((m) => m.name))
    expect(model.value).toBe(DEFAULT_CREDIT_MODELS.find((m) => m.default)?.id)
    const paid = screen.getByRole('group', { name: 'Paid by' })
    expect(
      (await within(paid).findByRole('meter', { name: 'Astra credit' })).getAttribute('aria-valuetext'),
    ).toBe('$4.12 of $5.00')
  })

  it('saves the model you choose and your own key, which never goes into an op', async () => {
    const { client, agentSecrets, user } = mount({ seed: repoOnlySeed, path: '/setup/agents' })
    await screen.findByRole('heading', { name: 'Astra agent' })
    await user.selectOptions(screen.getByLabelText('Model'), 'claude-opus-5-5')
    await user.type(screen.getByLabelText('Your Anthropic API key (optional)'), 'sk-ant-secret-value')
    await user.click(screen.getByRole('button', { name: 'Connect agent' }))
    await waitFor(() => expect(builtin(client)?.status).toBe('connected'))
    expect(builtin(client)?.adapter).toEqual({ type: 'opencode', model: 'claude-opus-5-5' })
    expect(agentSecrets.saved).toEqual(['anthropic_api_key'])
    expect(await agentSecrets.has('anthropic_api_key')).toBe(true)
    expect(JSON.stringify(client.getState())).not.toContain('sk-ant-secret-value')
    expect(client.sent.length).toBeGreaterThan(0)
    expect(JSON.stringify(client.sent)).not.toContain('sk-ant-secret-value')
    expect(await screen.findByText('Your Anthropic key, saved on this machine')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Forget the key' }))
    await waitFor(async () => expect(await agentSecrets.has('anthropic_api_key')).toBe(false))
    await waitFor(() => expect(screen.queryByText('Your Anthropic key, saved on this machine')).toBeNull())
  })
})

/** The built-in agent connected on this machine. */
const connectedSeed: SeedFile = {
  ...repoOnlySeed,
  entities: repoOnlySeed.entities.map((e) =>
    e.kind === 'agent' && e.id === BUILTIN_AGENT_ID
      ? { ...e, status: 'connected' as const, nodeId: 'n-browser' }
      : e,
  ),
}

describe('when the credit runs out', () => {
  const spent = { balanceMicros: 0, usedMicros: 5_000_000 }

  it('says so under the header, with the two ways on', async () => {
    mount({ signedIn: true, seed: connectedSeed, balance: spent })
    const strip = (await screen.findByText('Astra credit used up')).closest('[role="status"]') as HTMLElement
    expect(within(strip).getByText(/become an Astra Member for \$5 of credit each month/)).toBeTruthy()
    expect(
      within(strip).getByRole('link', { name: 'Add your Anthropic key →' }).getAttribute('href'),
    ).toMatch(/\/setup\/agents$/)
    expect(within(strip).getByRole('link', { name: 'Become a member →' }).getAttribute('href')).toMatch(
      /\/settings#membership$/,
    )
  })

  it('stays quiet while there is credit, or a key of your own', async () => {
    const first = mount({ signedIn: true, seed: connectedSeed })
    await screen.findByRole('meter', { name: 'Astra credit' })
    expect(screen.queryByText('Astra credit used up')).toBeNull()
    first.unmount()

    mount({ signedIn: true, seed: connectedSeed, balance: spent, keys: { anthropic_api_key: 'sk-ant-test' } })
    await screen.findByText('Astra agent · paid by your Anthropic key')
    expect(screen.queryByText('Astra credit used up')).toBeNull()
  })

  it('tells a paused grant from a spent one', async () => {
    mount({ signedIn: true, seed: connectedSeed, balance: { paused: true } })
    expect(await screen.findByText('Free credit paused today')).toBeTruthy()
    expect(screen.queryByText('Astra credit used up')).toBeNull()
  })
})

describe('credit in Settings', () => {
  it('shows the balance, and a member’s allowance for the month', async () => {
    mount({
      signedIn: true,
      seed: connectedSeed,
      path: '/settings',
      balance: {
        balanceMicros: 7_500_000,
        usedMicros: 1_000_000,
        member: {
          period: '2026-12',
          grantedMicros: 5_000_000,
          usedMicros: 1_500_000,
          resetsAt: '2027-01-01T00:00:00Z',
        },
      },
    })
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    expect(await within(section).findByText('$7.50 of $10.00 left')).toBeTruthy()
    expect(within(section).getByText(/\$3\.50 of \$5\.00 allowance, renews/)).toBeTruthy()
    // Every plan says what it adds to the credit each month.
    expect(within(section).getAllByText(/of Astra credit each month/)).toHaveLength(3)
  })

  it('says nothing about credit on a sync server that has none', async () => {
    mount({
      signedIn: true,
      seed: connectedSeed,
      path: '/settings',
      offer: false,
      creditError: new CreditError('notConfigured'),
    })
    const section = await screen.findByRole('region', { name: 'Astra Member' })
    // Long enough for the refusal to arrive.
    await screen.findByRole('region', { name: 'Account' })
    expect(within(section).queryByText(/Astra credit/)).toBeNull()
    expect(screen.queryByText('Astra credit used up')).toBeNull()
  })
})

describe('a free account', () => {
  class RelayClient extends MockClient {
    constructor(relay: Connectivity['relay']) {
      super({ seed: demoSeed, latency: 0 })
      this.setConnectivity({ online: true, relay })
    }
  }

  it('can put the sync notice away on this device', async () => {
    const mountFree = () =>
      render(<AstraApp client={new RelayClient('proRequired')} platform="mac" history={{ memory: '/' }} />)
    const first = mountFree()
    const strip = (await screen.findByText('Sync paused')).closest('[role="status"]') as HTMLElement
    expect(within(strip).getByText(/Your work stays on this device/)).toBeTruthy()
    await userEvent.setup().click(within(strip).getByRole('button', { name: 'Hide' }))
    expect(screen.queryByText('Sync paused')).toBeNull()
    first.unmount()

    // Still hidden the next time the app opens here; Settings keeps saying how sync stands.
    mountFree()
    await screen.findByRole('textbox', { name: 'Goal' })
    expect(screen.queryByText('Sync paused')).toBeNull()
  })
})
