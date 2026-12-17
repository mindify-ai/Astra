import { describe, expect, it } from 'vitest'
import fixture from '../../../fixtures/decision-conformance.json'
import seed from '../../../fixtures/seed.json'
import { createMission, rosterOf, setTopology, titleFromGoal } from '../src/actions'
import {
  type DecisionAnswer,
  type DecisionInput,
  decideByRules,
  decidedByLabel,
  decisionByPerson,
  decisionFrom,
  oddsFromScores,
  REVIEW_BELOW,
  type RosterAgent,
  rolesFor,
  seat,
  teamFor,
  topologies,
  topologyOf,
} from '../src/decision'
import { MockClient, topologyTaskId } from '../src/mock'
import { parseMissionSpec, specSummary, withSection } from '../src/spec'
import type { SeedFile } from '../src/store'
import type { Role, Topology } from '../src/types'

interface Case {
  name: string
  input: DecisionInput
  answer: DecisionAnswer
  roster: RosterAgent[]
  team: { role: Role; agentId: string }[]
}
interface Team {
  name: string
  topology: Topology
  size: number
  risk: number
  needsTests: number
  roster: RosterAgent[]
  roles: Role[]
  team: { role: Role; agentId: string }[]
}

const AT = '2026-11-21T09:00:00Z'

describe('the rules scorer and team builder (fixtures/decision-conformance.json)', () => {
  for (const c of fixture.cases as Case[]) {
    it(c.name, () => {
      const answer = decideByRules(c.input)
      expect(answer).toEqual(c.answer)
      expect(answer.probabilities.reduce((n, o) => n + o.p, 0)).toBe(100)
      expect(teamFor(decisionFrom(answer, 'rules', AT), c.roster)).toEqual(c.team)
    })
  }
  for (const t of fixture.teams as Team[]) {
    it(t.name, () => {
      const roles = rolesFor(t.topology, t.size, t.risk, t.needsTests, t.roster.length)
      expect(roles).toEqual(t.roles)
      expect(seat(roles, t.roster)).toEqual(t.team)
    })
  }
})

describe('decisions', () => {
  const answer = (confidence: number): DecisionAnswer => ({
    ...decideByRules({ goal: 'Add a rate limiter', doneWhen: [], constraints: [], agents: 2 }),
    confidence,
    model: 'decider-1',
  })

  it('a model that is not sure waits for a person; the rules never ask', () => {
    expect(decisionFrom(answer(REVIEW_BELOW - 1), 'jev', AT)).toMatchObject({
      state: 'review',
      decidedAt: null,
    })
    expect(decisionFrom(answer(REVIEW_BELOW), 'jev', AT)).toMatchObject({ state: 'decided', decidedAt: AT })
    expect(decisionFrom(answer(10), 'rules', AT).state).toBe('decided')
  })

  it("a person's choice keeps what the model said beside it", () => {
    const before = decisionFrom(answer(30), 'jev', AT)
    const input = { goal: 'Add a rate limiter', doneWhen: [], constraints: [], agents: 2 }
    const d = decisionByPerson('loop', before, input, 'p-mark', AT)
    expect(d).toMatchObject({
      state: 'decided',
      source: 'person',
      topology: 'loop',
      confidence: null,
      decidedBy: 'p-mark',
      model: 'decider-1',
      size: before.size,
    })
    expect(d.probabilities).toEqual(before.probabilities)
    expect(decidedByLabel(d)).toBe('Chosen by hand')
    expect(decidedByLabel(before)).toBe('Jev · 30%')
  })

  it('odds always add up to 100, largest first', () => {
    const odds = oddsFromScores([
      ['solo', 1],
      ['pipeline', 1],
      ['swarm', 1],
      ['race', 0],
      ['loop', 0],
    ])
    expect(odds.reduce((n, o) => n + o.p, 0)).toBe(100)
    expect(odds.map((o) => o.p)).toEqual([...odds.map((o) => o.p)].sort((a, b) => b - a))
    expect(odds).toHaveLength(topologies.length)
  })

  it('a mission from before topologies is read from its mode and agents', () => {
    expect(topologyOf({ topology: null, mode: 'race' }, 3)).toBe('race')
    expect(topologyOf({ topology: null, mode: 'split' }, 1)).toBe('solo')
    expect(topologyOf({ topology: null, mode: 'split' }, 4)).toBe('pipeline')
    expect(topologyOf({ topology: 'swarm', mode: 'split' }, 1)).toBe('swarm')
  })
})

