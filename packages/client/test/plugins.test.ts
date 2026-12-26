import { describe, expect, it } from 'vitest'
import seed from '../../../fixtures/seed.json'
import { deleteSkill, installPlugin, removePlugin, saveSkill, setSkillEnabled } from '../src/actions'
import { MockClient } from '../src/mock'
import {
  installedPlugins,
  isNewerVersion,
  isPluginRecord,
  type Plugin,
  parsePlugin,
  pluginCatalog,
  pluginIdOf,
  pluginProblem,
  samplePluginSource,
} from '../src/plugins'
import { skillsLoad } from '../src/skills'
import type { SeedFile } from '../src/store'

const client = () => new MockClient({ seed: seed as SeedFile, latency: 0 })
const file = {
  astraPlugin: 1,
  id: 'team-docs',
  name: 'Team docs',
  version: '1.0.0',
  skills: [{ id: 'style', name: 'Docs style', instructions: ['One.', 'Two.'] }],
  agentTypes: [{ id: 'editor', name: 'Docs editor', role: 'reviewer', instructions: 'Review the docs.' }],
  mcpServers: [
    {
      id: 'search',
      name: 'docs-search',
      transport: { type: 'stdio', command: 'uvx', args: ['docs'], env: [{ name: 'TOKEN' }] },
    },
  ],
}
const parse = (change: object = {}) => parsePlugin(JSON.stringify({ ...file, ...change }))
const only = (c: MockClient) => installedPlugins(c.getState())[0]

describe('a plugin file', () => {
  it('is read, with lines joined and a value left out as a secret', () => {
    const p = parse()
    expect(p.skills[0]).toEqual({
      id: 'style',
      name: 'Docs style',
      description: '',
      instructions: 'One.\nTwo.',
    })
    expect(p.mcpServers[0]?.transport).toEqual({
      type: 'stdio',
      command: 'uvx',
      args: ['docs'],
      env: [{ name: 'TOKEN', value: null }],
    })
  })

  it('is refused with a reason a person can act on', () => {
    expect(() => parsePlugin('{')).toThrow(/Not valid JSON/)
    expect(() => parsePlugin('{"name":"x"}')).toThrow(/Not an Astra plugin/)
    expect(() => parsePlugin(' '.repeat(200_001))).toThrow(/up to 200 KB/)
    expect(() => parse({ astraPlugin: 2 })).toThrow(/uses format 2/)
    expect(() => parse({ id: 'a:b' })).toThrow(/"id"/)
    expect(() => parse({ version: '1' })).toThrow(/"version"/)
    expect(() => parse({ skills: [], agentTypes: [], mcpServers: [] })).toThrow(/empty/)
    expect(() => parse({ skills: [file.skills[0], file.skills[0]] })).toThrow(/have the id "style"/)
    expect(() => parse({ agentTypes: [{ ...file.agentTypes[0], role: 'boss' }] })).toThrow(/"role"/)
    expect(() => parse({ skills: [{ ...file.skills[0], instructions: 'x'.repeat(8_001) }] })).toThrow(
      /over 8000 bytes/,
    )
    expect(() => parse({ skills: [{ ...file.skills[0], instructions: 'fine\u202e' }] })).toThrow(/hidden/)
    expect(() => parse({ mcpServers: [{ ...file.mcpServers[0], name: 'astra-thermal' }] })).toThrow(
      /Astra's own/,
    )
  })

  it('compares versions as numbers', () => {
    expect(isNewerVersion('1.10.0', '1.9.0')).toBe(true)
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false)
    expect(isNewerVersion('1.9.9', '2.0.0')).toBe(false)
  })
})

