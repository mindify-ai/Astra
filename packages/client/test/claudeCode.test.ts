import { describe, expect, it } from 'vitest'
import { addPresetSkill, claudeCodeAgent, createMission, hasPresetSkill, saveSkill } from '../src/actions'
import { rolesFor } from '../src/decision'
import { MockClient } from '../src/mock'
import { demoSeed } from '../src/seed'
import { designSkills } from '../src/skillCatalog'
import { byteLength, MAX_SKILL_BYTES, MAX_SKILLS_BRIEF_BYTES, skillsLoad } from '../src/skills'
import type { AgentConnection, State } from '../src/types'

const client = () => new MockClient({ seed: demoSeed, latency: 0 })
const repoOf = (c: MockClient) => Object.keys(c.getState().repositories)[0] as string
const teamOf = (c: MockClient, id: string) =>
  Object.values(c.getState().missionAgents)
    .filter((ma) => ma.missionId === id)
    .sort((a, b) => a.id.localeCompare(b.id))

describe('design skills', () => {
  it('each fits a brief, and all of them load together', () => {
    const names = new Set(designSkills.map((p) => p.name))
    expect(names.size).toBe(designSkills.length)
    for (const p of designSkills) {
      expect(p.description.trim()).not.toBe('')
      expect(byteLength(p.instructions)).toBeLessThanOrEqual(MAX_SKILL_BYTES)
    }
    const total = designSkills.reduce((n, p) => n + byteLength(p.instructions), 0)
    expect(total).toBeLessThanOrEqual(MAX_SKILLS_BRIEF_BYTES / 2)
    const skills = Object.fromEntries(
      designSkills.map((p, i) => [`k${i}`, { kind: 'skill' as const, id: `k${i}`, enabled: true, ...p }]),
    )
    const load = skillsLoad({ skills })
    expect(load.loaded).toHaveLength(designSkills.length)
    expect(load.leftOut).toHaveLength(0)
  })

  it('adds a preset once', async () => {
    const c = client()
    const preset = designSkills[0]!
    expect(hasPresetSkill(c.getState(), preset)).toBe(false)
    const id = await addPresetSkill(c, preset)
    expect(await addPresetSkill(c, preset)).toBe(id)
    const named = Object.values(c.getState().skills).filter((k) => k.name === preset.name)
    expect(named).toHaveLength(1)
    expect(named[0]).toMatchObject({ enabled: true, instructions: preset.instructions.trim() })
    expect(hasPresetSkill(c.getState(), preset)).toBe(true)
  })

  it('keeps a skill the workspace wrote by hand under the same name, whatever its case and spacing', async () => {
    const c = client()
    const preset = designSkills.find((p) => p.presetId === 'design-accessibility')!
    const mine = await saveSkill(c, {
      name: `  ${preset.name.toUpperCase()} `,
      description: 'Our own checklist.',
      instructions: 'Follow the team accessibility checklist.',
    })
    const before = Object.keys(c.getState().skills).length
    expect(hasPresetSkill(c.getState(), preset)).toBe(true)
    expect(await addPresetSkill(c, preset)).toBe(mine)
    expect(Object.keys(c.getState().skills)).toHaveLength(before)
    expect(c.getState().skills[mine]).toMatchObject({
      description: 'Our own checklist.',
      instructions: 'Follow the team accessibility checklist.',
    })
  })
})

/** The demo agents, with some of them changed. */
const agentsWith = (...changed: AgentConnection[]): Pick<State, 'agents'> => {
  const agents = { ...client().getState().agents }
  for (const a of changed) agents[a.id] = a
  return { agents }
}
const demoAgent = (id: string) => client().getState().agents[id] as AgentConnection

