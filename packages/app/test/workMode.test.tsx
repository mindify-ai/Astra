import { demoSeed, MockClient, workModeOf } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import { activeToken, agentMentions, workDirective } from '../src/shared/harness'

function mount(path: string, platform: 'mac' | 'ios' | 'android' = 'mac') {
  const client = new MockClient({ seed: demoSeed, latency: 0 })
  render(<AstraApp client={client} platform={platform} history={{ memory: path }} />)
  return client
}

const modes = (client: MockClient) =>
  Object.fromEntries(
    Object.values(client.getState().missionAgents)
      .filter((ma) => ma.missionId === 'm-014')
      .map((ma) => [ma.role, workModeOf(ma)]),
  )

beforeEach(() => window.localStorage.clear())

describe('work directives', () => {
  const s = new MockClient({ seed: demoSeed, latency: 0 }).getState()
  const mentions = agentMentions(s, 'm-014')

  it('reads /plan, /chat and /build, after @agent mentions or not', () => {
    expect(workDirective('/plan', mentions)).toEqual({ workMode: 'plan', agents: null, rest: '' })
    expect(workDirective('/chat why a token bucket?', mentions)).toEqual({
      workMode: 'chat',
      agents: null,
      rest: 'why a token bucket?',
    })
    expect(workDirective('@builder @tester /build carry on', mentions)).toEqual({
      workMode: 'build',
      agents: ['ma-014-builder', 'ma-014-tester'],
      rest: 'carry on',
    })
  })

  it('leaves other messages alone', () => {
    expect(workDirective('/planner', mentions)).toBeNull()
    expect(workDirective('/compact', mentions)).toBeNull()
    expect(workDirective('please /plan this', mentions)).toBeNull()
    // Someone who isn't an agent here: not a directive, so it goes out as typed.
    expect(workDirective('@nobody /plan', mentions)).toBeNull()
  })

  it('opens the command list after @agent mentions', () => {
    expect(activeToken('@builder /pl', 12)).toEqual({ trigger: '/', query: 'pl', start: 9 })
    expect(activeToken('@builder @tester /', 18)).toEqual({ trigger: '/', query: '', start: 17 })
  })
})

describe('work mode in the thread', () => {
  it('the toggles set every agent, or the one addressed', async () => {
    const client = mount('/missions/m-014')
    const user = userEvent.setup()
    const all = await screen.findByRole('group', { name: 'Work mode for all agents' })
    expect(within(all).getByRole('button', { name: 'Build' })).toHaveProperty('ariaPressed', 'true')

    await user.click(within(all).getByRole('button', { name: 'Plan' }))
    await waitFor(() =>
      expect(modes(client)).toEqual({ planner: 'plan', builder: 'plan', tester: 'plan', reviewer: 'plan' }),
    )
    expect(within(all).getByRole('button', { name: 'Plan' })).toHaveProperty('ariaPressed', 'true')
    expect(screen.getByText(/· plan only$/)).toBeTruthy()

    await user.selectOptions(screen.getByLabelText('To'), 'ma-014-builder')
    const one = screen.getByRole('group', { name: 'Work mode for this agent' })
    await user.click(within(one).getByRole('button', { name: 'Build' }))
    await waitFor(() => expect(modes(client).builder).toBe('build'))
    expect(modes(client).tester).toBe('plan')
    // The agents now differ: for all of them, no mode is chosen.
    await user.selectOptions(screen.getByLabelText('To'), 'all')
    for (const b of within(screen.getByRole('group', { name: 'Work mode for all agents' })).getAllByRole(
      'button',
    ))
      expect(b).toHaveProperty('ariaPressed', 'false')
  })

  it('/chat sets every agent and sends what follows in chat only', async () => {
    const client = mount('/missions/m-014')
    const user = userEvent.setup()
    const input = await screen.findByRole('combobox', { name: 'Message' })
    await user.type(input, '/ch')
    expect(within(screen.getByRole('listbox', { name: 'Commands' })).getByText('/chat')).toBeTruthy()
    await user.keyboard('{Escape}')
    await user.type(input, 'at why a token bucket?{Enter}')
    await waitFor(() =>
      expect(modes(client)).toEqual({ planner: 'chat', builder: 'chat', tester: 'chat', reviewer: 'chat' }),
    )
    const thread = screen.getByRole('list', { name: 'Thread' })
    await within(thread).findByText('why a token bucket?')
    await within(thread).findByText(/Chat only\. Happy to talk it through/)
  })

  it('@builder /plan keeps only the builder to planning', async () => {
    const client = mount('/missions/m-014')
    const user = userEvent.setup()
    const input = await screen.findByRole('combobox', { name: 'Message' })
    await user.type(input, '@builder /plan')
    await user.keyboard('{Escape}{Enter}')
    await waitFor(() => expect(modes(client).builder).toBe('plan'))
    expect(modes(client).planner).toBe('build')
    expect(screen.getByText(/· PLAN ONLY/)).toBeTruthy()
  })

  it('people who can only watch cannot change it', async () => {
    const client = new MockClient({ seed: { ...demoSeed, me: 'p-jo' }, latency: 0 })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/missions/m-014' }} />)
    const all = await screen.findByRole('group', { name: 'Work mode for all agents' })
    for (const b of within(all).getAllByRole('button')) expect((b as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('starting a mission', () => {
  it('in plan only puts every agent in plan only', async () => {
    const client = mount('/missions/new')
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText('Goal'), 'Sketch how to shard the queue.')
    // What the agents may do sits with the other options, out of the way until wanted.
    await user.click(screen.getByRole('button', { name: /Options/ }))
    await user.click(screen.getByRole('radio', { name: /Plan only/ }))
    expect(screen.getByText(/Agents only read the code and answer/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /Start mission/ }))
    await waitFor(() => {
      const m = Object.values(client.getState().missions).find((x) => x.goal.startsWith('Sketch how'))
      expect(m).toBeDefined()
      const agents = Object.values(client.getState().missionAgents).filter((a) => a.missionId === m?.id)
      expect(agents.length).toBeGreaterThan(0)
      for (const a of agents) expect(a.workMode).toBe('plan')
    })
  })
})

describe('work mode on the phone', () => {
  for (const platform of ['ios', 'android'] as const) {
    it(`${platform}: the thread sets it for every agent, and /build sets it back`, async () => {
      const client = mount('/missions/m-014', platform)
      const user = userEvent.setup()
      await user.click(await screen.findByRole('button', { name: 'Mission details' }))
      await user.click(screen.getByRole(platform === 'ios' ? 'button' : 'tab', { name: 'Chat' }))
      await waitFor(() => expect(new Set(Object.values(modes(client)))).toEqual(new Set(['chat'])))
      await user.click(screen.getByRole('button', { name: platform === 'ios' ? 'Done' : 'Close' }))
      await user.type(screen.getByRole('textbox', { name: 'Message' }), '/build{Enter}')
      await waitFor(() => expect(new Set(Object.values(modes(client)))).toEqual(new Set(['build'])))
    })
  }
})
