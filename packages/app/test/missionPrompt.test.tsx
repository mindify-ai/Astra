import { demoSeed, MockClient, type SeedFile } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src/App'
import {
  activeDraftToken,
  cut,
  type DraftCommand,
  matchDraftCommands,
  mentionedAgents,
} from '../src/shared/harness'

type Props = Partial<Parameters<typeof AstraApp>[0]>

function mount(path = '/', props: Props = {}, seed: SeedFile = demoSeed) {
  const client = new MockClient({ seed, latency: 0 })
  render(<AstraApp client={client} platform="mac" history={{ memory: path }} {...props} />)
  return { client, user: userEvent.setup() }
}
const goalBox = async () => (await screen.findByRole('textbox', { name: 'Goal' })) as HTMLTextAreaElement
const missionWith = (client: MockClient, goal: string) =>
  Object.values(client.getState().missions).find((m) => m.goal === goal)
const set = () => screen.queryByRole('list', { name: 'Set for this mission' })?.textContent ?? ''

afterEach(() => localStorage.clear())

describe('commands in the mission prompt', () => {
  it('/ lists them, narrows as you type, and picking one sets it and leaves the text alone', async () => {
    const { client, user } = mount()
    const goal = await goalBox()
    await user.type(goal, 'Cache the prices /')
    const list = screen.getByRole('listbox', { name: 'Commands' })
    expect(within(list).getAllByRole('option').length).toBeGreaterThan(10)
    await user.type(goal, 'ra')
    expect(within(list).getAllByRole('option')).toHaveLength(1)
    // Enter picks from the list; it does not start the mission.
    await user.keyboard('{Enter}')
    expect(goal.value).toBe('Cache the prices ')
    expect(set()).toContain('Race')
    expect(missionWith(client, 'Cache the prices')).toBeUndefined()

    await user.type(goal, '/plan{Enter}')
    expect(set()).toContain('Plan only')
    await user.keyboard('{Enter}')
    await screen.findByRole('list', { name: 'Thread' })
    expect(missionWith(client, 'Cache the prices')).toMatchObject({ topology: 'race', workMode: 'plan' })
  })

  it('a chip takes its setting back', async () => {
    const { client, user } = mount()
    const goal = await goalBox()
    await user.type(goal, '/chat{Enter}Explain the cache')
    await user.click(screen.getByRole('button', { name: 'Remove Chat only' }))
    expect(set()).toBe('')
    expect(goal.value).toBe('Explain the cache')
    await user.click(screen.getByRole('button', { name: 'Start mission →' }))
    await waitFor(() => expect(missionWith(client, 'Explain the cache')?.workMode).toBe('build'))
  })

  it('a command typed out at the start runs on the space after it', async () => {
    const { user } = mount()
    const goal = await goalBox()
    await user.type(goal, '/plan sketch the queue')
    expect(goal.value).toBe('sketch the queue')
    expect(set()).toContain('Plan only')
  })

  it('leaves a path in the middle of the goal as it is typed', async () => {
    const { client, user } = mount()
    await user.type(await goalBox(), 'Add a /plan endpoint and a /users/list route{Enter}')
    await screen.findByRole('list', { name: 'Thread' })
    expect(missionWith(client, 'Add a /plan endpoint and a /users/list route')?.workMode).toBe('build')
  })

  it('/branch offers the repository’s own branches, and says when none matches', async () => {
    const seed: SeedFile = {
      ...demoSeed,
      entities: demoSeed.entities.map((e) => (e.kind === 'repository' ? { ...e, path: `/code/${e.id}` } : e)),
    }
    const git = { branches: vi.fn(async () => ['main', 'release/2']) }
    const { client, user } = mount('/', { host: { git: git as never } }, seed)
    const goal = await goalBox()
    await user.type(goal, '/bran{Enter}')
    const list = await screen.findByRole('listbox', { name: 'Commands' })
    await waitFor(() => expect(within(list).getByText('release/2')).toBeTruthy())
    await user.type(goal, 'nope{Enter}')
    expect(screen.getByText('Nothing matches “nope”.')).toBeTruthy()
    expect(goal.value).toBe('/branch nope')
    await user.type(goal, '{Backspace>4/}rel{Enter}')
    expect(goal.value).toBe('')
    expect(set()).toContain('From release/2')
    await user.type(goal, 'Fix the build{Enter}')
    await waitFor(() => expect(missionWith(client, 'Fix the build')?.baseBranch).toBe('release/2'))
  })

  it('/repo changes the repository, from the button that names it too', async () => {
    const { user } = mount()
    const goal = await goalBox()
    const current = screen.getByRole('button', { name: /^Repository: / })
    await user.click(current)
    const options = within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option')
    expect(options.at(-1)?.textContent).toContain('Add a repository')
    const other = options.find((o) => !o.textContent?.includes('CURRENT'))
    const name = other?.textContent ?? ''
    if (other) await user.click(other)
    expect(goal.value).toBe('')
    expect(screen.getByRole('button', { name: `Repository: ${name}` })).toBeTruthy()
  })

  it('the / and @ buttons open the lists, and leaving one changes nothing', async () => {
    const { user } = mount()
    const goal = await goalBox()
    await user.type(goal, 'Tidy up')
    await user.click(screen.getByRole('button', { name: 'Commands' }))
    expect(screen.getByRole('listbox', { name: 'Commands' })).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(goal.value.trim()).toBe('Tidy up')
    await user.click(screen.getByRole('button', { name: 'Mention' }))
    expect(screen.getByRole('listbox', { name: 'Mentions' })).toBeTruthy()
  })

  it('/options opens New mission with everything set so far', async () => {
    const { user } = mount()
    await user.type(await goalBox(), '/swarm{Enter}/plan{Enter}Split the gateway /opt{Enter}')
    expect(await screen.findByRole('heading', { name: 'What should the agents do?' })).toBeTruthy()
    expect((await goalBox()).value.trim()).toBe('Split the gateway')
    expect((screen.getByRole('radio', { name: /^Swarm/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText(/Agents only read the code and answer/)).toBeTruthy()
  })
})

describe('mentions in the mission prompt', () => {
  it('naming an agent gives it every seat', async () => {
    const { client, user } = mount()
    const goal = await goalBox()
    await user.type(goal, 'Add a rate limiter /swarm{Enter}@cod{Enter}')
    expect(goal.value).toBe('Add a rate limiter @codex ')
    expect(screen.getByText(/seats on Codex/)).toBeTruthy()
    await user.keyboard('{Enter}')
    await screen.findByRole('list', { name: 'Thread' })
    const mission = missionWith(client, 'Add a rate limiter @codex')
    const team = Object.values(client.getState().missionAgents).filter((a) => a.missionId === mission?.id)
    expect(team.length).toBeGreaterThan(2)
    expect(new Set(team.map((a) => client.getState().agents[a.agentId]?.name))).toEqual(new Set(['Codex']))
  })

  it('offers files on a phone too, where Enter is a new line', async () => {
    const { client, user } = mount('/', { platform: 'ios' })
    await user.click(await screen.findByRole('link', { name: 'New mission' }))
    const goal = await goalBox()
    await user.type(goal, 'One{Enter}two @')
    const list = screen.getByRole('listbox', { name: 'Mentions' })
    expect(within(list).getAllByText('FILE').length).toBeGreaterThan(0)
    expect(goal.value).toBe('One\ntwo @')
    expect(Object.values(client.getState().missions).some((m) => m.goal.startsWith('One'))).toBe(false)
  })
})

describe('reading a draft', () => {
  const branch: DraftCommand = { name: 'branch', description: '', tag: '', choices: () => [] }
  const loop: DraftCommand = { name: 'loop', description: '', tag: '', keywords: ['review'] }

  it('finds the command at the caret, and the value typed after one that takes it', () => {
    expect(activeDraftToken('fix it /lo', 10, [loop])).toMatchObject({ command: null, query: 'lo', start: 7 })
    expect(activeDraftToken('/branch rel', 11, [branch])).toMatchObject({
      command: branch,
      query: 'rel',
      start: 0,
    })
    expect(activeDraftToken('/loop x', 7, [loop])).toBeNull()
    expect(activeDraftToken('src/lo', 6, [loop])).toBeNull()
  })

  it('matches from the start of a name or another word for it', () => {
    expect(matchDraftCommands([branch, loop], 'rev')).toEqual([loop])
    expect(matchDraftCommands([branch, loop], 'oop')).toEqual([])
  })

  it('cuts a command out without leaving a double space', () => {
    expect(cut('add x /race for y', 6, 11)).toBe('add x for y')
  })

  it('counts an agent only as a word of its own, and keeps a team on one runner node', () => {
    const base = Object.values(new MockClient({ seed: demoSeed, latency: 0 }).getState().agents)[0]
    if (!base) throw new Error('the demo seed has agents')
    const codex = { ...base, id: 'a', name: 'Codex', nodeId: 'n-1' }
    const gemini = { ...base, id: 'b', name: 'Gemini CLI', nodeId: 'n-2' }
    const roster = [codex, gemini]
    expect(mentionedAgents(roster, 'Update @codex/sdk and @codex.ts')).toEqual([])
    expect(mentionedAgents(roster, 'Ask @codex.')).toEqual([codex])
    expect(mentionedAgents(roster, '@gemini-cli then @codex')).toEqual([gemini])
  })
})
