import type { Mission, MissionAgent, RaceResult, State } from '@astra/client'
import { describe, expect, it } from 'vitest'
import fixture from '../../../fixtures/missions-conformance.json'
import { type MissionFilter, missionsIn } from '../src/mobile/missionLists'
import { missionNo } from '../src/select'
import { missionLine } from '../src/shell/Sidebar'

const byId = <T extends { id: string }>(base: unknown, over: object[]): Record<string, T> =>
  Object.fromEntries(over.map((o) => ({ ...(base as T), ...(o as Partial<T>) })).map((e) => [e.id, e as T]))

// The native apps' rules (crates/astra-client-core) run the same cases.
describe('mission lists (fixtures/missions-conformance.json)', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    const s = {
      missions: byId<Mission>(fixture.base.mission, c.missions),
      missionAgents: byId<MissionAgent>(fixture.base.missionAgent, c.agents),
      results: byId<RaceResult>(fixture.base.result, c.results),
    } as State
    for (const list of ['active', 'done', 'archived'] as MissionFilter[]) {
      const rows = missionsIn(s, list).map((m) => ({ id: m.id, number: missionNo(m), ...missionLine(s, m) }))
      const expected = c[list as 'active'].map(({ id, number, tone, words }) => ({ id, number, tone, words }))
      expect(rows).toEqual(expected)
    }
  })
})
