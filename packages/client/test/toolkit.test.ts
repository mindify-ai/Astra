import { describe, expect, it } from 'vitest'
import { mcpServerProblem } from '../src/mcp'
import { mcpPresets, mcpPublisher } from '../src/mcpCatalog'
import { OfficialMcpRegistry, registryServer, unfilled } from '../src/mcpRegistry'
import { matchesSkill, skillKits } from '../src/skillKits'
import { MAX_SKILL_BYTES, MAX_SKILLS_BRIEF_BYTES, skillBytes, skillsFit } from '../src/skills'
import type { Skill } from '../src/types'

const entry = (server: Record<string, unknown>, official: Record<string, unknown> = {}) => ({
  server: { description: '', version: '1.0.0', ...server },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true, ...official } },
})
const http = (url: string, headers: unknown[] = []) => ({
  remotes: [{ type: 'streamable-http', url, headers }],
})

describe('the skill gallery', () => {
  const all = skillKits.flatMap((k) => k.skills)

  it('has every kit, with skills an agent gets whole and names used once', () => {
    expect(skillKits.map((k) => k.name)).toEqual(['Design', 'DevKits', 'SecKits', 'LabKits'])
    for (const s of all) {
      expect(skillBytes(s), s.name).toBeLessThanOrEqual(MAX_SKILL_BYTES)
      expect(s.description, s.name).not.toBe('')
    }
    expect(new Set(all.map((s) => s.presetId)).size).toBe(all.length)
    expect(new Set(all.map((s) => s.name.toLowerCase())).size).toBe(all.length)
  })

  it('takes imported skills from one pinned commit each', () => {
    for (const kit of skillKits.filter((k) => k.commit)) {
      expect(kit.commit).toMatch(/^([0-9a-f]{40}|[0-9a-f]{64})$/) // SHA-1, or SHA-256 repositories
      for (const s of kit.skills) expect(s.url, s.name).toContain(`/${kit.commit}/`)
    }
  })

  it('is searched by words in any order, over names, descriptions and kits', () => {
    const skill = { name: 'Threat model', description: 'Before a design is built' }
    expect(matchesSkill('model THREAT', skill)).toBe(true)
    expect(matchesSkill('threat seckits', skill, { name: 'SecKits', about: '' })).toBe(true)
    expect(matchesSkill('threat zebra', skill)).toBe(false)
  })

  it('knows when one more skill fits, and when it would push another out', () => {
    const on = (id: string, name: string, bytes: number): Skill => ({
      kind: 'skill',
      id,
      name,
      description: '',
      instructions: 'x'.repeat(bytes),
      enabled: true,
    })
    const third = Math.floor(MAX_SKILLS_BRIEF_BYTES / 3) - 100
    const skills = { b: on('b', 'B', third), c: on('c', 'C', third) }
    expect(skillsFit({ skills }, [{ name: 'A', instructions: 'x'.repeat(1000) }])).toBe(true)
    const full = { ...skills, d: on('d', 'D', third) }
    // It would load itself, by its name, but cost D its place.
    expect(skillsFit({ skills: full }, [{ name: 'A', instructions: 'x'.repeat(1000) }])).toBe(false)
  })
})

describe('MCP presets', () => {
  it('can all be saved together as they are', () => {
    for (const p of mcpPresets)
      expect(
        mcpServerProblem(
          p,
          mcpPresets.filter((o) => o !== p),
        ),
        p.title,
      ).toBeNull()
    expect(new Set(mcpPresets.map((p) => p.presetId)).size).toBe(mcpPresets.length)
  })
})

describe('MCP publishers', () => {
  it('are known by the namespace the registry verified, never by the name after it', () => {
    expect(mcpPublisher('com.stripe/mcp')).toEqual({ verified: 'stripe.com', known: 'Stripe' })
    expect(mcpPublisher('com.microsoft.azure/mcp').known).toBe('Microsoft')
    expect(mcpPublisher('io.github.upstash/context7').known).toBe('Upstash')
    for (const lookalike of [
      'io.github.someone/stripe',
      'com.stripe-mcp/mcp',
      'com.example.stripe/mcp',
      'io.github.github-tools/github',
      'io.github.github.evil/github',
    ])
      expect(mcpPublisher(lookalike).known, lookalike).toBeNull()
    expect(mcpPublisher('io.github.someone/stripe').verified).toBe('github.com/someone')
  })
})

