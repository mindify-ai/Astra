// "Run every seat on Claude Code": a per-device preference that puts every role of a new mission on the
// connected Claude Code CLI agent. On by default whenever Claude Code is connected.

import { type AgentConnection, claudeCodeAgent, type State } from '@astra/client'
import { useUi } from '../context'

export interface ClaudeCodeTeam {
  /** The connected Claude Code agent, or null. */
  agent: AgentConnection | null
  /** New missions seat every role on `agent`. */
  on: boolean
  setOn: (on: boolean) => void
}

export function useClaudeCodeTeam(s: Pick<State, 'agents'>): ClaudeCodeTeam {
  const ui = useUi()
  const agent = claudeCodeAgent(s)
  return {
    agent,
    on: !!agent && ui.claudeCodeOnly !== false,
    setOn: ui.setClaudeCodeOnly,
  }
}
