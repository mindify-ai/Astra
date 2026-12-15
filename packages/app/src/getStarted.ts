// The shortest way from nothing to a first mission: a folder, then Home if an agent is connected, else Connect.

import { addRepository, slugify } from '@astra/client'
import { useNavigate } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'
import { useAstraState, useClient, useHost, useUi } from './context'
import { connectedAgents } from './select'

/** This app runs agents itself (the desktop app): its own node is in the workspace. */
export function useRunsAgentsHere(): boolean {
  const state = useAstraState()
  const client = useClient()
  return !!client.nodeId && !!state.nodes[client.nodeId]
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
   * Goes on from a chosen repository: Home when an agent is connected, else Connect so you can pick one.
   */
  begin: () => void
  /** Where `begin` goes: Home, or Connect while no agent is connected. */
  next: 'home' | 'agents'
}

export function useGetStarted(): GetStarted {
  const state = useAstraState()
  const client = useClient()
  const host = useHost()
  const ui = useUi()
  const navigate = useNavigate()
  const next = connectedAgents(state).length > 0 ? 'home' : 'agents'
  const { pickFolder } = host
  const { setRepoId } = ui

  const begin = useCallback(() => {
    void navigate({ to: next === 'home' ? '/' : '/setup/agents' })
  }, [navigate, next])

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
