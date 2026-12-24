import type { FoldersHost, OpenFolder } from '@astra/client'
import { buttonClass, Spec, SpecStatus } from '@astra/ui'
import { useCallback, useEffect, useRef, useState } from 'react'

/** The folder on this computer the editor works in, in a browser (`FoldersHost`). */
export type LocalFolder =
  /** Finding out which folder was open here before. */
  | { status: 'loading' }
  | { status: 'none' }
  /** Remembered from an earlier visit; the browser wants a click before this page may read it again. */
  | { status: 'locked'; name: string }
  /** `serial` changes with every folder opened, so the editor starts afresh. */
  | { status: 'open'; folder: OpenFolder; serial: number }

export interface LocalFolderApi {
  state: LocalFolder
  error: string | null
  pick: () => void
  unlock: () => void
  close: () => void
}

/** The folder opened for the repository `key`. Null where the app reads files itself (the desktop app). */
export function useLocalFolder(host: FoldersHost | undefined, key: string): LocalFolderApi | null {
  const [state, setState] = useState<LocalFolder>({ status: 'loading' })
  const [error, setError] = useState<string | null>(null)
  const serial = useRef(0)
  /** Moves with the repository, so an answer about the one before is dropped. */
  const turn = useRef(0)

  const opened = useCallback((folder: OpenFolder) => {
    serial.current += 1
    setState({ status: 'open', folder, serial: serial.current })
  }, [])

  useEffect(() => {
    turn.current += 1
    const mine = turn.current
    setState({ status: 'loading' })
    setError(null)
    if (!host) return
    host.remembered(key).then(
      (r) => {
        if (turn.current !== mine) return
        if (r?.status === 'open') opened(r.folder)
        else setState(r ?? { status: 'none' })
      },
      () => turn.current === mine && setState({ status: 'none' }),
    )
    return () => {
      turn.current += 1
    }
  }, [host, key, opened])

  if (!host) return null
  const open = (asked: Promise<OpenFolder | null>) => {
    const mine = turn.current
    setError(null)
    asked.then(
      (folder) => folder && turn.current === mine && opened(folder),
      (e: unknown) => turn.current === mine && setError(e instanceof Error ? e.message : String(e)),
    )
  }
  return {
    state,
    error,
    pick: () => open(host.pick(key)),
    unlock: () => open(host.unlock(key)),
    close: () => {
      setError(null)
      setState({ status: 'none' })
      void host.close(key)
    },
  }
}

/** Says which folder on this computer is open, and changes or closes it. */
export function FolderBar({
  folder,
  api,
  dirty,
}: {
  folder: OpenFolder
  api: LocalFolderApi
  /** Whether a tab has unsaved edits, which leaving the folder would lose: ask first. */
  dirty: boolean
}) {
  const [armed, setArmed] = useState<'pick' | 'close' | null>(null)
  const act = (what: 'pick' | 'close') => {
    if (dirty && armed !== what) return setArmed(what)
    setArmed(null)
    api[what]()
  }
  const action = (what: 'pick' | 'close', label: string) => (
    <button
      type="button"
      className={buttonClass('text', 'sm', armed === what ? 'text-danger' : undefined)}
      onClick={() => act(what)}
      onBlur={() => setArmed(null)}
    >
      {armed === what ? 'DISCARD UNSAVED EDITS' : label}
    </button>
  )
  return (
    <section
      aria-label="Where the editor works"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-surface-alt px-4 py-1.5"
    >
      <Spec>WORKING ON</Spec>
      <span className="min-w-0 truncate font-mono text-data">{folder.name}</span>
      {folder.saves === 'disk' ? (
        <SpecStatus tone="success">FOLDER ON THIS COMPUTER</SpecStatus>
      ) : (
        <>
          <SpecStatus tone="needsYou">COPY · SAVING DOWNLOADS THE FILE</SpecStatus>
          <span className="text-body-sm text-ink-muted">Chrome and Edge save in place.</span>
        </>
      )}
      {action('pick', 'CHANGE FOLDER')}
      {action('close', 'CLOSE FOLDER')}
      {api.error ? (
        <span role="alert" className="text-body-sm text-danger">
          {api.error}
        </span>
      ) : null}
    </section>
  )
}
