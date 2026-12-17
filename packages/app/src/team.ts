import {
  type AgentConnection,
  type MissionMode,
  preferredRole,
  type Role,
  type Seat,
  type State,
} from '@astra/client'
import { connectedAgents } from './select'

const fallback: Role[] = ['planner', 'builder', 'tester', 'reviewer']

/**
 * Connected agents with a sensible default role each. In a race every agent builds, except a reviewer when there
 * are three or more. An agent on its own builds: a planner alone would write a plan and change nothing.
 */
export function defaultTeam(state: State, mode: MissionMode): { agent: AgentConnection; role: Role }[] {
  const connected = connectedAgents(state)
  if (connected.length === 1) return [{ agent: connected[0]!, role: 'builder' }]
  if (mode === 'race') {
    const reviewer =
      connected.length >= 3 ? connected.find((a) => preferredRole(a.name) === 'reviewer') : undefined
    return connected.map((agent) => ({ agent, role: agent === reviewer ? 'reviewer' : 'builder' }))
  }
  const used = new Set<Role>()
  return connected.map((agent, i) => {
    let role = preferredRole(agent.name) ?? fallback[i % fallback.length]!
    if (used.has(role)) role = fallback.find((r) => !used.has(r)) ?? 'builder'
    used.add(role)
    return { agent, role }
  })
}

/** The seats a runner node would give a topology, with each seat's agent looked up. */
export function seatedTeam(state: State, seats: Seat[]): { agent: AgentConnection; role: Role }[] {
  return seats.flatMap((seat) => {
    const agent = state.agents[seat.agentId]
    return agent ? [{ agent, role: seat.role }] : []
  })
}
