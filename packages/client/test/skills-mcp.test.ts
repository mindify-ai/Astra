import { describe, expect, it } from 'vitest'
import fixture from '../../../fixtures/mcp-conformance.json'
import seed from '../../../fixtures/seed.json'
import {
  deleteMcpServer,
  deleteSkill,
  saveMcpServer,
  saveSkill,
  setMcpServerEnabled,
  setSkillEnabled,
} from '../src/actions'
import { mcpFingerprint, mcpSecretName, mcpSecrets, mcpServerProblem, takesMcpServers } from '../src/mcp'
import { MockClient } from '../src/mock'
import { emptyState } from '../src/reducer'
import { MAX_SKILL_BYTES, MAX_SKILLS_BRIEF_BYTES, skillsLoad } from '../src/skills'
import type { SeedFile } from '../src/store'
import type { McpTransport, Skill } from '../src/types'

const client = () => new MockClient({ seed: seed as SeedFile, latency: 0 })

describe('skills', () => {
  it('are saved, edited, turned off and deleted', async () => {
    const c = client()
    const id = await saveSkill(c, {
      name: ' Release notes ',
      description: 'Use at release.',
      instructions: ' x ',
    })
    expect(id).toMatch(/^sk-release-notes-[a-z0-9]{6}$/)
    expect(c.getState().skills[id]).toEqual({
      kind: 'skill',
      id,
      name: 'Release notes',
      description: 'Use at release.',
      instructions: 'x',
      enabled: true,
    })
    await setSkillEnabled(c, id, false)
    // An edit keeps it off.
    await saveSkill(c, { id, name: 'Release notes', description: '', instructions: 'y' })
    expect(c.getState().skills[id]).toMatchObject({ enabled: false, instructions: 'y' })
    await deleteSkill(c, id)
    expect(c.getState().skills[id]).toBeUndefined()
    expect(c.getState().skills['sk-commit-style']?.enabled).toBe(true)
  })

  it('load by name within the size limits the runner node uses', () => {
    const skill = (id: string, name: string, instructions: string, enabled = true): Skill => ({
      kind: 'skill',
      id,
      name,
      description: '',
      instructions,
      enabled,
    })
    const long = 'é'.repeat(MAX_SKILL_BYTES)
    const skills = Object.fromEntries(
      [
        skill('e', 'E', 'y'),
        skill('d', 'D', long),
        skill('c', 'C', 'x'.repeat(MAX_SKILL_BYTES - 1)),
        skill('b', 'B', long),
        skill('a', 'A', long),
        skill('off', 'Off', 'never', false),
        skill('blank', 'Blank', '   '),
      ].map((s) => [s.id, s]),
    )
    const load = skillsLoad({ ...emptyState(), skills })
    expect(load.loaded.map((s) => s.name)).toEqual(['A', 'B', 'C', 'E'])
    expect(load.leftOut.map((s) => s.name)).toEqual(['D'])
    expect(load.bytes).toBe(MAX_SKILLS_BRIEF_BYTES)
  })
})

describe('MCP servers', () => {
  it('fingerprints and secret names match the runner node (fixtures/mcp-conformance.json)', () => {
    expect(fixture.cases.length).toBeGreaterThan(0)
    for (const c of fixture.cases) {
      const transport = c.transport as McpTransport
      expect(mcpFingerprint(transport), c.name).toBe(c.fingerprint)
      for (const [variable, name] of Object.entries(c.secretNames))
        expect(mcpSecretName(transport, variable), c.name).toBe(name)
    }
  })

  it('are saved without any secret value, turned off and deleted', async () => {
    const c = client()
    const transport: McpTransport = {
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      env: [
        { name: 'API_KEY', value: null },
        { name: 'MODE', value: 'fast' },
      ],
    }
    const id = await saveMcpServer(c, { name: 'fetch', transport })
    expect(c.getState().mcpServers[id]).toEqual({
      kind: 'mcpServer',
      id,
      name: 'fetch',
      transport,
      enabled: true,
    })
    expect(mcpSecrets(transport)).toEqual(['API_KEY'])
    await setMcpServerEnabled(c, id, false)
    await saveMcpServer(c, { id, name: 'fetch', transport: { ...transport, args: ['mcp-server-fetch@2'] } })
    expect(c.getState().mcpServers[id]?.enabled).toBe(false)
    await deleteMcpServer(c, id)
    expect(c.getState().mcpServers[id]).toBeUndefined()
  })

  it('a changed command, argument or value gives its secrets another name', () => {
    const t: McpTransport = {
      type: 'stdio',
      command: 'npx',
      args: ['a'],
      env: [{ name: 'TOKEN', value: null }],
    }
    const name = mcpSecretName(t, 'TOKEN')
    expect(name).toMatch(/^mcp_[0-9a-f]{16}_token$/)
    expect(mcpSecretName({ ...t, args: ['b'] }, 'TOKEN')).not.toBe(name)
    expect(mcpSecretName({ ...t, command: 'sh' }, 'TOKEN')).not.toBe(name)
    expect(mcpSecretName({ ...t, env: [...t.env, { name: 'URL', value: 'https://x' }] }, 'TOKEN')).not.toBe(
      name,
    )
    expect(mcpSecretName({ ...t }, 'TOKEN')).toBe(name)
  })

  it('says what is wrong with a server before it is saved', () => {
    const stdio: McpTransport = { type: 'stdio', command: 'npx', args: [], env: [] }
    const http = (url: string, secret = false): McpTransport => ({
      type: 'http',
      url,
      headers: secret ? [{ name: 'Authorization', value: null }] : [],
    })
    const others = [{ name: 'github' }]
    expect(mcpServerProblem({ name: 'docs', transport: stdio }, others)).toBeNull()
    expect(mcpServerProblem({ name: ' ', transport: stdio }, others)).toBe('Give the server a name')
    expect(mcpServerProblem({ name: 'github', transport: stdio }, others)).toBe(
      'Another server has this name',
    )
    expect(mcpServerProblem({ name: 'astra-thermal', transport: stdio }, others)).toMatch(/Astra's own/)
    expect(mcpServerProblem({ name: 'x', transport: { ...stdio, command: '' } }, others)).toMatch(/command/)
    expect(mcpServerProblem({ name: 'x', transport: http('mcp.example.com') }, others)).toMatch(/URL/)
    expect(mcpServerProblem({ name: 'x', transport: http('http://mcp.example.com', true) }, others)).toBe(
      'A secret header is only sent over https',
    )
    expect(
      mcpServerProblem({ name: 'x', transport: http('http://localhost:3000/mcp', true) }, others),
    ).toBeNull()
    expect(
      mcpServerProblem({ name: 'x', transport: http('https://mcp.example.com/mcp', true) }, others),
    ).toBeNull()
  })

  it('go to agents spoken to over ACP only', () => {
    const agents = client().getState().agents
    expect(takesMcpServers(agents['a-claude-code'] ?? { adapter: null })).toBe(true)
    expect(takesMcpServers(agents['a-langgraph'] ?? { adapter: null })).toBe(false)
    expect(takesMcpServers({ adapter: { type: 'command', command: 'opencode', args: ['acp'] } })).toBe(true)
    expect(takesMcpServers(agents['a-astra-code'] ?? { adapter: null })).toBe(true)
    expect(takesMcpServers({ adapter: { type: 'opencode', model: null } })).toBe(true)
    expect(takesMcpServers({ adapter: { type: 'builtin', provider: 'auto', model: null } })).toBe(false)
  })
})