describe('the spec in a prompt', () => {
  it('reads done-when and constraint sections and leaves the goal', () => {
    const p = parseMissionSpec(
      [
        'Add a rate limiter to the gateway.',
        'It should be a token bucket.',
        '',
        'Done when:',
        '- The gateway tests pass',
        '- [ ] An empty bucket answers 429',
        '',
        'Constraints: keep the public API',
        '* no new dependencies',
      ].join('\n'),
    )
    expect(p.goal).toBe('Add a rate limiter to the gateway.\nIt should be a token bucket.')
    expect(p.spec).toEqual({
      doneWhen: ['The gateway tests pass', 'An empty bucket answers 429'],
      constraints: ['keep the public API', 'no new dependencies'],
    })
    expect(specSummary(p.spec)).toBe('2 checks · 2 constraints')
  })

  it('a sentence that merely starts with a heading word is not a heading', () => {
    const p = parseMissionSpec('Checks out the repo and keep going: fix the build.\nRules are rules.')
    expect(p.spec).toBeNull()
    expect(p.goal).toContain('Checks out the repo')
    expect(specSummary(null)).toBe('')
  })

  it('adds a section heading once', () => {
    const once = withSection('Fix the build', 'doneWhen')
    expect(once).toMatch(/Done when:\n- $/)
    expect(withSection(once, 'doneWhen')).toBe(once)
    expect(withSection(`${once}it is green`, 'doneWhen')).toBe(`${once}it is green\n- `)
    expect(withSection(`${once}it is green`, 'constraints')).toBe(`${once}it is green\n\nConstraints:\n- `)
    expect(parseMissionSpec(`${once}it is green`).spec).toEqual({
      doneWhen: ['it is green'],
      constraints: [],
    })
  })

  it('reads a prompt with very long runs of one character without slowing down', () => {
    const spaces = ' '.repeat(100_000)
    const started = Date.now()
    expect(parseMissionSpec(`* []${spaces}\nDone when:\n- ${spaces}it is green`).spec).toEqual({
      doneWhen: ['it is green'],
      constraints: [],
    })
    expect(titleFromGoal(`Fix the build${'!'.repeat(100_000)}`)).toBe('Fix the build')
    expect(
      decideByRules({ goal: `${'\t'.repeat(100_000)}- a`, doneWhen: [], constraints: [], agents: 2 }),
    ).toBeTruthy()
    expect(withSection(`Fix the build${spaces}`, 'doneWhen')).toBe('Fix the build\n\nDone when:\n- ')
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('a mission the node organises', () => {
  const mock = (decisionModel?: (input: DecisionInput) => DecisionAnswer | null) =>
    new MockClient({ seed: seed as SeedFile, latency: 0, decisionModel })
  const draft = { repoId: 'r-atlas', baseBranch: 'main' }
  const teamOf = (c: MockClient, id: string) =>
    Object.values(c.getState().missionAgents)
      .filter((ma) => ma.missionId === id)
      .sort((a, b) => a.id.localeCompare(b.id))

  it('is put with no team; the node decides by rules and seats connected agents', async () => {
    const c = mock()
    const repoId = Object.keys(c.getState().repositories)[0] ?? draft.repoId
    const id = await createMission(c, {
      ...draft,
      repoId,
      topology: 'auto',
      goal: 'Fix the typo in the README title\n\nDone when:\n- The title reads Astra',
    })
    const s = c.getState()
    const m = s.missions[id]
    expect(m?.goal).toBe('Fix the typo in the README title')
    expect(m?.spec).toEqual({ doneWhen: ['The title reads Astra'], constraints: [] })
    expect(m?.decision).toMatchObject({ state: 'decided', source: 'rules', topology: 'solo' })
    expect(m).toMatchObject({ topology: 'solo', mode: 'split', status: 'working' })
    const team = teamOf(c, id)
    expect(team.map((ma) => [ma.id, ma.role])).toEqual([[`${id}-ma-0`, 'builder']])
    expect(rosterOf(s).map((a) => a.id)).toContain(team[0]?.agentId)
    // The thread keeps the prompt as it was typed.
    expect(s.messages[`${id}-goal`]?.body).toContain('Done when:')
  })

  it("a named topology is the person's decision, and the node still seats the team", async () => {
    const c = mock()
    const repoId = Object.keys(c.getState().repositories)[0] ?? draft.repoId
    const id = await createMission(c, { ...draft, repoId, topology: 'loop', goal: 'Add a rate limiter' })
    const s = c.getState()
    expect(s.missions[id]?.decision).toMatchObject({ state: 'decided', source: 'person', decidedBy: s.me })
    expect(s.missions[id]?.topology).toBe('loop')
    expect(teamOf(c, id).map((ma) => ma.role)).toEqual(['builder', 'reviewer'])
    // latency 0 plays the whole loop at once: two rounds, then a result to review.
    expect(s.results[`res-${id}`]).toBeDefined()
    expect(s.missions[id]?.status).toBe('needsYou')
    expect(Object.values(s.tasks).some((t) => t.title === 'Round 2: address the review')).toBe(true)
  })

  it('a swarm gives each builder a slice and a branch of its own', async () => {
    const c = mock()
    const repoId = Object.keys(c.getState().repositories)[0] ?? draft.repoId
    const id = await createMission(c, {
      ...draft,
      repoId,
      topology: 'swarm',
      goal: 'Port the CLI and the docs',
    })
    const s = c.getState()
    const builders = teamOf(c, id).filter((ma) => ma.role === 'builder')
    expect(builders.length).toBeGreaterThanOrEqual(2)
    expect(builders.map((b) => b.branch)).toEqual(
      builders.map((_, i) => `${s.missions[id]?.branch}-${String.fromCharCode(97 + i)}`),
    )
    expect(s.missions[id]?.mode).toBe('split')
    expect(Object.keys(s.results).filter((r) => r === `res-${id}`)).toHaveLength(1)
  })

  it('a model that is not sure asks; setTopology answers and the mission runs', async () => {
    const c = mock((input) => ({ ...decideByRules(input), confidence: 41, model: 'decider-1' }))
    const repoId = Object.keys(c.getState().repositories)[0] ?? draft.repoId
    const id = await createMission(c, {
      ...draft,
      repoId,
      topology: 'auto',
      decide: 'jev',
      goal: 'Add a rate limiter',
    })
    let s = c.getState()
    expect(s.missions[id]).toMatchObject({ status: 'needsYou', topology: null })
    expect(s.missions[id]?.decision).toMatchObject({ state: 'review', source: 'jev', confidence: 41 })
    expect(teamOf(c, id)).toHaveLength(0)
    expect(s.tasks[topologyTaskId(id)]).toMatchObject({ column: 'needsYou', title: 'Choose how to run this' })

    expect(await setTopology(c, id, 'pipeline')).toEqual({ ok: true, error: null })
    s = c.getState()
    expect(s.missions[id]?.decision).toMatchObject({
      state: 'decided',
      source: 'person',
      topology: 'pipeline',
      model: 'decider-1',
    })
    expect(s.missions[id]).toMatchObject({ topology: 'pipeline', status: 'working' })
    expect(s.tasks[topologyTaskId(id)]?.column).toBe('done')
    expect(teamOf(c, id).length).toBeGreaterThan(0)
    expect(await setTopology(c, id, 'solo')).toEqual({
      ok: false,
      error: 'this mission is not waiting for a topology',
    })
  })

  it('a sure model decides, and a relay without one falls back to the rules', async () => {
    const sure = mock((input) => ({
      ...decideByRules(input),
      topology: 'loop',
      confidence: 90,
      model: 'decider-1',
    }))
    const repoId = Object.keys(sure.getState().repositories)[0] ?? draft.repoId
    const a = await createMission(sure, {
      ...draft,
      repoId,
      topology: 'auto',
      decide: 'jev',
      goal: 'Add a limiter',
    })
    expect(sure.getState().missions[a]?.decision).toMatchObject({
      state: 'decided',
      source: 'jev',
      topology: 'loop',
    })

    const none = mock()
    const b = await createMission(none, {
      ...draft,
      repoId,
      topology: 'auto',
      decide: 'jev',
      goal: 'Add a limiter',
    })
    expect(none.getState().missions[b]?.decision).toMatchObject({
      state: 'decided',
      source: 'rules',
      model: null,
    })
  })

  it('a team set by hand is kept, and a draft from before topologies is put as it always was', async () => {
    const c = mock()
    const s0 = c.getState()
    const repoId = Object.keys(s0.repositories)[0] ?? draft.repoId
    const agentId = rosterOf(s0)[0]?.id ?? ''
    const mine = await createMission(c, {
      ...draft,
      repoId,
      topology: 'auto',
      goal: 'Fix the typo in the README title',
      agents: [{ agentId, role: 'builder', enabled: true }],
    })
    expect(teamOf(c, mine)).toHaveLength(1)
    // The shape of a hand-made team is the person's: it runs in turn, as it always did.
    expect(c.getState().missions[mine]?.decision).toMatchObject({
      state: 'decided',
      source: 'person',
      topology: 'solo',
    })

    const old = await createMission(c, {
      ...draft,
      repoId,
      mode: 'split',
      goal: 'Done when: never parsed',
      agents: [{ agentId, role: 'builder', enabled: true }],
    })
    expect(c.getState().missions[old]).toMatchObject({
      goal: 'Done when: never parsed',
      topology: null,
      decision: null,
      spec: null,
    })
  })
})
