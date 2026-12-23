import { describe, expect, it } from 'vitest'
import seed from '../../../fixtures/seed.json'
import {
  askCommander,
  COMMANDER,
  commanderMessages,
  commanderNode,
  latestCommanderThread,
  MISSION_CONTROL,
  missionsNamed,
} from '../src/missionControl'
import { MockClient } from '../src/mock'
import type { SeedFile } from '../src/store'

const client = (me = 'p-mark') => new MockClient({ seed: { ...(seed as SeedFile), me }, latency: 0 })

describe('mission control', () => {
  it('asks the commander in a new conversation, and carries on in it', async () => {
    const c = client()
    const before = c.getState()
    const first = await askCommander(c, ' What needs me? ')
    expect(first.outcome).toEqual({ ok: true, error: null })
    const messages = commanderMessages(c.getState(), first.thread)
    expect(messages.map((m) => m.author)).toEqual([
      { type: 'person', personId: 'p-mark' },
      { type: 'agent', missionAgentId: COMMANDER },
    ])
    expect(messages[0]).toMatchObject({
      missionId: MISSION_CONTROL,
      body: 'What needs me?',
      side: first.thread,
    })
    expect(missionsNamed(c.getState(), messages[1]?.body ?? '')).toEqual(['m-015', 'm-014'])

    const again = await askCommander(c, 'And this one?', { thread: first.thread, about: 'm-013' })
    expect(again.thread).toBe(first.thread)
    expect(commanderMessages(c.getState(), first.thread)).toHaveLength(4)
    expect(commanderMessages(c.getState(), first.thread)[3]?.body).toContain('#013')
    expect(latestCommanderThread(c.getState(), 'p-mark')).toBe(first.thread)
    expect(latestCommanderThread(c.getState(), 'p-lin')).toBeNull()

    // It only reads: every mission, agent, ticket and approval is as it was.
    const { messages: _, ...rest } = c.getState()
    const { messages: __, ...was } = before
    expect(rest).toEqual(was)
  })

  it('an empty question is not sent', async () => {
    const c = client()
    expect(await askCommander(c, '  ')).toEqual({ thread: null, outcome: null })
    expect(latestCommanderThread(c.getState(), 'p-mark')).toBeNull()
  })

  it("asks a computer of the person's own, never a teammate's", async () => {
    const s = client().getState()
    expect(commanderNode(s, 'n-build-01')).toBe('n-build-01')
    expect(commanderNode(s, 'n-browser')).toBe('n-mark-desktop')
    expect(commanderNode({ ...s, nodes: {} }, 'n-browser')).toBe('n-local')
    // Lin has no computer in this workspace.
    const lin = client('p-lin')
    expect(commanderNode(lin.getState(), 'n-browser')).toBeNull()
    const res = await askCommander(lin, 'Status?')
    expect(res.outcome?.ok).toBe(false)
    expect(res.outcome?.error).toMatch(/your own computer/)
    expect(latestCommanderThread(lin.getState(), 'p-lin')).toBeNull()
  })

  it('says to update a computer that is older than Mission Control', async () => {
    const c = client()
    c.commandResult = async () => ({ ok: false, error: `unknown or archived mission ${MISSION_CONTROL}` })
    const res = await askCommander(c, 'Status?')
    expect(res.outcome?.error).toBe("Update Astra on Mark's MacBook Pro to use Mission Control.")
  })
})