describe('every seat on Claude Code', () => {
  it('finds the connected Claude Code agent by its adapter', () => {
    expect(claudeCodeAgent(client().getState())?.id).toBe('a-claude-code')
  })

  it('finds it by its adapter whatever it is called', () => {
    const renamed = { ...demoAgent('a-claude-code'), name: 'Anthropic CLI' }
    expect(claudeCodeAgent(agentsWith(renamed))?.id).toBe('a-claude-code')
  })

  it('prefers the adapter to an agent that is only called Claude Code', () => {
    // Sorts before a-claude-code, so a name match would win if it were checked first.
    const lookalike: AgentConnection = {
      ...demoAgent('a-codex'),
      id: 'a-aaa-lookalike',
      name: 'Claude Code',
      adapter: { type: 'acp', command: 'codex-acp', args: [] },
    }
    expect(claudeCodeAgent(agentsWith(lookalike))?.id).toBe('a-claude-code')
  })

  it('falls back to the name when no adapter runs claude-agent-acp', () => {
    const wrapped = {
      ...demoAgent('a-claude-code'),
      adapter: { type: 'acp' as const, command: 'my-claude-wrapper', args: [] },
    }
    expect(claudeCodeAgent(agentsWith(wrapped))?.id).toBe('a-claude-code')
    const other = { ...wrapped, name: 'Wrapped CLI' }
    expect(claudeCodeAgent(agentsWith(other))).toBeNull()
  })

  it('leaves out a disconnected Claude Code, and falls back to a connected one named so', () => {
    const off = { ...demoAgent('a-claude-code'), status: 'notConnected' as const }
    expect(claudeCodeAgent(agentsWith(off))).toBeNull()
    const named: AgentConnection = { ...demoAgent('a-codex'), id: 'a-named', name: 'Claude Code' }
    expect(claudeCodeAgent(agentsWith(off, named))?.id).toBe('a-named')
  })

  it('looks only at the agents a node can run', () => {
    const state = client().getState()
    expect(claudeCodeAgent(state, 'n-mark-desktop')?.id).toBe('a-claude-code')
    expect(claudeCodeAgent(state, 'n-elsewhere')).toBeNull()
    // An agent on no node in particular runs on any.
    const anywhere = { ...demoAgent('a-claude-code'), nodeId: null }
    expect(claudeCodeAgent(agentsWith(anywhere), 'n-elsewhere')?.id).toBe('a-claude-code')
  })

  it('seats an Auto mission on Claude Code alone, decided by the rules', async () => {
    const c = client()
    const id = await createMission(c, {
      goal: 'Add a settings page, a profile page and a billing page, with tests for each',
      topology: 'auto',
      decide: 'jev',
      repoId: repoOf(c),
      baseBranch: 'main',
      onlyAgentIds: ['a-claude-code'],
    })
    const m = c.getState().missions[id]
    expect(m?.decision).toMatchObject({ state: 'decided', source: 'rules', decidedBy: null })
    expect(m?.topology).not.toBeNull()
    const team = teamOf(c, id)
    expect(team.length).toBeGreaterThan(0)
    expect(team.every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  it('seats a named shape on Claude Code alone, with the roles it needs', async () => {
    const c = client()
    const id = await createMission(c, {
      goal: 'Add a rate limiter',
      topology: 'swarm',
      repoId: repoOf(c),
      baseBranch: 'main',
      onlyAgentIds: ['a-claude-code'],
    })
    const m = c.getState().missions[id]
    expect(m?.decision).toMatchObject({ state: 'decided', source: 'person', topology: 'swarm' })
    const d = m?.decision
    const team = teamOf(c, id)
    expect(team.map((ma) => ma.role)).toEqual(
      rolesFor('swarm', d?.size ?? 0, d?.risk ?? 0, d?.needsTests ?? 0, 1),
    )
    expect(team.every((ma) => ma.agentId === 'a-claude-code')).toBe(true)
  })

  it('leaves a hand-made team as it is', async () => {
    const c = client()
    const id = await createMission(c, {
      goal: 'Add a rate limiter',
      topology: 'auto',
      repoId: repoOf(c),
      baseBranch: 'main',
      onlyAgentIds: ['a-claude-code'],
      agents: [{ agentId: 'a-codex', role: 'builder', enabled: true }],
    })
    expect(teamOf(c, id).map((ma) => ma.agentId)).toEqual(['a-codex'])
  })
})