describe('MCP Registry entries', () => {
  it('become drafts whose secrets carry no value', () => {
    const s = registryServer(
      entry({
        name: 'com.example/tools-mcp',
        ...http('https://{region}.example.com/mcp', [
          { name: 'Authorization', isRequired: true, isSecret: true, value: 'Bearer {key}' },
          { name: 'X-Mode', isRequired: true, value: 'fast' },
          { name: 'X-Trace' },
        ]),
      }),
    )
    expect(s).toMatchObject({
      name: 'tools',
      transport: {
        type: 'http',
        headers: [
          { name: 'Authorization', value: null },
          { name: 'X-Mode', value: 'fast' },
        ],
      },
      fill: ['{region}'],
      optional: ['X-Trace'],
    })
    if (!s?.transport) throw new Error('no transport')
    expect(unfilled(s.transport, s.fill)).toBe('{region}')
  })

  it('start a package at the version listed, unless it takes a secret on its command line', () => {
    const pack = (packageArguments: unknown[]) =>
      registryServer(
        entry({
          name: 'com.example/mcp',
          packages: [
            {
              registryType: 'npm',
              identifier: '@ex/mcp',
              version: '1.2.3',
              transport: { type: 'stdio' },
              packageArguments,
            },
          ],
        }),
      )
    expect(pack([{ type: 'positional', valueHint: 'path', isRequired: true }])).toMatchObject({
      name: 'example',
      transport: { type: 'stdio', command: 'npx', args: ['-y', '@ex/mcp@1.2.3', '<path>'], env: [] },
      fill: ['<path>'],
    })
    const secret = pack([{ type: 'named', name: '--key', isRequired: true, isSecret: true }])
    expect(secret?.transport).toBeNull()
    expect(secret?.why).toMatch(/secret on its command line/)
  })

  it('are left out or unreachable when they are not what Astra can use', () => {
    expect(
      registryServer(entry({ name: 'com.example/old', ...http('https://e.com') }, { status: 'deleted' })),
    ).toBeNull()
    expect(registryServer({ server: { name: 'no namespace' } })).toBeNull()
    expect(registryServer(null)).toBeNull()
    for (const url of ['http://e.com/mcp', 'javascript:alert(1)', 'https://user:pw@e.com/mcp'])
      expect(registryServer(entry({ name: 'com.example/x', ...http(url) }))?.transport, url).toBeNull()
  })
})

describe('the registry client', () => {
  const answering = (reply: (url: URL) => Response | Promise<Response>) => {
    const asked: { url: URL; init?: RequestInit }[] = []
    const client = new OfficialMcpRegistry(async (input, init) => {
      const url = new URL(String(input))
      asked.push({ url, init })
      return reply(url)
    })
    return { asked, client }
  }

  it('sends only the words, and puts known publishers apart', async () => {
    const { asked, client } = answering(() =>
      Response.json({
        servers: [
          entry({ name: 'com.stripe/mcp', ...http('https://mcp.stripe.com') }),
          entry({ name: 'io.github.someone/stripe', ...http('https://e.com/mcp') }),
        ],
        metadata: {},
      }),
    )
    const found = await client.search('stripe')
    expect(found.known.map((s) => s.id)).toEqual(['com.stripe/mcp'])
    expect(found.others.map((s) => s.id)).toEqual(['io.github.someone/stripe'])
    for (const { url } of asked) {
      expect(url.host).toBe('registry.modelcontextprotocol.io')
      expect([...url.searchParams.keys()].sort()).toEqual(['limit', 'search', 'version'])
    }
  })

  it('asks nothing for one or two letters, and says so when the registry fails', async () => {
    const { asked, client } = answering(() => new Response('', { status: 503 }))
    expect(await client.search('ab')).toEqual({ known: [], others: [], more: false })
    expect(asked).toHaveLength(0)
    await expect(client.search('stripe')).rejects.toThrow('The MCP Registry answered 503.')
    const offline = new OfficialMcpRegistry(() => Promise.reject(new TypeError('offline')))
    await expect(offline.search('stripe')).rejects.toThrow('The MCP Registry did not answer.')
  })
})
