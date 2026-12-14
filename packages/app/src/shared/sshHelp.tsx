import { type GpuProvider, gpuProviderInfo, sshKeyCopyCommand } from '@astra/client'
import { Button, Spec, Status } from '@astra/ui'
import { useState } from 'react'
import { useHost, usePlatform } from '../context'
import { useGpu } from './gpu'

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

/** A command in a code well, with COPY when the host can. `what` names it for the button's label. */
export function CommandWell({ command, what }: { command: string; what: string }) {
  const host = useHost()
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex items-center gap-3 border border-line bg-surface-sunken py-1 pr-3 pl-3">
      <code className="min-w-0 grow overflow-x-auto py-1 font-mono text-code whitespace-nowrap">
        {command}
      </code>
      {host.copy ? (
        <Button
          variant="text"
          size="sm"
          aria-label={`Copy ${what}`}
          onClick={() =>
            void host.copy?.(command).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      ) : null}
    </div>
  )
}

/**
 * CREATE SSH KEY, for a computer that has none: Astra signs in to a machine with your key, never a password.
 * Renders nothing when there is a key already, or when this host cannot tell (the web app).
 */
export function CreateSshKey({ children }: { children?: string }) {
  const gpu = useGpu()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (gpu?.sshKey.kind !== 'ready' || gpu.sshKey.value !== null) return null
  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      await gpu.createSshKey()
    } catch (e) {
      setError(errorText(e, 'The SSH key could not be created.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="m-0">
        {children ??
          'This computer has no SSH key. Astra signs in to a machine with your key, never a password, so it needs one.'}
      </p>
      <div className="flex flex-wrap items-center gap-4">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void create()}>
          {busy ? 'Creating' : 'Create SSH key'}
        </Button>
        <Spec>~/.ssh/id_ed25519 · NO PASSPHRASE · STAYS ON THIS COMPUTER</Spec>
      </div>
      <div role="status" className="text-[13px]">
        {error ? <Status tone="danger">{error}</Status> : null}
      </div>
    </div>
  )
}

/**
 * What to do when a host refused the SSH sign-in (`sshDenied`): create a key if this computer has none, then
 * put it on the host once with the host's password. `provider`: the machine was rented there, so its page on
 * where the password is shown is linked.
 */
export function SshDeniedHelp({ destination, provider }: { destination: string; provider?: GpuProvider }) {
  const host = useHost()
  const { platform } = usePlatform()
  const command = sshKeyCopyCommand(destination, platform === 'windows')
  const info = provider ? gpuProviderInfo[provider] : null
  const docs = info?.accessDocsUrl ?? null
  return (
    <div className="flex max-w-[720px] flex-col gap-3 border border-line bg-surface-raised p-4">
      <p className="m-0">
        {destination} does not have your SSH key yet, so it refused the sign-in. Astra never types a password:
        put your key on it once, then try again.
      </p>
      <CreateSshKey>This computer has no SSH key yet. Create one first.</CreateSshKey>
      {command ? (
        <>
          <p className="m-0 text-ink-muted">
            Run this in a terminal and type the machine's password when it asks. After that, Astra signs in
            with the key.
          </p>
          <CommandWell command={command} what={`the command that puts your SSH key on ${destination}`} />
        </>
      ) : null}
      {info && docs ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-ink-muted">
            {info.name} shows the machine's SSH password under Access on its page.
          </span>
          {host.openUrl ? (
            <Button
              variant="text"
              size="sm"
              aria-label={`Open the ${info.name} guide to reaching a machine`}
              onClick={() => host.openUrl?.(docs)}
            >
              {info.name} docs
            </Button>
          ) : (
            <code className="font-mono text-code text-ink-muted">{docs}</code>
          )}
        </div>
      ) : null}
    </div>
  )
}
