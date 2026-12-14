// The built-in Astra agent in the UI: whether it can run here, and the shortest way from nothing to a first
// mission (a folder, the agent connected by itself, Home).

import {
  type AgentConnection,
  addRepository,
  BUILTIN_AGENT_ID,
  type CommandOutcome,
  connectAgent,
  connectBuiltinAgent,
  creditSpendable,
  slugify,
} from '@astra/client'
import { useNavigate } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'
import { useAstraState, useClient, useHost, useUi } from './context'
import { useCredit } from './credit'
import { readStored, writeStored } from './preferences'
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

/** The catalog's Astra agent hosted on Viorant: run on Astra credit through the sync server, no run key needed. */
export const HOSTED_AGENT_ID = 'a-astra-viorant'

/** Where the Astra agent runs: Astra Cloud (Claude through the sync server's credit) or hosted on Viorant. */
export type AstraAgentChoice = 'cloud' | 'viorant'

const CHOICE_KEY = 'astra.agentChoice'

/** The choice made on Welcome, kept per device so choosing a repository on another screen still honours it. */
export const storedAgentChoice = (): AstraAgentChoice =>
  readStored(CHOICE_KEY) === 'viorant' ? 'viorant' : 'cloud'

export const storeAgentChoice = (choice: AstraAgentChoice): void => writeStored(CHOICE_KEY, choice)

export interface HostedAgent {
  agent: AgentConnection | undefined
  connected: boolean
  /** The sync server hosts it on Astra credit (its offer says `viorant`). */
  offered: boolean
  /** It would run on Astra credit right now: offered here, signed in, with credit left. */
  canRun: boolean
  connect: () => Promise<CommandOutcome | null>
}

/** The Astra agent hosted on Viorant, as this app can use it now. */
export function useHostedAgent(): HostedAgent {
  const state = useAstraState()
  const client = useClient()
  const { hosted, balance } = useCredit()
  const agent = useMemo(
    () => agentCatalog(state.agents).find((a) => a.id === HOSTED_AGENT_ID),
    [state.agents],
  )
  const offered = hosted.includes('viorant')
  const here = !!client.nodeId && !!state.nodes[client.nodeId]
  const connect = useCallback(
    async () => (agent ? connectAgent(client, agent.id, {}, agent) : null),
    [client, agent],
  )
  return {
    agent,
    connected: agent?.status === 'connected',
    offered,
    canRun: !!agent && here && offered && balance !== null && creditSpendable(balance),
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
   * Goes on from a chosen repository. With no agent connected yet, the Astra agent connects itself when it can
   * run (on Astra Cloud, or hosted on Viorant with `choice`), and Home opens on the goal box; when it cannot,
   * Connect opens so you can pick an agent.
   */
  begin: (choice?: AstraAgentChoice) => void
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
  const hosted = useHostedAgent()
  const hasAgent =
    connectedAgents(state).length > 0 ||
    builtin.agent?.status === 'settingUp' ||
    hosted.agent?.status === 'settingUp'
  const next = hasAgent || builtin.canRun || hosted.canRun ? 'home' : 'agents'
  const { pickFolder } = host
  const { setRepoId } = ui
  const { canRun, connect } = builtin
  const { canRun: hostedCanRun, connect: connectHosted } = hosted

  const begin = useCallback(
    (choice: AstraAgentChoice = storedAgentChoice()) => {
      // Not awaited: Home shows the agent setting up, and says why if the runner refuses it.
      const viorant = choice === 'viorant' && hostedCanRun
      if (!hasAgent && viorant) void connectHosted()
      else if (!hasAgent && canRun) void connect()
      const ready = hasAgent || viorant || canRun
      void navigate({ to: ready ? '/' : '/setup/agents' })
    },
    [hasAgent, canRun, connect, hostedCanRun, connectHosted, navigate],
  )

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
