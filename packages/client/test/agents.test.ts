import { describe, expect, it } from 'vitest'
import seed from '../../../fixtures/seed.json'
import starter from '../../../fixtures/starter.json'
import {
  addAgent,
  connectAgent,
  disconnectAgent,
  missionsUsingAgent,
  removeAgent,
  sendMessage,
  setWorkMode,
  switchAgent,
} from '../src/actions'
import { MockClient } from '../src/mock'
import type { SeedFile } from '../src/store'
import { missionWorkMode, workModeOf } from '../src/workMode'

const client = () => new MockClient({ seed: seed as SeedFile, latency: 0 })

describe("changing a mission's agents", () => {
  it('switches a working builder to another harness, which takes over', async () => {
    const c = client()
    expect(await switchAgent(c, 'ma-014-builder', 'a-claude-code')).toEqual({ ok: true, error: null })
    const s = c.getState()
    expect(s.missionAgents['ma-014-builder']?.agentId).toBe('a-claude-code')
    expect(s.missionAgents['ma-014-builder']?.statusDetail).toBe('switched from Codex')
    expect(Object.values(s.messages).some((m) => m.body.startsWith('Taking over from Codex'))).toBe(true)
  })

  it('refuses agents that are not connected, and agents waiting on an approval', async () => {
    const c = client()
    expect(await switchAgent(c, 'ma-014-builder', 'a-cursor-cli')).toEqual({
      ok: false,
      error: 'Cursor CLI is not connected',
    })
    expect((await switchAgent(c, 'ma-014-tester', 'a-codex'))?.error).toBe(
      'decide its pending approval first',
    )
    expect(c.getState().missionAgents['ma-014-builder']?.agentId).toBe('a-codex')
  })

  it('keeps agents to planning or chat and back, for people who steer', async () => {
    const c = client()
    expect(missionWorkMode(c.getState(), 'm-014')).toBe('build')
    const all = Object.values(c.getState().missionAgents)
      .filter((ma) => ma.missionId === 'm-014' && ma.enabled)
      .map((ma) => ma.id)
    expect(await setWorkMode(c, all, 'plan')).toEqual({ ok: true, error: null })
    expect(missionWorkMode(c.getState(), 'm-014')).toBe('plan')
    // A newcomer works the way the others do.
    const { missionAgentId } = await addAgent(c, 'm-014', 'writer', 'a-claude-code')
    expect(workModeOf(c.getState().missionAgents[missionAgentId])).toBe('plan')
    // Already in that mode: nothing is sent.
    expect(await setWorkMode(c, ['ma-014-builder'], 'plan')).toBeNull()
    expect(await setWorkMode(c, ['ma-014-builder'], 'build')).toEqual({ ok: true, error: null })
    expect(missionWorkMode(c.getState(), 'm-014')).toBeNull()

    const watcher = new MockClient({ seed: { ...(seed as SeedFile), me: 'p-jo' }, latency: 0 })
    expect((await setWorkMode(watcher, ['ma-014-builder'], 'chat'))?.error).toBe(
      'p-jo may not steer mission m-014',
    )
    expect(workModeOf(watcher.getState().missionAgents['ma-014-builder'])).toBe('build')
  })

  it('adds a second builder to a mission under way and starts it', async () => {
    const c = client()
    const { missionAgentId, outcome } = await addAgent(c, 'm-014', 'builder', 'a-gemini-cli')
    expect(outcome).toEqual({ ok: true, error: null })
    const ma = c.getState().missionAgents[missionAgentId]
    expect(ma).toMatchObject({ role: 'builder', agentId: 'a-gemini-cli', enabled: true })
  })

  it('removes an agent but keeps it for the history, and never the last one', async () => {
    const c = client()
    expect(await removeAgent(c, 'ma-014-reviewer')).toEqual({ ok: true, error: null })
    expect(c.getState().missionAgents['ma-014-reviewer']).toMatchObject({
      enabled: false,
      status: 'done',
      statusDetail: 'removed',
    })
    expect((await removeAgent(c, 'ma-013-writer'))?.error).toBe('a mission needs at least one agent')
  })
})

