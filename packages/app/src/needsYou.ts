// What is waiting on a person, across missions: commands to approve and results to pick from. Home, the sidebar and
// the phone all read it from here, so they always agree on the count.

import type { Approval, Id, State } from '@astra/client'
import { useAstraState } from './context'
import { agentOf, missionNo, roleName } from './select'

export interface NeedsYouItem {
  key: string
  title: string
  /** "014 · TESTER · LANGGRAPH" */
  meta: string
  missionId: Id
  /** Where it is settled: the thread for a command, the review for a choice of results. */
  kind: 'thread' | 'review'
  /** The command waiting for an answer, which can be given right where the item shows. */
  approval?: Approval
}

export function needsYouOf(s: State): NeedsYouItem[] {
  const approvals = Object.values(s.approvals)
    .filter((a) => a.state === 'pending' && !s.missions[a.missionId]?.archivedAt)
    .map((a): NeedsYouItem => {
      const m = s.missions[a.missionId]
      const ma = s.missionAgents[a.missionAgentId]
      const agent = agentOf(s, ma)
      const task = Object.values(s.tasks).find((t) => t.approvalId === a.id)
      return {
        key: a.id,
        title: task?.title ?? a.prompt,
        meta: `${m ? missionNo(m) : ''} · ${ma ? roleName[ma.role].toUpperCase() : ''} · ${agent?.name.toUpperCase() ?? ''}`,
        missionId: a.missionId,
        kind: 'thread',
        approval: a,
      }
    })
  const picks = Object.values(s.missions)
    .filter(
      (m) =>
        !m.archivedAt &&
        m.status === 'needsYou' &&
        Object.values(s.results).some((r) => r.missionId === m.id),
    )
    .map((m): NeedsYouItem => {
      const results = Object.values(s.results).filter((r) => r.missionId === m.id)
      const names = results
        .map((r) => agentOf(s, s.missionAgents[r.missionAgentId])?.name.toUpperCase())
        .filter(Boolean)
      return {
        key: `pick-${m.id}`,
        title: `Pick one of ${results.length === 2 ? 'two' : results.length} results`,
        meta: `${missionNo(m)} · ${names.join(' AND ')} RACED`,
        missionId: m.id,
        kind: 'review',
      }
    })
  return [...approvals, ...picks]
}

export const useNeedsYou = () => needsYouOf(useAstraState())
