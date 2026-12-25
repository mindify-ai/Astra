import { demoSeed, type Entity, type Mission, type State, stateFromSeed } from '@astra/client'
import { describe, expect, it } from 'vitest'
import fixture from '../../../fixtures/thread-conformance.json'
import { resultsOf } from '../src/screens/Review'
import { canApprove, canSteer, missionAgents } from '../src/select'
import { messagesOf } from '../src/shared/thread'

// The native apps' rules (crates/astra-client-core, `mission_thread`) run the same cases.
describe('a mission thread (fixtures/thread-conformance.json)', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    const seeded = stateFromSeed(demoSeed)
    const mission = { ...seeded.missions[c.mission], ...c.patch } as Mission
    const s: State = {
      ...seeded,
      me: c.me,
      missions: { ...seeded.missions, [mission.id]: mission },
      messages: { ...seeded.messages },
    }
    for (const e of c.put as Entity[]) if (e.kind === 'message') s.messages[e.id] = e

    expect(missionAgents(s, c.mission).map((a) => a.id)).toEqual(c.agents)
    expect(messagesOf(s, c.mission).map((m) => m.id)).toEqual(c.messages)
    const waiting = Object.values(s.approvals)
      .filter((a) => a.missionId === c.mission && a.state === 'pending')
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((a) => ({
        id: a.id,
        role: s.missionAgents[a.missionAgentId]?.role,
        mayDecide: canApprove(s, c.me, c.mission, a.missionAgentId),
      }))
    expect(waiting).toEqual(c.waiting)
    const open = mission.status !== 'merged' && !mission.archivedAt
    expect(open ? resultsOf(s, c.mission).map((r) => r.id) : []).toEqual(c.results)
    expect(!mission.archivedAt && canSteer(s, c.me, c.mission)).toBe(c.maySend)
    expect(open && canApprove(s, c.me, c.mission)).toBe(c.mayMerge)
  })
})
