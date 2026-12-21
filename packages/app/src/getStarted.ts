// The shortest way from nothing to a first mission: a project, then the goal box. On the free trial Astra Agent is
// connected for you on the way; without it, Connect is the stop in between, so you can pick an agent.

import { addRepository, connectAgent, type GitHost, isMember, slugify } from '@astra/client'
import { useNavigate } from '@tanstack/react-router'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useAstraState, useClient, useHost, useTelemetry, useUi } from './context'
import { useCredit } from './credit'
import { ASTRA_CLOUD_AGENT_ID, agentCatalog, connectedAgents } from './select'

/** This app runs agents itself (the desktop app): its own node is in the workspace. */
export function useRunsAgentsHere(): boolean {
  const state = useAstraState()
  const client = useClient()
  return !!client.nodeId && !!state.nodes[client.nodeId]
}

/** A folder's path as a repository name: the home directory shortened to `~`. */
export const repoName = (path: string) => path.replace(/^\/(Users|home)\/[^/]+/, '~')

/** What `git2` calls the branch of a repository with no commit yet. */
const UNBORN = 'Unborn branch'

/** Why a folder cannot be worked on as it is. */
export type FolderProblem =
  /** No `.git` here: agents have no branch to start from. */
  | 'notGit'
  /** A repository with nothing committed: there is no branch yet. */
  | 'noCommits'

export type FolderOutcome =
  | { kind: 'added'; id: string; name: string }
  /** The system's dialog was closed. */
  | { kind: 'cancelled' }
  | { kind: FolderProblem; path: string; name: string }

/**
 * The branch missions start from in the repository at `path`: `main` or `master` when it has one, else the branch
 * checked out. Resolves with a `FolderProblem` when agents could not work there.
 */
async function baseBranch(git: GitHost, path: string): Promise<string | FolderProblem> {
  let current: string
  try {
    current = (await git.status(path)).branch
  } catch {
    return 'notGit'
  }
  if (current === UNBORN) return 'noCommits'
  const branches = await git.branches(path).catch(() => [] as string[])
  return branches.includes('main') ? 'main' : branches.includes('master') ? 'master' : current
}

export interface GetStarted {
  /**
   * Picks a folder with the system's dialog and adds it as a repository, on the branch it really has. A folder
   * git does not manage is not added: the outcome says why, and `path` with `anyway` adds it all the same.
   * Null where there is no folder picker (the web app, phones).
   */
  openFolder: ((again?: { path: string; anyway: true }) => Promise<FolderOutcome>) | null
  /**
   * Goes on from a chosen repository to the goal box. With no agent connected, a member (the free trial included)
   * on a machine that runs agents gets Astra Agent connected on the way; anyone else stops at Connect to pick one.
   */
  begin: () => Promise<void>
  /** `begin` is connecting Astra Agent: say so, and wait. */
  preparing: boolean
  /** Where `begin` goes: Home, or Connect while no agent is connected and none can be connected for you. */
  next: 'home' | 'agents'
}

export function useGetStarted(): GetStarted {
  const state = useAstraState()
  const client = useClient()
  const host = useHost()
  const ui = useUi()
  const navigate = useNavigate()
  const { astraAgent: astraAgentOffered, offer: creditOffer } = useCredit()
  const [preparing, setPreparing] = useState(false)
  const { pickFolder, git } = host
  const telemetry = useTelemetry()
  const { setRepoId } = ui

  const connected = connectedAgents(state).length > 0
  // Astra Agent needs no key and nothing installed where the sync server gives Astra credit (every account has
  // some) or runs it on Astra Cloud for a member, so there is nothing to ask before connecting it.
  const builtIn =
    !connected &&
    (creditOffer !== null || (astraAgentOffered && isMember(state))) &&
    !!client.nodeId &&
    !!state.nodes[client.nodeId] &&
    agentCatalog(state.agents).some((a) => a.id === ASTRA_CLOUD_AGENT_ID)
  const next = connected || builtIn ? 'home' : 'agents'
  // `begin` is called after a folder dialog that can stay open for a while: it goes by how things stand then.
  const now = useRef({ connected, builtIn })
  now.current = { connected, builtIn }

  const begin = useCallback(async () => {
    const { connected, builtIn } = now.current
    // The way in is behind you once you are Home: Back does not return to it.
    if (connected) return void navigate({ to: '/', replace: true })
    const agent = builtIn
      ? agentCatalog(client.getState().agents).find((a) => a.id === ASTRA_CLOUD_AGENT_ID)
      : undefined
    if (agent && client.nodeId) {
      setPreparing(true)
      const outcome = await connectAgent(
        client,
        agent.id,
        // The vendor and transport go along, so an earlier Astra Agent row is saved as it is shown.
        { nodeId: client.nodeId, vendor: agent.vendor, transport: agent.transport, adapter: agent.adapter },
        agent,
      ).catch(() => null)
      setPreparing(false)
      telemetry.capture('onboarding_agent_connected', { agent: 'astraAgent', ok: outcome?.ok === true })
      if (outcome?.ok) return void navigate({ to: '/', replace: true })
    }
    // Nothing to connect for you, or it did not connect: Connect says why and offers every agent.
    void navigate({ to: '/setup/agents' })
  }, [navigate, client, telemetry])

  const openFolder = useMemo(
    () =>
      pickFolder
        ? async (again?: { path: string; anyway: true }): Promise<FolderOutcome> => {
            const path = again?.path ?? (await pickFolder())
            if (!path) return { kind: 'cancelled' }
            const name = repoName(path)
            // Without git on this host there is nothing to ask: the folder is taken as it was before.
            const branch = again?.anyway || !git ? 'main' : await baseBranch(git, path)
            if (branch === 'notGit' || branch === 'noCommits') {
              telemetry.capture('project_blocked', { reason: branch })
              return { kind: branch, path, name }
            }
            const first = Object.keys(client.getState().repositories).length === 0
            const id = `r-${slugify(name)}`
            await addRepository(client, {
              kind: 'repository',
              id,
              name,
              source: 'local',
              defaultBranch: branch,
              path,
              remoteUrl: null,
            })
            setRepoId(id)
            telemetry.capture('project_added', { source: 'folder', first, anyway: again?.anyway === true })
            return { kind: 'added', id, name }
          }
        : null,
    [pickFolder, git, client, setRepoId, telemetry],
  )
  return { openFolder, begin, preparing, next }
}
