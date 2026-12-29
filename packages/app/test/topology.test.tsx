import {
  createMission,
  type DecisionAnswer,
  type DecisionInput,
  decideByRules,
  demoSeed,
  type MissionAgent,
  MockClient,
} from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import {
  defaultLayout,
  H,
  handoffState,
  handoffsOf,
  MISSION,
  NODE,
  placeAgents,
  stagesOf,
  W,
} from '../src/screens/mapLayout'

const seeded = (missionId: string): MissionAgent[] =>
  demoSeed.entities.flatMap((e) => (e.kind === 'missionAgent' && e.missionId === missionId ? [e] : []))

const agent = (id: string, role: MissionAgent['role'], over: Partial<MissionAgent> = {}): MissionAgent => ({
  ...(seeded('m-014')[0] as MissionAgent),
  id,
  role,
  status: 'queued',
  startedAt: null,
  ...over,
})

/** The centre of an agent's box, relative to the centre of the map. */
const offset = (layout: Record<string, { x: number; y: number }>, id: string) => {
  const p = layout[id] as { x: number; y: number }
  return { x: p.x + NODE.w / 2 - W / 2, y: p.y + NODE.h / 2 - H / 2 }
}

describe('a topology on the map', () => {
  it('groups agents into stages in running order', () => {
    const stages = stagesOf(seeded('m-014'))
    expect(stages.map((s) => s.role)).toEqual(['planner', 'builder', 'tester', 'reviewer'])
  })

  it('puts the decision in the middle and a pipeline round it, clockwise from the left', () => {
    const layout = defaultLayout(seeded('m-014'), 'pipeline')
    expect(Object.keys(layout)).toHaveLength(5)
    expect(layout[MISSION]).toBeDefined()
    expect(offset(layout, 'ma-014-planner').x).toBeLessThan(0)
    expect(offset(layout, 'ma-014-builder').y).toBeLessThan(0)
    expect(offset(layout, 'ma-014-tester').x).toBeGreaterThan(0)
    expect(offset(layout, 'ma-014-reviewer').y).toBeGreaterThan(0)
  })

  it('fans a swarm out above and below the core, between planner and reviewer', () => {
    const team = [
      agent('p', 'planner'),
      agent('b1', 'builder'),
      agent('b2', 'builder'),
      agent('r', 'reviewer'),
    ]
    const layout = defaultLayout(team, 'swarm')
    expect(offset(layout, 'p').x).toBeLessThan(0)
    expect(offset(layout, 'b1').y).toBeLessThan(0)
    expect(offset(layout, 'b2').y).toBeGreaterThan(0)
    expect(Math.abs(offset(layout, 'b1').x)).toBeLessThan(2)
    expect(offset(layout, 'r').x).toBeGreaterThan(0)
  })

  it('runs a race in lanes on the left, towards the reviewer on the right', () => {
    const layout = defaultLayout(seeded('m-015'), 'race')
    expect(offset(layout, 'ma-015-builder-a').x).toBeLessThan(0)
    expect(offset(layout, 'ma-015-builder-b').x).toBeLessThan(0)
    expect(offset(layout, 'ma-015-builder-a').y).toBeLessThan(0)
    expect(offset(layout, 'ma-015-builder-b').y).toBeGreaterThan(0)
    expect(offset(layout, 'ma-015-reviewer')).toEqual({ x: expect.any(Number), y: 0 })
    expect(offset(layout, 'ma-015-reviewer').x).toBeGreaterThan(0)
  })

  it('faces a loop across the core, and sets a solo agent on the right', () => {
    const loop = defaultLayout([agent('b', 'builder'), agent('r', 'reviewer')], 'loop')
    expect(offset(loop, 'b').x).toBe(-offset(loop, 'r').x)
    expect(offset(loop, 'b').y).toBe(0)
    const solo = defaultLayout([agent('b', 'builder')], 'solo')
    expect(offset(solo, 'b').x).toBeGreaterThan(0)
  })

  it('keeps every box inside the map, whatever the size of the team', () => {
    const many = Array.from({ length: 7 }, (_, i) => agent(`b${i}`, 'builder'))
    for (const topology of ['solo', 'pipeline', 'swarm', 'race', 'loop'] as const) {
      for (const p of placeAgents(many, topology)) {
        expect(p.x).toBeGreaterThanOrEqual(0)
        expect(p.y).toBeGreaterThanOrEqual(0)
        expect(p.x + NODE.w).toBeLessThanOrEqual(W)
        expect(p.y + NODE.h).toBeLessThanOrEqual(H)
      }
    }
  })

  it('draws the hand-offs a topology has', () => {
    const pipeline = handoffsOf(seeded('m-014'), 'pipeline')
    expect(pipeline.map((h) => [h.from, h.to])).toEqual([
      ['ma-014-planner', 'ma-014-builder'],
      ['ma-014-builder', 'ma-014-tester'],
      ['ma-014-tester', 'ma-014-reviewer'],
    ])
    // Both of a race's builders hand to the reviewer.
    expect(handoffsOf(seeded('m-015'), 'race').map((h) => h.to)).toEqual([
      'ma-015-reviewer',
      'ma-015-reviewer',
    ])
    // A loop has the leg back as well.
    const loop = handoffsOf([agent('b', 'builder'), agent('r', 'reviewer')], 'loop')
    expect(loop).toEqual([
      { from: 'b', to: 'r', back: false },
      { from: 'r', to: 'b', back: true },
    ])
    expect(handoffsOf([agent('b', 'builder')], 'solo')).toEqual([])
    // An agent switched off takes no part.
    expect(
      handoffsOf([agent('b', 'builder'), agent('r', 'reviewer', { enabled: false })], 'pipeline'),
    ).toEqual([])
  })

  it('says whether work is flowing along a hand-off, has flowed, or is still to come', () => {
    const at = '2026-01-01T00:00:00.000Z'
    const hand = { from: 'p', to: 'b', back: false }
    const state = (p: Partial<MissionAgent>, b: Partial<MissionAgent>) =>
      handoffState(hand, { p: agent('p', 'planner', p), b: agent('b', 'builder', b) })
    expect(state({}, {})).toBe('next')
    expect(state({ status: 'working', startedAt: at }, {})).toBe('next')
    expect(state({ status: 'done', startedAt: at }, { status: 'working', startedAt: at })).toBe('live')
    expect(state({ status: 'done', startedAt: at }, { status: 'done', startedAt: at })).toBe('done')
  })
})

