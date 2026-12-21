import {
  type Adapter,
  type AgentSecretName,
  type Connectivity,
  type CreditBalance,
  CreditError,
  DEFAULT_CREDIT_MODELS,
  demoSeed,
  type GitHost,
  MemoryTelemetry,
  MockAgentSecrets,
  MockAuth,
  MockClient,
  MockCredit,
  type Op,
  type PlanLevel,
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
  /** The sync server runs Astra Agent on Astra Cloud. */
  astraAgent?: boolean
  /** The sync server sells memberships, with a no-card trial of this many days. */
  trialDays?: number
  /** The membership the sync server says its trial is of. */
  trialLevel?: PlanLevel
  balance?: Partial<CreditBalance>
  /** Keys already saved on this machine. */
  keys?: Partial<Record<AgentSecretName, string>>
  /** The sync server refuses to say what the balance is. */
  creditError?: CreditError
  path?: string
  seed?: SeedFile
  folder?: string | null
  /** Git on this machine, to ask what the chosen folder is. */
  git?: Partial<GitHost>
  /** Collects usage events. */
  telemetry?: MemoryTelemetry
}

function mount(setup: Setup = {}) {
  const client = new RecordingClient({ seed: setup.seed ?? firstRunSeed, latency: 0 })
  const credit = new MockCredit({ balanceMicros: 5_000_000, usedMicros: 0, ...setup.balance })
  credit.error = setup.creditError ?? null
  const agentSecrets = new MockAgentSecrets(setup.keys)
  const pickFolder = vi.fn(async () =>
    setup.folder === undefined ? '/Users/you/code/gateway' : setup.folder,
  )
  const signIn = vi.fn(async () => {})
  const host: HostCapabilities = {
    account: {
      server: 'goastra.cloud.run',
      person: setup.signedIn ? { kind: 'person', id: 'p-me', name: 'Ada', initials: 'AD' } : null,
      // A sync server with Astra accounts: sign up or log in, in the browser.
      auth: () =>
        Object.assign(new MockAuth(), {
          memberSignIn: async () => ({
            token: 'demo',
            workspaceId: 'ws-ada',
            person: { kind: 'person' as const, id: 'p-me', name: 'Ada', initials: 'AD' },
            expiresAt: '2027-01-01T00:00:00Z',
          }),
        }),
      signIn,
    },
    pickFolder,
    git: setup.git as GitHost | undefined,
    agentSecrets,
    credit: {
      balance: setup.signedIn ? () => credit.balance() : undefined,
      offer: async () => ({
        ...OFFER,
        enabled: setup.offer !== false,
        astraAgent: setup.astraAgent === true,
      }),
      members:
        setup.trialDays === undefined
          ? undefined
          : async () => ({
              enabled: true,
              levels: ['sync', 'pro', 'max'],
              trialDays: setup.trialDays ?? 0,
              ...(setup.trialLevel ? { trialLevel: setup.trialLevel } : {}),
            }),
    },
  }
  const { unmount } = render(
    <AstraApp
      client={client}
      platform="mac"
      history={{ memory: setup.path ?? '/' }}
      host={host}
      telemetry={setup.telemetry}
    />,
  )
  return { client, credit, agentSecrets, pickFolder, signIn, unmount, user: userEvent.setup() }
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

// A trial ends the moment it would renew, so both dates are one instant.
const trialEnds = new Date(Date.now() + 7 * 86_400_000).toISOString()

/** The workspace of a new account: the relay started the no-card trial of Sync when it signed up. */
const trialSeed: SeedFile = {
  ...firstRunSeed,
  entities: [
    ...firstRunSeed.entities,
    {
      kind: 'plan',
      id: firstRunSeed.me,
      personId: firstRunSeed.me,
      tier: 'pro',
      renewsAt: trialEnds,
      cancelAtPeriodEnd: true,
      level: 'sync',
      trialEndsAt: trialEnds,
    },
  ],
}

const steps = () => within(screen.getByRole('list', { name: 'Getting started' })).getAllByRole('listitem')
const currentStep = () => steps().find((li) => li.getAttribute('aria-current') === 'step')?.textContent

describe('first launch, step 1: the account', () => {
  it('opens on one question: sign up or log in', async () => {
    const { signIn, user } = mount()
    const button = await screen.findByRole('button', { name: 'Get started →' })
    // A welcome, and how short the way in is.
    expect(screen.getByRole('heading', { name: 'Welcome to Astra.' })).toBeTruthy()
    expect(screen.getByText('Three steps to your first mission')).toBeTruthy()
    expect(
      screen.getByText('Sign up or log in, in your browser. Astra comes back here by itself.'),
    ).toBeTruthy()
    expect(currentStep()).toMatch(/Account/)
    // Nothing else to decide first: no plans to compare, no server to type, no GitHub.
    expect(screen.queryByRole('list', { name: 'Astra Member plans' })).toBeNull()
    expect(screen.queryByLabelText('Sync server')).toBeNull()
    expect(screen.getByText('Syncs with goastra.cloud.run')).toBeTruthy()
    expect(screen.queryByText(/Continue with GitHub/)).toBeNull()
    // No trial or credit is promised where the sync server gives none.
    expect(screen.queryByText(/free/i)).toBeNull()
    expect(screen.queryByText(/Claude credit/)).toBeNull()

    await user.click(button)
    await waitFor(() => expect(signIn).toHaveBeenCalledOnce())
    expect(await screen.findByText('Signed in as Ada. Opening your workspace…')).toBeTruthy()
  })

  it('says what the free trial is, once: seven days of Sync, no card, and what follows', async () => {
    mount({ trialDays: 7, astraAgent: true })
    expect(
      await screen.findByText(
        'Your team of coding agents, on your own repository. Start with 7 days of Sync, free. No card.',
      ),
    ).toBeTruthy()
    const trial = screen.getByRole('region', { name: '7-day free trial' })
    expect(within(trial).getByRole('heading', { name: '7 days of Sync, free' })).toBeTruthy()
    expect(
      within(trial)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'Astra Agent works on your code right away, with no API key',
      'Your workspace on every device, the web app and your phone',
      'Follow your agents and approve their commands from anywhere',
    ])
    expect(within(trial).getByText(/keep Sync for \$10 a month, or carry on without syncing/)).toBeTruthy()
    expect(within(trial).getByText(/Nothing is charged unless you choose a plan/)).toBeTruthy()
    // The price list waits in Settings, where a plan is chosen.
    expect(screen.queryByRole('list', { name: 'Astra Member plans' })).toBeNull()
  })

  it('names the plan the sync server says its trial is of, and no agent it does not run', async () => {
    mount({ trialDays: 14, trialLevel: 'pro' })
    expect(
      await screen.findByText(
        'Your team of coding agents, on your own repository. Start with 14 days of Pro, free. No card.',
      ),
    ).toBeTruthy()
    const trial = screen.getByRole('region', { name: '14-day free trial' })
    expect(within(trial).getByText(/keep Pro for \$20 a month/)).toBeTruthy()
    expect(within(trial).queryByText(/Astra Agent/)).toBeNull()
  })

  it('promises nothing on a sync server that sells no membership', async () => {
    mount({ offer: false, path: '/signin' })
    expect(
      await screen.findByText(
        'Sign in to sync your workspace across your devices, the web app and your team.',
      ),
    ).toBeTruthy()
    expect(screen.queryByRole('region', { name: /free trial/ })).toBeNull()
    expect(screen.queryByText(/built-in agent/)).toBeNull()
  })

  it('can go on without an account, and says where the trial is', async () => {
    const { user } = mount({ trialDays: 7 })
    await user.click(await screen.findByRole('link', { name: 'Use Astra without an account →' }))
    expect(await screen.findByRole('heading', { name: 'Choose a project.' })).toBeTruthy()
    expect(currentStep()).toMatch(/Project/)
    expect(screen.getByText('Not signed in')).toBeTruthy()
    expect(
      screen.getByRole('link', { name: 'Sign in for 7 days of Sync, free →' }).getAttribute('href'),
    ).toMatch(/\/signin$/)
  })
})

