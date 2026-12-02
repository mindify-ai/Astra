import { describe, expect, it } from 'vitest'
import seed from '../../../fixtures/seed.json'
import { archiveMission, createMission, deleteMission, sendMessage } from '../src/actions'
import { MockClient } from '../src/mock'
import type { SeedFile } from '../src/store'

const client = () => new MockClient({ seed: seed as SeedFile, latency: 0 })

describe('archiving and deleting missions', () => {
  it('archives a running mission: agents stop, approvals are denied, and it can come back', async () => {
    const c = client()
    expect(await archiveMission(c, 'm-014')).toEqual({ ok: true, error: null })
    let s = c.getState()
    expect(s.missions['m-014']?.archivedAt).not.toBeNull()
    expect(s.missions['m-014']?.status).toBe('needsYou')
    expect(s.missionAgents['ma-014-builder']).toMatchObject({
      status: 'idle',
      statusDetail: 'stopped: archived',
    })
    expect(s.approvals['ap-0042']?.state).toBe('denied')
    expect(await archiveMission(c, 'm-014', false)).toEqual({ ok: true, error: null })
    s = c.getState()
    expect(s.missions['m-014']?.archivedAt).toBeNull()
  })

  it('deletes a mission and everything in it', async () => {
    const c = client()
    expect(await deleteMission(c, 'm-015')).toEqual({ ok: true, error: null })
    const s = c.getState()
    expect(s.missions['m-015']).toBeUndefined()
    for (const m of [s.missionAgents, s.tasks, s.messages, s.results, s.memberships])
      expect(Object.values(m).some((e) => e.missionId === 'm-015')).toBe(false)
    expect(s.missions['m-014']).toBeDefined()
  })

  it('only the owner may archive or delete', async () => {
    const c = new MockClient({ seed: { ...(seed as SeedFile), me: 'p-lin' }, latency: 0 })
    expect((await archiveMission(c, 'm-014'))?.error).toMatch(/only the owner/)
    expect((await deleteMission(c, 'm-014'))?.error).toMatch(/only the owner/)
    // Messages still work: sending isn't blocked by a failed archive.
    expect(await sendMessage(c, 'm-014', null, 'still here')).toEqual({ ok: true, error: null })
  })
})

describe('mission branches', () => {
  it('gives a mission with the same title as another its own branch', async () => {
    const c = client()
    const draft = {
      goal: 'Read the literature on rare variants.',
      mode: 'split' as const,
      repoId: 'r-gateway',
      baseBranch: 'main',
      agents: [{ agentId: 'a-claude-code', role: 'builder' as const, enabled: true }],
    }
    const first = await createMission(c, draft)
    const second = await createMission(c, draft)
    const third = await createMission(c, draft)
    const s = c.getState()
    expect(s.missions[first]?.branch).toBe('astra/read-the-literature-on-rare-vari')
    expect(s.missions[second]?.branch).toBe('astra/read-the-literature-on-rare-vari-2')
    expect(s.missions[third]?.branch).toBe('astra/read-the-literature-on-rare-vari-3')
    // A branch named in the draft is kept as it is.
    const named = await createMission(c, { ...draft, branch: 'astra/read-the-literature-on-rare-vari' })
    expect(c.getState().missions[named]?.branch).toBe('astra/read-the-literature-on-rare-vari')
  })
})