/** A decision model that is never sure, so every mission it is asked about waits for a person. */
const unsure = (input: DecisionInput): DecisionAnswer => ({
  ...decideByRules(input),
  confidence: 31,
  model: 'decider-1',
})

function mount(path: string, opts: { platform?: 'mac' | 'ios'; client?: MockClient } = {}) {
  const client = opts.client ?? new MockClient({ seed: demoSeed, latency: 0 })
  render(<AstraApp client={client} platform={opts.platform ?? 'mac'} history={{ memory: path }} />)
  return { client, user: userEvent.setup() }
}

const missionWith = (client: MockClient, goal: string) =>
  Object.values(client.getState().missions).find((m) => m.goal === goal)

const teamOf = (client: MockClient, missionId: string | undefined) =>
  Object.values(client.getState().missionAgents)
    .filter((ma) => ma.missionId === missionId)
    .sort((a, b) => a.id.localeCompare(b.id))

describe('starting a mission from a prompt', () => {
  afterEach(() => localStorage.clear())

  it('needs only a goal: Astra decides the shape and seats the team', async () => {
    // A team from every connected agent, as before "Run every seat on Claude Code".
    localStorage.setItem('astra.claudeCodeOnly', 'off')
    const { client, user } = mount('/missions/new')
    const goal = await screen.findByLabelText('Goal')
    await user.type(goal, '/done{enter}')
    expect((goal as HTMLTextAreaElement).value).toBe('Done when:\n- ')
    await user.clear(goal)
    await user.type(
      goal,
      'Fix the typo in the README title{enter}{enter}Done when:{enter}- The title reads Astra',
    )
    // Auto is the choice until another is made, and the rules preview what it will likely be.
    expect((screen.getByRole('radio', { name: /^Auto/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText(/Looks like/)).toBeTruthy()
    expect(screen.getByText(/Astra picks the team from your 4 connected agents/)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await screen.findByRole('list', { name: 'Thread' })

    const mission = missionWith(client, 'Fix the typo in the README title')
    expect(mission?.spec).toEqual({ doneWhen: ['The title reads Astra'], constraints: [] })
    expect(mission?.decision).toMatchObject({ state: 'decided', source: 'rules', topology: 'solo' })
    expect(mission?.topology).toBe('solo')
    expect(teamOf(client, mission?.id).map((ma) => ma.role)).toEqual(['builder'])
    // The thread says how it runs and who decided.
    const how = screen.getByRole('region', { name: 'How this mission runs' })
    expect(within(how).getByText('Solo')).toBeTruthy()
    expect(within(how).getByText(/^Rules · \d+%$/)).toBeTruthy()
  })

  it('runs the shape a person names, with a team still picked for them', async () => {
    const { client, user } = mount('/missions/new')
    await user.type(await screen.findByLabelText('Goal'), 'Add a rate limiter')
    await user.click(screen.getByRole('radio', { name: /^Swarm/ }))
    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await screen.findByRole('list', { name: 'Thread' })

    const s = client.getState()
    const mission = missionWith(client, 'Add a rate limiter')
    expect(mission?.decision).toMatchObject({ state: 'decided', source: 'person', decidedBy: s.me })
    expect(mission?.topology).toBe('swarm')
    const roles = teamOf(client, mission?.id).map((ma) => ma.role)
    expect(roles.filter((r) => r === 'builder')).toHaveLength(2)
    expect(roles).toContain('planner')
    expect(screen.getByText('Chosen by you')).toBeTruthy()
  })

  it('starts a race from the home screen without choosing agents', async () => {
    const { client, user } = mount('/')
    const goal = await screen.findByPlaceholderText(/What should your agents do/)
    await user.type(goal, 'Compare two ways to cache prices')
    await user.type(screen.getByLabelText('Goal'), ' /race{Enter}')
    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await screen.findByRole('list', { name: 'Thread' })

    const mission = missionWith(client, 'Compare two ways to cache prices')
    expect(mission).toMatchObject({ topology: 'race', mode: 'race' })
    expect(teamOf(client, mission?.id).filter((ma) => ma.role === 'builder').length).toBeGreaterThan(1)
  })
})

describe('the prompt on Home', () => {
  afterEach(() => localStorage.clear())

  it('starts on Enter, and takes a new line on Shift+Enter, like a chat box', async () => {
    const { client, user } = mount('/')
    const goal = (await screen.findByRole('textbox', { name: 'Goal' })) as HTMLTextAreaElement
    expect(screen.getByText('Enter to start · Shift+Enter for a new line')).toBeTruthy()
    await user.type(goal, 'Cache the prices{Shift>}{Enter}{/Shift}Keep the API unchanged')
    // A new line, and still on Home: nothing was started.
    expect(goal.value).toBe('Cache the prices\nKeep the API unchanged')
    expect(Object.values(client.getState().missions).some((m) => m.goal.startsWith('Cache the prices'))).toBe(
      false,
    )

    await user.type(goal, '{Enter}')
    await screen.findByRole('list', { name: 'Thread' })
    expect(missionWith(client, 'Cache the prices\nKeep the API unchanged')).toBeTruthy()
  })

  it('does nothing on Enter with nothing typed, and says where it will work', async () => {
    const { client, user } = mount('/')
    const goal = await screen.findByRole('textbox', { name: 'Goal' })
    const before = Object.keys(client.getState().missions).length
    await user.type(goal, '{Enter}')
    expect(Object.keys(client.getState().missions)).toHaveLength(before)
    expect(document.activeElement).toBe(goal)
    const box = within(goal.closest('form') as HTMLElement)
    expect(box.getByRole('button', { name: /^Repository: / })).toBeTruthy()
    // Nothing is set, so nothing is shown.
    expect(box.queryByRole('list', { name: 'Set for this mission' })).toBeNull()
  })
})

describe('every seat on Claude Code', () => {
  afterEach(() => localStorage.clear())

  it('is on by default with Claude Code connected: the preview and the mission are all Claude Code', async () => {
    const { client, user } = mount('/missions/new')
    await user.type(await screen.findByLabelText('Goal'), 'Add a rate limiter')
    await user.click(screen.getByRole('radio', { name: /^Swarm/ }))
    expect(screen.getByRole('checkbox', { name: 'Run every seat on Claude Code' })).toHaveProperty(
      'checked',
      true,
    )
    expect(screen.getByText(/Every role runs on Claude Code/)).toBeTruthy()
    const likely = screen.getByLabelText('Likely team').textContent ?? ''
    expect(likely).toContain('Claude Code')
    expect(likely).not.toContain('Codex')
    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await screen.findByRole('list', { name: 'Thread' })

    const mission = missionWith(client, 'Add a rate limiter')
    expect(mission?.topology).toBe('swarm')
    const team = teamOf(client, mission?.id)
    expect(team.length).toBeGreaterThan(2)
    expect(team.every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  it('leaves Auto to the rules, never to Jev', async () => {
    const { client, user } = mount('/missions/new')
    await user.type(await screen.findByLabelText('Goal'), 'Fix the typo in the README title')
    expect(screen.queryByRole('button', { name: 'Use Jev on Astra Cloud' })).toBeNull()
    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await screen.findByRole('list', { name: 'Thread' })
    const mission = missionWith(client, 'Fix the typo in the README title')
    expect(mission?.decision).toMatchObject({ state: 'decided', source: 'rules' })
    expect(teamOf(client, mission?.id).every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  it('turned off, seats the team from every connected agent', async () => {
    const { client, user } = mount('/missions/new')
    await user.type(await screen.findByLabelText('Goal'), 'Add a rate limiter')
    await user.click(screen.getByRole('radio', { name: /^Swarm/ }))
    await user.click(screen.getByRole('checkbox', { name: 'Run every seat on Claude Code' }))
    expect(screen.getByText(/Astra picks the team from your 4 connected agents/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await screen.findByRole('list', { name: 'Thread' })
    const team = teamOf(client, missionWith(client, 'Add a rate limiter')?.id)
    expect(new Set(team.map((ma) => ma.agentId)).size).toBeGreaterThan(1)
  })

  it('starts from the phone composer on Claude Code alone', async () => {
    const { client, user } = mount('/', { platform: 'ios' })
    await user.click(await screen.findByRole('link', { name: 'New mission' }))
    await user.type(await screen.findByLabelText('Goal'), 'Compare two ways to cache prices')
    await user.type(screen.getByLabelText('Goal'), ' /race{Enter}')
    expect(screen.getByText(/seats? on Claude Code/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Start →' }))
    await screen.findByRole('list', { name: 'Thread' })
    const mission = missionWith(client, 'Compare two ways to cache prices')
    // A named shape is the person's choice, kept as they made it.
    expect(mission?.decision).toMatchObject({ state: 'decided', source: 'person', topology: 'race' })
    const team = teamOf(client, mission?.id)
    expect(team.filter((ma) => ma.role === 'builder').length).toBeGreaterThan(1)
    expect(team.every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  it('starts an Auto mission from the new mission screen on a phone, decided by the rules', async () => {
    const { client, user } = mount('/missions/new', { platform: 'ios' })
    await user.type(await screen.findByLabelText('Goal'), 'Fix the typo in the README title')
    expect(screen.getByRole('checkbox', { name: 'Run every seat on Claude Code' })).toHaveProperty(
      'checked',
      true,
    )
    expect(screen.getByText(/Every role runs on Claude Code/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await screen.findByRole('list', { name: 'Thread' })
    const mission = missionWith(client, 'Fix the typo in the README title')
    expect(mission?.decision).toMatchObject({ state: 'decided', source: 'rules' })
    const team = teamOf(client, mission?.id)
    expect(team.length).toBeGreaterThan(0)
    expect(team.every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  it('turned off on a phone, the new mission screen seats every connected agent', async () => {
    const { client, user } = mount('/missions/new', { platform: 'ios' })
    await user.type(await screen.findByLabelText('Goal'), 'Add a rate limiter')
    await user.click(screen.getByRole('radio', { name: /^Swarm/ }))
    await user.click(screen.getByRole('checkbox', { name: 'Run every seat on Claude Code' }))
    expect(localStorage.getItem('astra.claudeCodeOnly')).toBe('off')
    expect(screen.getByText(/Astra picks the team from your 4 connected agents/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /start mission/i }))
    await screen.findByRole('list', { name: 'Thread' })
    await waitFor(() => {
      const team = teamOf(client, missionWith(client, 'Add a rate limiter')?.id)
      expect(new Set(team.map((ma) => ma.agentId)).size).toBeGreaterThan(1)
    })
  })

  it('starts an Auto mission from the home composer on Claude Code alone, decided by the rules', async () => {
    const { client, user } = mount('/')
    await user.type(await screen.findByLabelText('Goal'), 'Fix the typo in the README title')
    expect(screen.getByText(/seats? on Claude Code/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Start mission →' }))
    await screen.findByRole('list', { name: 'Thread' })
    const mission = missionWith(client, 'Fix the typo in the README title')
    expect(mission?.decision).toMatchObject({ state: 'decided', source: 'rules' })
    const team = teamOf(client, mission?.id)
    expect(team.length).toBeGreaterThan(0)
    expect(team.every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  it('keeps a shape named on the home composer as the person chose it', async () => {
    const { client, user } = mount('/')
    await user.type(await screen.findByLabelText('Goal'), 'Add a rate limiter')
    await user.type(screen.getByLabelText('Goal'), ' /swarm{Enter}')
    await user.click(screen.getByRole('button', { name: 'Start mission →' }))
    await screen.findByRole('list', { name: 'Thread' })
    const mission = missionWith(client, 'Add a rate limiter')
    expect(mission?.topology).toBe('swarm')
    expect(mission?.decision).toMatchObject({ state: 'decided', source: 'person', topology: 'swarm' })
    const team = teamOf(client, mission?.id)
    expect(team.length).toBeGreaterThan(2)
    expect(team.every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  it('starts an Auto mission from the phone composer on Claude Code alone, decided by the rules', async () => {
    const { client, user } = mount('/', { platform: 'ios' })
    await user.click(await screen.findByRole('link', { name: 'New mission' }))
    await user.type(await screen.findByLabelText('Goal'), 'Fix the typo in the README title')
    expect(screen.getByText(/seats? on Claude Code/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Start →' }))
    await screen.findByRole('list', { name: 'Thread' })
    const mission = missionWith(client, 'Fix the typo in the README title')
    expect(mission?.decision).toMatchObject({ state: 'decided', source: 'rules' })
    const team = teamOf(client, mission?.id)
    expect(team.length).toBeGreaterThan(0)
    expect(team.every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  for (const platform of ['mac', 'ios'] as const) {
    it(`turned off, the home composer seats every connected agent (${platform})`, async () => {
      localStorage.setItem('astra.claudeCodeOnly', 'off')
      const { client, user } = mount('/', { platform })
      if (platform === 'ios') await user.click(await screen.findByRole('link', { name: 'New mission' }))
      await user.type(await screen.findByLabelText('Goal'), 'Add a rate limiter')
      await user.type(screen.getByLabelText('Goal'), ' /swarm{Enter}')
      expect(screen.queryByText(/on Claude Code/)).toBeNull()
      await user.click(
        screen.getByRole('button', { name: platform === 'ios' ? 'Start →' : 'Start mission →' }),
      )
      await screen.findByRole('list', { name: 'Thread' })
      await waitFor(() => {
        const team = teamOf(client, missionWith(client, 'Add a rate limiter')?.id)
        expect(new Set(team.map((ma) => ma.agentId)).size).toBeGreaterThan(1)
      })
    })
  }
})

describe('a decision that waits for a person', () => {
  afterEach(() => localStorage.clear())

  async function waiting() {
    const client = new MockClient({ seed: demoSeed, latency: 0, decisionModel: unsure })
    const id = await createMission(client, {
      goal: 'Build a billing page',
      topology: 'auto',
      decide: 'jev',
      repoId: Object.keys(client.getState().repositories)[0] as string,
      baseBranch: 'main',
    })
    expect(client.getState().missions[id]).toMatchObject({ status: 'needsYou', topology: null })
    expect(client.getState().missions[id]?.decision).toMatchObject({ state: 'review', source: 'jev' })
    return { client, id }
  }

  it('is answered from the map: the core offers the likeliest shapes', async () => {
    const { client, id } = await waiting()
    const { user } = mount(`/missions/${id}/map`, { client })
    // No agents yet: the panel is the decision, with all five shapes.
    const panel = await screen.findByRole('list', { name: 'Odds of each shape' })
    expect(within(panel).getAllByRole('button', { name: /^Run as / })).toHaveLength(5)
    expect(screen.getAllByText(/choose how to run/i).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: '+ Add agent' })).toBeNull()

    await user.click(screen.getByRole('button', { name: /^Run as Pipeline ·/ }))

    const s = client.getState()
    expect(s.missions[id]?.decision).toMatchObject({
      state: 'decided',
      source: 'person',
      topology: 'pipeline',
      decidedBy: s.me,
    })
    expect(s.missions[id]).toMatchObject({ topology: 'pipeline', mode: 'split' })
    expect(teamOf(client, id).length).toBeGreaterThan(1)
    // The team unfolds on the map once it is chosen.
    expect(await screen.findByRole('button', { name: /^Builder/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Run as / })).toBeNull()
  })

  it('is answered from the thread on a phone', async () => {
    const { client, id } = await waiting()
    const { user } = mount(`/missions/${id}`, { client, platform: 'ios' })
    const how = await screen.findByRole('region', { name: 'How this mission runs' })
    expect(within(how).getByText('Choose how to run this')).toBeTruthy()
    expect(within(how).getByText(/Jev was not sure \(31%\)/)).toBeTruthy()

    await user.click(within(how).getByRole('button', { name: 'Run as Review loop' }))

    expect(client.getState().missions[id]?.decision).toMatchObject({ source: 'person', topology: 'loop' })
    expect(teamOf(client, id).map((ma) => ma.role)).toEqual(['builder', 'reviewer'])
    // Settled, it steps out of the thread and into the mission's details.
    await user.click(screen.getByRole('button', { name: 'Mission details' }))
    expect(
      within(screen.getByRole('region', { name: 'How this mission runs' })).getByText('Review loop'),
    ).toBeTruthy()
  })
})
