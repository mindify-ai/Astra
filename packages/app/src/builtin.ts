// Astra Code, the built-in coding agent, in the UI: whether it can run here, and the shortest way from nothing to a first
// mission (a folder, the agent connected by itself, Home).

import {
  type AgentConnection,
  addRepository,
  BUILTIN_AGENT_ID,
  type CommandOutcome,
  connectBuiltinAgent,
  creditSpendable,
  slugify,
} from '@astra/client'
import { useNavigate } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'
import { useAstraState, useClient, useHost, useUi } from './context'
import { useCredit } from './credit'
import { agentCatalog, connectedAgents } from './select'

export interface BuiltinAgent {
  /** The workspace's own row once it has one, else the catalog's; undefined in a catalog without it. */
  agent: AgentConnection | undefined
  connected: boolean
  /** This app runs agents itself (the desktop app): the bundled agent is here. */
  here: boolean
  /** It would be paid for right now: by a key saved on this machine, or by Astra credit. */
  paid: boolean
  /** It can be connected and given work now. */
  canRun: boolean
  /** Connects it on this machine; resolves with the runner's answer (its error says what is missing). */
  connect: () => Promise<CommandOutcome | null>
}

export function useBuiltinAgent(): BuiltinAgent {
  const state = useAstraState()
  const client = useClient()
  const { balance, ownKey } = useCredit()
  const agent = useMemo(
    () => agentCatalog(state.agents).find((a) => a.id === BUILTIN_AGENT_ID),
    [state.agents],
  )
  const here = !!client.nodeId && !!state.nodes[client.nodeId]
  const paid = ownKey || (balance !== null && creditSpendable(balance))
  const connect = useCallback(
    async () => (agent ? connectBuiltinAgent(client, agent) : null),
    [client, agent],
  )
  return {
    agent,
    connected: agent?.status === 'connected',
    here,
    paid,
    canRun: !!agent && here && paid,
    connect,
  }
}

/** A folder's path as a repository name: the home directory shortened to `~`. */
const repoName = (path: string) => path.replace(/^\/(Users|home)\/[^/]+/, '~')

export interface GetStarted {
  /**
   * Picks a folder with the system's dialog and adds it as a repository; resolves with its id, or null when the
   * dialog was closed. Null where there is no folder picker (the web app, phones).
   */
  openFolder: (() => Promise<string | null>) | null
  /**
   * Goes on from a chosen repository. With no agent connected yet, the built-in agent connects itself when it
   * can run, and Home opens on the goal box; when it cannot, Connect opens so you can pick an agent.
   */
  begin: () => void
  /** Where `begin` goes: Home, or Connect while nothing can run. */
  next: 'home' | 'agents'
}

export function useGetStarted(): GetStarted {
  const state = useAstraState()
  const client = useClient()
  const host = useHost()
  const ui = useUi()
  const navigate = useNavigate()
  const builtin = useBuiltinAgent()
  const hasAgent = connectedAgents(state).length > 0 || builtin.agent?.status === 'settingUp'
  const next = hasAgent || builtin.canRun ? 'home' : 'agents'
  const { pickFolder } = host
  const { setRepoId } = ui
  const { canRun, connect } = builtin

  const begin = useCallback(() => {
    // Not awaited: Home shows the agent setting up, and says why if the runner refuses it.
    if (!hasAgent && canRun) void connect()
    void navigate({ to: next === 'home' ? '/' : '/setup/agents' })
  }, [hasAgent, canRun, connect, navigate, next])

  const openFolder = useMemo(
    () =>
      pickFolder
        ? async () => {
            const path = await pickFolder()
            if (!path) return null
            const name = repoName(path)
            const id = `r-${slugify(name)}`
            await addRepository(client, {
              kind: 'repository',
              id,
              name,
              source: 'local',
              defaultBranch: 'main',
              path,
              remoteUrl: null,
            })
            setRepoId(id)
            return id
          }
        : null,
    [pickFolder, client, setRepoId],
  )
  return { openFolder, begin, next }
}
