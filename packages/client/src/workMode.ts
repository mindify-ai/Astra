import type { Id, MissionAgent, State, WorkMode } from './types'

/** A mission agent's work mode; agents put before work modes existed build. */
export function workModeOf(ma: Pick<MissionAgent, 'workMode'> | undefined): WorkMode {
  return ma?.workMode ?? 'build'
}

/** The work mode every enabled agent of a mission shares; null when they differ or there are none. */
export function missionWorkMode(state: Pick<State, 'missionAgents'>, missionId: Id): WorkMode | null {
  const modes = new Set(
    Object.values(state.missionAgents)
      .filter((ma) => ma.missionId === missionId && ma.enabled)
      .map(workModeOf),
  )
  return modes.size === 1 ? ([...modes][0] ?? null) : null
}

/** What each work mode lets an agent do, for people. */
export const workModeInfo: Record<WorkMode, { label: string; description: string }> = {
  build: { label: 'Build', description: 'Edits files and runs commands on the branch' },
  plan: { label: 'Plan only', description: 'Reads the code and proposes a plan; changes nothing' },
  chat: { label: 'Chat only', description: 'Answers and discusses; changes nothing' },
}

/** The demo node's reply to a message, in the agent's work mode. */
export function replyIn(mode: WorkMode): string {
  switch (mode) {
    case 'plan':
      return 'Planning only. I will read the code and come back with a plan, without changing anything.'
    case 'chat':
      return 'Chat only. Happy to talk it through; I will not touch the branch.'
    default:
      return 'Got it. Adjusting the plan.'
  }
}