describe('first launch, step 2: the project', () => {
  it('signed in on the trial: a folder is all it takes, and Astra Agent is connected on the way', async () => {
    const { client, pickFolder, user } = mount({ signedIn: true, seed: trialSeed, astraAgent: true })
    expect(await screen.findByRole('heading', { name: 'Choose a project.' })).toBeTruthy()
    expect(steps()[0]?.textContent).toMatch(/Account.*done/)
    expect(screen.getByText('Signed in as Ada')).toBeTruthy()
    expect(screen.getByText('Sync trial, 7 days left')).toBeTruthy()
    // Wait for the sync server to say it runs Astra Agent, as the app does before you can click.
    await screen.findByRole('button', { name: /^AI usage/ })

    await user.click(screen.getByRole('button', { name: /Open a folder/ }))
    expect(pickFolder).toHaveBeenCalledOnce()

    const goal = await screen.findByRole('textbox', { name: 'Goal' })
    await waitFor(() => expect(document.activeElement).toBe(goal))
    expect(screen.queryByText('No agent is connected')).toBeNull()
    expect(Object.values(client.getState().repositories).map((r) => r.name)).toEqual(['~/code/gateway'])
    expect(client.getState().agents['a-astra-agent']).toMatchObject({
      status: 'connected',
      nodeId: 'n-browser',
      adapter: { type: 'astraAgent', provider: 'auto', model: null },
    })
    // Nothing else was connected on your behalf.
    expect(Object.values(client.getState().agents).filter((a) => a.status === 'connected')).toHaveLength(1)
  })

  it('greets the person by their first name, and welcomes them to their first mission', async () => {
    const { user } = mount({ signedIn: true, seed: trialSeed, astraAgent: true })
    expect(await screen.findByText('Welcome, Ada')).toBeTruthy()
    await screen.findByRole('button', { name: /^AI usage/ })
    await user.click(screen.getByRole('button', { name: /Open a folder/ }))
    expect(await screen.findByRole('heading', { name: 'Start your first mission.' })).toBeTruthy()
    expect(screen.queryByText(/Welcome back/)).toBeNull()
  })

  it('reports each step of the way in, by name only', async () => {
    const telemetry = new MemoryTelemetry()
    const out = mount({ telemetry, trialDays: 7 })
    await out.user.click(await screen.findByRole('button', { name: 'Get started →' }))
    out.unmount()
    const { user } = mount({ signedIn: true, seed: trialSeed, astraAgent: true, telemetry })
    await screen.findByRole('button', { name: /^AI usage/ })
    await user.click(screen.getByRole('button', { name: /Open a folder/ }))
    await screen.findByRole('textbox', { name: 'Goal' })

    const funnel = [
      'signin_viewed',
      'signup_started',
      'project_step_viewed',
      'project_source_chosen',
      'project_added',
      'onboarding_agent_connected',
    ]
    const seen = telemetry.events.map((e) => e.event).filter((e) => funnel.includes(e))
    expect(seen).toEqual(funnel)
    const props = (event: string) => telemetry.events.find((e) => e.event === event)?.props
    expect(props('signin_viewed')).toEqual({ first_run: true })
    expect(props('signup_started')).toEqual({ method: 'astra', intent: null })
    expect(props('project_added')).toEqual({ source: 'folder', first: true, anyway: false })
    expect(props('onboarding_agent_connected')).toEqual({ agent: 'astraAgent', ok: true })
    // Never the folder, the repository or the person.
    expect(JSON.stringify(telemetry.events)).not.toMatch(/gateway|Ada|\/Users/)
  })

  it('without the membership, Astra Agent is still the default: it runs on Astra credit, so a folder leads Home', async () => {
    const { client, pickFolder, user } = mount({ signedIn: true, astraAgent: true })
    await user.click(await screen.findByRole('button', { name: /Open a folder/ }))
    expect(pickFolder).toHaveBeenCalledOnce()

    await screen.findByRole('textbox', { name: 'Goal' })
    expect(Object.values(client.getState().repositories).map((r) => r.name)).toEqual(['~/code/gateway'])
    expect(client.getState().agents['a-astra-agent']).toMatchObject({
      status: 'connected',
      adapter: { type: 'astraAgent', provider: 'auto', model: null },
    })
    expect(Object.values(client.getState().agents).filter((a) => a.status === 'connected')).toHaveLength(1)
  })

  it('where the sync server gives no credit and you are not a member, a folder leads to Connect with Astra Agent open', async () => {
    const { client, user } = mount({ signedIn: true, astraAgent: true, offer: false })
    await user.click(await screen.findByRole('button', { name: /Open a folder/ }))
    expect(await screen.findByRole('heading', { name: 'Astra Agent' })).toBeTruthy()
    // An agent that needs a key is yours to set up.
    expect(Object.values(client.getState().agents).filter((a) => a.status === 'connected')).toHaveLength(0)
  })

  it('with an agent already connected, a folder leads to the goal box', async () => {
    const { client, user } = mount({ signedIn: true, seed: oneAgentSeed })
    await user.click(await screen.findByRole('button', { name: /Open a folder/ }))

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
    await user.click(await screen.findByRole('button', { name: /Open a folder/ }))
    expect(Object.keys(client.getState().repositories)).toHaveLength(0)
    expect(screen.getByRole('button', { name: /Open a folder/ })).toHaveProperty('disabled', false)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('takes the branch the repository really has', async () => {
    const git = {
      status: async () => ({ branch: 'fix/login', upstream: null, ahead: 0, behind: 0, changed: [] }),
      branches: async () => ['fix/login', 'master'],
    }
    const { client, user } = mount({ signedIn: true, seed: oneAgentSeed, git })
    await user.click(await screen.findByRole('button', { name: /Open a folder/ }))
    await screen.findByRole('textbox', { name: 'Goal' })
    expect(Object.values(client.getState().repositories)[0]?.defaultBranch).toBe('master')
  })

  it('starts from the checked-out branch where there is no main or master', async () => {
    const git = {
      status: async () => ({ branch: 'trunk', upstream: null, ahead: 0, behind: 0, changed: [] }),
      branches: async () => ['trunk', 'next'],
    }
    const { client, user } = mount({ signedIn: true, seed: oneAgentSeed, git })
    await user.click(await screen.findByRole('button', { name: /Open a folder/ }))
    await screen.findByRole('textbox', { name: 'Goal' })
    expect(Object.values(client.getState().repositories)[0]?.defaultBranch).toBe('trunk')
  })

  it('says so when the folder is not a git repository, before a mission could fail on it', async () => {
    const git = {
      status: vi.fn(async () => {
        throw new Error('could not find repository')
      }),
      branches: async () => [],
    }
    const { client, pickFolder, user } = mount({ signedIn: true, seed: oneAgentSeed, git })
    await user.click(await screen.findByRole('button', { name: /Open a folder/ }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('~/code/gateway is not a git repository')).toBeTruthy()
    expect(within(alert).getByText('git init')).toBeTruthy()
    expect(Object.keys(client.getState().repositories)).toHaveLength(0)

    // Another folder is one click, and it is asked about the same way.
    await user.click(within(alert).getByRole('button', { name: 'Choose another folder' }))
    expect(pickFolder).toHaveBeenCalledTimes(2)
    expect(git.status).toHaveBeenCalledTimes(2)

    // It is your folder: opening it all the same stays possible.
    await user.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Open it anyway' }))
    await screen.findByRole('textbox', { name: 'Goal' })
    expect(pickFolder).toHaveBeenCalledTimes(2)
    expect(Object.values(client.getState().repositories).map((r) => r.path)).toEqual([
      '/Users/you/code/gateway',
    ])
  })

  it('says so when the repository has no commit to branch from', async () => {
    const git = {
      status: async () => ({ branch: 'Unborn branch', upstream: null, ahead: 0, behind: 0, changed: [] }),
      branches: async () => [],
    }
    const { client, user } = mount({ signedIn: true, seed: oneAgentSeed, git })
    await user.click(await screen.findByRole('button', { name: /Open a folder/ }))
    expect(await screen.findByText('~/code/gateway has no commits yet')).toBeTruthy()
    expect(Object.keys(client.getState().repositories)).toHaveLength(0)
  })

  it('is the same step from Repositories while there is none', async () => {
    const { user } = mount({ signedIn: true, path: '/setup/repo', seed: oneAgentSeed })
    await screen.findByRole('heading', { name: 'Choose a project.' })
    await user.click(screen.getByRole('button', { name: /Open a folder/ }))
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

describe('Repositories, once there is one', () => {
  it('lists them, and adds another without leaving', async () => {
    const { client, user } = mount({
      signedIn: true,
      seed: repoOnlySeed,
      path: '/setup/repo',
      folder: '/Users/you/code/api',
    })
    expect(await screen.findByRole('heading', { name: 'Select a repository' })).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Getting started' })).toBeNull()
    const add = screen.getByRole('region', { name: 'Add a repository' })
    await user.click(within(add).getByRole('button', { name: /Open a folder/ }))
    expect(await within(add).findByText('Added ~/code/api')).toBeTruthy()
    expect(Object.values(client.getState().repositories).map((r) => r.name)).toEqual([
      '~/code/gateway',
      '~/code/api',
    ])
    // The new one is selected, and Continue goes on with it.
    expect(screen.getByRole('button', { name: /~\/code\/api/, pressed: true })).toBeTruthy()
  })
})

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
