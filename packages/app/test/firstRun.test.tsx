import {
  type Adapter,
  type AgentSecretName,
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

/** A workspace with an agent connected on this machine. */
const oneAgentSeed: SeedFile = {
  ...firstRunSeed,
  entities: firstRunSeed.entities.map((e) =>
    e.kind === 'agent' && e.id === 'a-claude-code'
      ? { ...e, status: 'connected' as const, nodeId: 'n-browser' }
      : e,
  ),
}

describe('first launch', () => {
  it('opens on signing in to sync, with no credit to promise', async () => {
    mount()
    const signIn = await screen.findByRole('link', { name: 'Sign in to sync →' })
    expect(signIn.getAttribute('href')).toMatch(/\/signin$/)
    expect(screen.queryByText(/Start free/)).toBeNull()
    expect(screen.queryByText(/Claude credit/)).toBeNull()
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
    expect(within(plans).getByLabelText('Astra Member Sync, $10 a month (USD)')).toBeTruthy()
    expect(within(plans).getByLabelText('Astra Member Pro, $20 a month (USD)')).toBeTruthy()
    expect(within(plans).getByLabelText('Astra Member Max, $100 a month (USD)')).toBeTruthy()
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

  it('names no agent on the sign-in screen', async () => {
    mount({ path: '/signin' })
    expect(await screen.findByText(/Sign in with your Astra account to sync this workspace/)).toBeTruthy()
    expect(screen.queryByText(/built-in agent/)).toBeNull()
  })

  it('signed in: a folder leads to Connect, with Astra Agent open', async () => {
    const { client, pickFolder, user } = mount({ signedIn: true })
    await user.click(await screen.findByRole('button', { name: 'Open a local folder →' }))
    expect(pickFolder).toHaveBeenCalledOnce()

    expect(await screen.findByRole('heading', { name: 'Astra Agent' })).toBeTruthy()
    expect(Object.values(client.getState().repositories).map((r) => r.name)).toEqual(['~/code/gateway'])
    // Nothing is connected for you: an agent is yours to pick.
    expect(Object.values(client.getState().agents).filter((a) => a.status === 'connected')).toHaveLength(0)
  })

  it('with an agent already connected, a folder leads to the goal box', async () => {
    const { client, user } = mount({ signedIn: true, seed: oneAgentSeed })
    await user.click(await screen.findByRole('button', { name: 'Open a local folder →' }))

    const goal = await screen.findByRole('textbox', { name: 'Goal' })
    await waitFor(() => expect(document.activeElement).toBe(goal))
    expect(screen.queryByText('No agent is connected')).toBeNull()

    // One agent on its own builds: a planner alone would change nothing.
    await user.type(goal, 'Add a health check')
    await user.click(screen.getByRole('button', { name: 'Start mission →' }))
    await waitFor(() => expect(Object.keys(client.getState().missions)).toHaveLength(1))
    const agents = Object.values(client.getState().missionAgents)
    expect(agents.map((ma) => [ma.agentId, ma.role])).toEqual([['a-claude-code', 'builder']])
  })

  it('closing the folder dialog changes nothing', async () => {
    const { client, user } = mount({ signedIn: true, folder: null })
    await user.click(await screen.findByRole('button', { name: 'Open a local folder →' }))
    expect(Object.keys(client.getState().repositories)).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Open a local folder →' })).toBeTruthy()
  })

  it('choosing a repository from the list goes on the same way', async () => {
    const { user } = mount({ signedIn: true, path: '/setup/repo', seed: oneAgentSeed })
    await screen.findByRole('heading', { name: 'Select a repository' })
    expect(screen.queryByText(/STEP 1 OF 2/)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Open a local folder' }))
    await screen.findByRole('textbox', { name: 'Goal' })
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
  it('does not start a mission nobody would work on, and points at Connect', async () => {
    const { client, user } = mount({ signedIn: true, seed: repoOnlySeed })
    const goal = await screen.findByRole('textbox', { name: 'Goal' })
    await user.type(goal, 'Add a health check')
    const start = screen.getByRole('button', { name: 'Start mission →' }) as HTMLButtonElement
    expect(start.disabled).toBe(true)
    await user.keyboard('{Control>}{Enter}{/Control}')
    expect(Object.keys(client.getState().missions)).toHaveLength(0)

    const notice = screen.getByText('No agent is connected').closest('[role="status"]') as HTMLElement
    expect(within(notice).getByRole('link', { name: 'Connect an agent →' }).getAttribute('href')).toMatch(
      /\/setup\/agents$/,
    )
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

describe('Astra Code, which is gone', () => {
  /** A workspace made before: it still holds the old row, connected, with an adapter no one can read now. */
  const oldSeed: SeedFile = {
    ...repoOnlySeed,
    entities: [
      ...repoOnlySeed.entities,
      {
        kind: 'agent',
        id: 'a-astra-code',
        name: 'Astra Code',
        vendor: 'MINDIFY AI',
        category: 'codingAgent',
        transport: 'Built in · runs on OpenCode',
        adapter: { type: 'opencode', model: null } as unknown as Adapter,
        runsOn: 'local',
        nodeId: 'n-browser',
        commandPolicy: 'askMe',
        status: 'connected',
        requiresNetwork: true,
      },
    ],
  }

  it('is not offered on Connect, and Astra Agent is the one open', async () => {
    mount({ signedIn: true, seed: oldSeed, path: '/setup/agents' })
    expect(await screen.findByRole('heading', { name: 'Astra Agent' })).toBeTruthy()
    expect(screen.queryByText('Astra Code')).toBeNull()
  })

  it('is not put to work: the workspace counts as having no agent', async () => {
    const { client } = mount({ signedIn: true, seed: oldSeed })
    expect(await screen.findByText('No agent is connected')).toBeTruthy()
    expect(defaultTeam(client.getState(), 'split')).toEqual([])
  })
})

describe('credit in Settings', () => {
  it('shows the balance, and a member’s allowance for the month', async () => {
    mount({
      signedIn: true,
      seed: repoOnlySeed,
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
      seed: repoOnlySeed,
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

describe('the AI usage meter', () => {
  const member = {
    period: '2026-12',
    grantedMicros: 5_000_000,
    usedMicros: 1_500_000,
    resetsAt: '2027-01-01T00:00:00Z',
  }

  it('shows a member’s usage in the header, and what it is made of', async () => {
    const { user } = mount({
      signedIn: true,
      seed: repoOnlySeed,
      path: '/settings',
      balance: { balanceMicros: 7_500_000, usedMicros: 1_000_000, member },
    })
    const button = await screen.findByRole('button', { name: /^AI usage: \$2\.50 of \$10\.00 used/ })
    expect(within(button).getByRole('meter', { name: 'AI usage' }).getAttribute('aria-valuenow')).toBe(
      '2500000',
    )
    await user.click(button)
    const dialog = screen.getByRole('dialog', { name: 'AI usage' })
    expect(within(dialog).getByText('$7.50 left')).toBeTruthy()
    expect(within(dialog).getByRole('meter', { name: 'This month' }).getAttribute('aria-valuetext')).toBe(
      '$1.50 of $5.00 used',
    )
    expect(
      within(dialog).getByRole('meter', { name: 'One-time credit' }).getAttribute('aria-valuetext'),
    ).toBe('$1.00 of $5.00 used')
    expect(within(dialog).getByText(/Renews/)).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'AI usage' })).toBeNull()
    // Settings shows the same meter beside the balance.
    const section = screen.getByRole('region', { name: 'Astra Member' })
    expect(within(section).getByRole('meter', { name: 'AI usage' })).toBeTruthy()
  })

  it('warns when the credit is running low or used up', async () => {
    const { credit } = mount({
      signedIn: true,
      seed: repoOnlySeed,
      balance: { balanceMicros: 500_000, usedMicros: 4_500_000 },
    })
    expect(await screen.findByRole('button', { name: /Running low: \$0\.50 left/ })).toBeTruthy()
    credit.set({ balanceMicros: 0, usedMicros: 5_000_000 })
    window.dispatchEvent(new Event('focus'))
    expect(await screen.findByRole('button', { name: /Astra credit is used up/ })).toBeTruthy()
  })

  it('is not shown until signed in', async () => {
    mount({ seed: repoOnlySeed, path: '/settings' })
    await screen.findByRole('region', { name: 'Account' })
    expect(screen.queryByRole('button', { name: /^AI usage/ })).toBeNull()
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
