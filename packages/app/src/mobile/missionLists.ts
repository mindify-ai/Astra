import type { Id, Mission, State } from '@astra/client'
import { archivedMissions, orderedMissions } from '../select'
import { missionLine } from '../shell/Sidebar'

export type MissionFilter = 'active' | 'done' | 'archived'

const finished = (m: Mission) => m.status === 'merged' || m.status === 'done'

/** One of the Missions screen's lists. The native apps' `mission_lists` (crates/astra-client-core) mirrors it. */
export function missionsIn(s: State, list: MissionFilter, repoId?: Id): Mission[] {
  if (list === 'archived') return archivedMissions(s, repoId)
  const open = orderedMissions(s, repoId)
  if (list === 'done') return open.filter(finished)
  const waiting = (m: Mission) => Number(missionLine(s, m).tone === 'needsYou')
  return open.filter((m) => !finished(m)).sort((a, b) => waiting(b) - waiting(a))
}
