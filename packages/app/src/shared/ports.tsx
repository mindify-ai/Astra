import { type ForwardedPort, type ListeningPort, parsePort, type SshPorts } from '@astra/client'
import { Button, Eyebrow, Spec, Status, TextInput } from '@astra/ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useHost } from '../context'
import { hostLabel } from './ssh'

/** How often the host is asked what listens there while its ports are on screen. */
export const PORTS_POLL_MS = 5000

const message = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

type Listening =
  | { kind: 'loading' }
  | { kind: 'ready'; list: ListeningPort[] }
  | { kind: 'error'; message: string }

interface Row {
  port: number
  process: string | null
  listening: boolean
  forward: ForwardedPort | null
}

/** One row per port: what listens on the host, and what is forwarded from it even if nothing listens yet. */
function rowsOf(listening: readonly ListeningPort[], forwards: readonly ForwardedPort[]): Row[] {
  const rows = new Map<number, Row>()
  for (const l of listening)
    rows.set(l.port, { port: l.port, process: l.process, listening: true, forward: null })
  for (const f of forwards) {
    const row = rows.get(f.remotePort)
    if (row) row.forward = f
    else rows.set(f.remotePort, { port: f.remotePort, process: null, listening: false, forward: f })
  }
  return [...rows.values()].sort((a, b) => a.port - b.port)
}

/**
 * A connected host's ports: what listens on its `localhost`, forwarded to this machine with one click and opened
 * in the browser, like an editor's remote mode. A port that isn't listed (a server still starting, a host Astra
 * can't read) is forwarded by number.
 */
export function HostPorts({ alias, ports }: { alias: string; ports: SshPorts }) {
  const host = useHost()
  const name = hostLabel(alias)
  const [listening, setListening] = useState<Listening>({ kind: 'loading' })
  const [forwards, setForwards] = useState<ForwardedPort[]>([])
  const [busy, setBusy] = useState<Readonly<Record<number, true>>>({})
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const live = useRef(true)

  const reload = useCallback(async () => {
    const [l, f] = await Promise.allSettled([ports.listening(alias), ports.forwarded()])
    if (!live.current) return
    if (l.status === 'fulfilled') setListening({ kind: 'ready', list: l.value })
    else
      setListening((prev) =>
        // A poll that fails after a good one keeps the list; the first failure says why.
        prev.kind === 'ready'
          ? prev
          : { kind: 'error', message: message(l.reason, `Astra could not read the ports on ${name}.`) },
      )
    if (f.status === 'fulfilled') setForwards(f.value.filter((x) => x.alias === alias))
  }, [alias, ports, name])

  useEffect(() => {
    live.current = true
    void reload()
    const timer = setInterval(() => void reload(), PORTS_POLL_MS)
    return () => {
      live.current = false
      clearInterval(timer)
    }
  }, [reload])

  const act = async (port: number, call: () => Promise<unknown>, fallback: string) => {
    setBusy((b) => ({ ...b, [port]: true }))
    setError(null)
    try {
      await call()
    } catch (e) {
      if (live.current) setError(message(e, fallback))
    } finally {
      if (live.current) {
        setBusy(({ [port]: _, ...rest }) => rest)
        await reload()
      }
    }
  }

  const forward = (port: number, open = false) =>
    act(
      port,
      async () => {
        await ports.forward(alias, port)
        if (open) await ports.open(alias, port)
      },
      `Astra could not forward port ${port} from ${name}.`,
    )

  const submit = () => {
    const port = parsePort(draft)
    if (port === null) {
      setError('Enter a port from 1 to 65535, like 3000.')
      return
    }
    setDraft('')
    void forward(port, true)
  }

  const rows = rowsOf(listening.kind === 'ready' ? listening.list : [], forwards)
  return (
    <section aria-label={`Ports on ${name}`} className="flex flex-col gap-2 border-l border-line pl-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <Eyebrow as="h3">Ports</Eyebrow>
        <Spec>Forwarded to this machine only</Spec>
      </div>
      {listening.kind === 'loading' && forwards.length === 0 ? (
        <Status tone="working">Reading the ports on {name}</Status>
      ) : null}
      {listening.kind === 'error' ? <p className="m-0 text-danger">{listening.message}</p> : null}
      {rows.length > 0 ? (
        <ul aria-label={`Ports on ${name}`} className="m-0 list-none border-t border-line-subtle p-0">
          {rows.map((row) => {
            const f = row.forward
            const rowBusy = !!busy[row.port]
            return (
              <li
                key={row.port}
                className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle py-1"
              >
                <span className="flex-[0_0_72px] font-mono text-data">:{row.port}</span>
                <Spec className="flex-[1_1_96px] truncate">{row.process ?? ''}</Spec>
                <span className="flex-[1_1_200px]">
                  {f ? (
                    <Status tone={row.listening ? 'success' : 'idle'}>
                      {row.listening ? 'Forwarded' : 'Forwarded · nothing listening'}
                    </Status>
                  ) : (
                    <Status tone="idle">Listening</Status>
                  )}
                </span>
                <span className="flex-[0_0_140px] font-mono text-data">
                  {f ? `localhost:${f.localPort}` : ''}
                </span>
                <span className="flex flex-[0_0_auto] items-center justify-end gap-4">
                  {f ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={rowBusy}
                        aria-label={`Open port ${row.port} in the browser`}
                        onClick={() =>
                          void act(
                            row.port,
                            () => ports.open(alias, row.port),
                            `Astra could not open ${f.url} in the browser.`,
                          )
                        }
                      >
                        Open in browser
                      </Button>
                      {host.copy ? (
                        <Button
                          variant="text"
                          size="sm"
                          aria-label={`Copy the address of port ${row.port}`}
                          onClick={() => void host.copy?.(f.url)}
                        >
                          Copy address
                        </Button>
                      ) : null}
                      <Button
                        variant="text"
                        size="sm"
                        disabled={rowBusy}
                        aria-label={`Stop forwarding port ${row.port}`}
                        onClick={() =>
                          void act(
                            row.port,
                            () => ports.close(alias, row.port),
                            `Astra could not stop forwarding port ${row.port}.`,
                          )
                        }
                      >
                        Stop
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={rowBusy}
                      aria-label={`Forward port ${row.port}`}
                      onClick={() => void forward(row.port)}
                    >
                      Forward
                    </Button>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
      ) : listening.kind === 'ready' ? (
        <p className="m-0 text-ink-muted">
          Nothing listens on {name}’s localhost yet. Start a dev server there, or forward a port by number.
        </p>
      ) : null}
      <form
        className="flex flex-wrap items-center gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <TextInput
          aria-label={`Port to forward from ${name}`}
          mono
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          placeholder="3000"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value)
            setError(null)
          }}
          className="w-[120px]"
        />
        <Button type="submit" variant="outline" size="sm" disabled={!draft.trim()}>
          Forward and open
        </Button>
      </form>
      <div role="status" className="min-h-5 text-[13px]">
        {error ? <Status tone="danger">{error}</Status> : null}
      </div>
    </section>
  )
}