describe('installing a plugin', () => {
  it('adds ordinary entities and a record no brief carries, and removes all of it', async () => {
    const c = client()
    const before = c.getState()
    await installPlugin(c, parse(), { agentId: 'a-codex' })
    const s = c.getState()
    expect(s.skills['plugin:team-docs:skill:style']).toMatchObject({ name: 'Docs style', enabled: true })
    expect(s.agentTypes['plugin:team-docs:agentType:editor']).toMatchObject({ agentId: 'a-codex' })
    expect(s.mcpServers['plugin:team-docs:mcpServer:search']).toMatchObject({ name: 'docs-search' })
    expect(s.skills['plugin:team-docs']?.enabled).toBe(false)
    expect(skillsLoad(s).loaded.some(isPluginRecord)).toBe(false)
    expect(only(c)).toMatchObject({ id: 'team-docs', plugin: parse(), changed: false })

    await removePlugin(c, 'team-docs')
    expect(c.getState().skills).toEqual(before.skills)
    expect(c.getState().agentTypes).toEqual(before.agentTypes)
    expect(c.getState().mcpServers).toEqual(before.mcpServers)
    // And it can come back.
    await installPlugin(c, parse(), { agentId: 'a-codex' })
    expect(only(c)?.changed).toBe(false)
  })

  it('updates by part id, keeps the choices made here, and deletes what the new version dropped', async () => {
    const c = client()
    await installPlugin(c, parse(), { agentId: 'a-codex' })
    await setSkillEnabled(c, 'plugin:team-docs:skill:style', false)
    // Turning a skill off is a choice, not an edit.
    expect(only(c)?.changed).toBe(false)
    const next = parse({
      version: '1.1.0',
      skills: [{ ...file.skills[0], instructions: 'Three.' }],
      mcpServers: [],
    })
    await installPlugin(c, next)
    const s = c.getState()
    expect(s.skills['plugin:team-docs:skill:style']).toMatchObject({ instructions: 'Three.', enabled: false })
    expect(s.agentTypes['plugin:team-docs:agentType:editor']?.agentId).toBe('a-codex')
    expect(s.mcpServers['plugin:team-docs:mcpServer:search']).toBeUndefined()
    expect(only(c)?.plugin?.version).toBe('1.1.0')
  })

  it('says when a part was edited or deleted, and restores it', async () => {
    const c = client()
    await installPlugin(c, parse(), { agentId: 'a-codex' })
    const id = 'plugin:team-docs:skill:style'
    await saveSkill(c, { id, name: 'Docs style', description: '', instructions: 'Mine.' })
    expect(only(c)?.changed).toBe(true)
    await deleteSkill(c, id)
    expect(only(c)?.changed).toBe(true)
    await installPlugin(c, only(c)?.plugin as Plugin)
    expect(c.getState().skills[id]?.instructions).toBe('One.\nTwo.')
    expect(only(c)?.changed).toBe(false)
  })

  it('is refused without an agent for its types, or when a server name is taken', async () => {
    const c = client()
    await expect(installPlugin(c, parse())).rejects.toThrow(/Connect an agent/)
    const taken = parse({ mcpServers: [{ ...file.mcpServers[0], name: 'github' }] })
    expect(pluginProblem(c.getState(), taken)).toMatch(/named github/)
    await expect(installPlugin(c, taken, { agentId: 'a-codex' })).rejects.toThrow(/named github/)
    expect(installedPlugins(c.getState())).toEqual([])
  })

  it('can still remove a plugin whose record was damaged', async () => {
    const c = client()
    await installPlugin(c, parse(), { agentId: 'a-codex' })
    await saveSkill(c, { id: 'plugin:team-docs', name: 'x', description: '', instructions: 'broken' })
    expect(only(c)).toMatchObject({ id: 'team-docs', plugin: null })
    await removePlugin(c, 'team-docs')
    expect(installedPlugins(c.getState())).toEqual([])
  })
})

it('the plugins that come with Astra are valid, and the sample is one of them', () => {
  expect(pluginCatalog.map((p) => p.id)).toContain(parsePlugin(samplePluginSource).id)
  expect(pluginIdOf('sk-commit-style')).toBeNull()
})
