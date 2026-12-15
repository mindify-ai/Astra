import {
  type AstraClient,
  addRepository,
  codespaceName,
  hostRepository,
  type Repository,
  sshNodeId,
} from '@astra/client'
import { Data, Spec, SpecStatus } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useAstraState } from '../context'
import { hostLabel, type RemoteFolder, useRemoteFolder, useSsh } from './ssh'

/**
 * The connected host a new mission runs on: the one the code editor and the terminal work on (WORKING ON), in
 * the folder the editor has open there. Null while they work on this computer.
 */
export interface MissionHost {
  alias: string
  /** The host's runner node, which starts the mission. */
  nodeId: string
  folder: RemoteFolder
}

export function useMissionHost(): MissionHost | null {
  const s = useAstraState()
  const ssh = useSsh()
  const alias = ssh?.target ?? null
  // The same folder the editor opens there, so the mission works on the files you see.
  const { folder } = useRemoteFolder(alias && ssh?.files(alias) ? alias : null)
  if (!ssh || !alias) return null
  const nodeId = ssh.hosts.find((h) => h.alias === alias)?.nodeId ?? sshNodeId(alias, s.workspaceId)
  return { alias, nodeId, folder }
}

/** Where a mission starts: its repository, and the runner node when it isn't the agents' own. */
export interface MissionPlace {
  repoId: string
  nodeId?: string
}

/**
 * Where a mission on `repo` runs. On this computer, that repository. While working on a host, the folder open
 * there instead, added as a repository of its own (its path is on the host), and the host's runner node, so
 * the agents read and change the files there, not this computer's copy. Rejects while the host's folder is
 * unknown.
 */
export async function placeMission(
  client: AstraClient,
  host: MissionHost | null,
  repo: Repository,
): Promise<MissionPlace> {
  if (!host) return { repoId: repo.id }
  if (host.folder.status !== 'ready') {
    throw new Error(
      host.folder.status === 'error'
        ? host.folder.error
        : `Astra is still finding the folder on ${hostLabel(host.alias)}. Try again in a moment.`,
    )
  }
  const there = hostRepository(host.alias, host.folder.path, repo.defaultBranch)
  if (!client.getState().repositories[there.id]) await addRepository(client, there)
  return { repoId: there.id, nodeId: host.nodeId }
}

/** Says where a mission will run while the editor works on a host, so it is never a surprise. */
export function RunsOnHost({ host, error }: { host: MissionHost; error?: string | null }) {
  const where = codespaceName(host.alias) ? `CODESPACE ${hostLabel(host.alias)}` : `SSH ${host.alias}`
  return (
    <div
      role="status"
      aria-label="Where the mission runs"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line bg-surface-alt px-4 py-2"
    >
      <Spec>RUNS ON</Spec>
      <SpecStatus tone="success">{where}</SpecStatus>
      {host.folder.status === 'ready' ? (
        <Data className="min-w-0 break-all text-ink-muted">{host.folder.path}</Data>
      ) : host.folder.status === 'error' ? (
        <SpecStatus tone="danger">{host.folder.error}</SpecStatus>
      ) : (
        <SpecStatus tone="working">Finding the folder</SpecStatus>
      )}
      <div className="grow" />
      <Link to="/code" className="text-[13px] text-ink-muted hover:text-ink">
        Change in the editor
      </Link>
      {error ? (
        <p role="alert" className="m-0 basis-full text-[13px] text-danger">
          {error}
        </p>
      ) : null}
    </div>
  )
}