describe('disconnecting an agent from Astra', () => {
  it('stops what it was doing, says why in the thread, and keeps its setup', async () => {
    const c = client()
    expect(missionsUsingAgent(c.getState(), 'a-codex')).toEqual(['m-014'])
    expect(await disconnectAgent(c, 'a-codex')).toEqual({ ok: true, error: null })
    const s = c.getState()
    expect(s.agents['a-codex']).toMatchObject({ status: 'notConnected', nodeId: 'n-mark-desktop' })
    expect(s.agents['a-codex']?.adapter).toEqual({ type: 'acp', command: 'codex-acp', args: [] })
    expect(s.missionAgents['ma-014-builder']).toMatchObject({
      enabled: true,
      status: 'idle',
      statusDetail: 'stopped: agent disconnected',
    })
    expect(s.tasks['t-014-build']).toMatchObject({ column: 'done', note: 'Stopped: Codex was disconnected' })
    const said = Object.values(s.messages).filter((m) => m.body.startsWith('Stopped: Codex was disconnected'))
    expect(said.map((m) => m.author)).toEqual([{ type: 'agent', missionAgentId: 'ma-014-builder' }])
    // A finished mission's agent on it is left alone, and so are the other agents.
    expect(s.missionAgents['ma-015-builder-a']).toMatchObject({ status: 'done', statusDetail: null })
    expect(s.agents['a-claude-code']?.status).toBe('connected')
  })

  it('denies the approvals it was waiting on', async () => {
    const c = client()
    expect(await disconnectAgent(c, 'a-langgraph')).toEqual({ ok: true, error: null })
    const s = c.getState()
    expect(s.approvals['ap-0042']).toMatchObject({ state: 'denied', decidedBy: 'p-mark' })
    expect(s.missionAgents['ma-014-tester']?.status).toBe('idle')
    expect(s.tasks['t-014-migrate']?.column).toBe('done')
    // A task it had not started stays queued for whoever takes the role over.
    expect(s.tasks['t-014-integration']?.column).toBe('queued')
  })

  it('cannot be switched to or messaged until it is connected again', async () => {
    const c = client()
    // Its role in m-014 has not started: nothing to stop, but nothing may start it either.
    expect(await disconnectAgent(c, 'a-gemini-cli')).toEqual({ ok: true, error: null })
    expect(c.getState().missionAgents['ma-014-reviewer']?.status).toBe('queued')
    expect((await switchAgent(c, 'ma-014-builder', 'a-gemini-cli'))?.error).toBe(
      'Gemini CLI is not connected',
    )
    expect(await sendMessage(c, 'm-014', 'ma-014-reviewer', 'carry on')).toEqual({
      ok: false,
      error: 'Gemini CLI is not connected. Connect it again, or switch this role to another agent',
    })
    // Disconnecting twice changes nothing more.
    const before = Object.keys(c.getState().messages).length
    expect(await disconnectAgent(c, 'a-gemini-cli')).toEqual({ ok: true, error: null })
    expect(Object.keys(c.getState().messages).length).toBe(before)

    expect(await connectAgent(c, 'a-gemini-cli')).toEqual({ ok: true, error: null })
    expect(c.getState().agents['a-gemini-cli']?.status).toBe('connected')
    expect(await sendMessage(c, 'm-014', 'ma-014-reviewer', 'carry on')).toEqual({ ok: true, error: null })
  })

  it('answers null for an agent nobody connected', async () => {
    expect(await disconnectAgent(client(), 'a-nobody')).toBeNull()
  })
})

describe('the catalogs', () => {
  it('no longer hold Astra Code, and the local agent keeps its own name', () => {
    for (const file of [starter, seed] as SeedFile[]) {
      const agents = file.entities.filter((e) => e.kind === 'agent')
      expect(agents.find((a) => a.id === 'a-astra-code')).toBeUndefined()
      expect(JSON.stringify(file)).not.toContain('Astra Code')
      expect(agents.find((a) => a.id === 'a-astra')).toMatchObject({
        name: 'Astra local',
        adapter: { type: 'builtin', provider: 'auto', model: null },
      })
    }
  })
})
