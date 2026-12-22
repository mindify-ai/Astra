import {
  ASTRA_MEMBER,
  billingBeginUrl,
  explainBillingError,
  explainRemoteAccessError,
  type PairingKey,
  pairingKeyMatches,
  parsePairingKey,
  RemoteAccessError,
  type RemoteAccessStatus,
  type RemoteComputer,
  type RemoteHostState,
  serverBaseUrl,
} from '@astra/client'
import {
  Button,
  buttonClass,
  Data,
  Eyebrow,
  Field,
  KVList,
  Spec,
  Status,
  TextInput,
  type Tone,
} from '@astra/ui'
import { Link, Navigate, useNavigate } from '@tanstack/react-router'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { useConnectivity, useHost, usePlatform, useTelemetry } from '../context'
import { AppHeader } from '../shell/AppHeader'
import { useStandAlone } from '../shell/Frame'
import { noServer } from './AccountSignIn'
import { SignIn } from './SignIn'

type Note = { tone: Tone; text: string }

const hostLabel: Record<RemoteHostState['state'], { tone: Tone; label: string }> = {
  off: { tone: 'idle', label: 'Off' },
  stopped: { tone: 'idle', label: 'Off' },
  connecting: { tone: 'working', label: 'Connecting' },
  online: { tone: 'success', label: 'On' },
  offline: { tone: 'needsYou', label: 'Reconnecting' },
  proRequired: { tone: 'needsYou', label: 'Needs Astra Member' },
  unauthorized: { tone: 'danger', label: 'Sign in again' },
}

const connected = (n: number) => (n === 1 ? '1 device connected' : `${n} devices connected`)

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`settings-${id}`} className="flex scroll-mt-6 flex-col gap-4" id={id}>
      <Eyebrow as="h2" id={`settings-${id}`}>
        {title}
      </Eyebrow>
      {children}
    </section>
  )
}

/** Remote access's status, kept current from the shell. */
function useRemoteStatus(): [RemoteAccessStatus | null, (s: RemoteAccessStatus) => void] {
  const ra = useHost().remoteAccess
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null)
  useEffect(() => {
    if (!ra) return
    let live = true
    ra.status().then(
      (s) => live && setStatus(s),
      () => {},
    )
    const stop = ra.subscribe((host) => setStatus((s) => (s ? { ...s, host } : s)))
    return () => {
      live = false
      stop()
    }
  }, [ra])
  return [status, setStatus]
}

/**
 * BECOME A MEMBER, where remote access needs it. With the app's own billing it goes straight to Stripe's payment
 * page (the default browser on the desktop and phones) and says so, or says why it could not. An app signed in
 * for remote access only opens the web app through the sync server instead, which continues to Stripe.
 */
function UpgradeButton({ server, size }: { server: string | null; size: 'sm' | 'touch' }) {
  const host = useHost()
  const telemetry = useTelemetry()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<Note | null>(null)
  const billing = host.billing
  const viaWeb = !billing && server && host.openUrl ? billingBeginUrl(server, 'upgrade') : null
  if (!billing && !viaWeb) return null
  const open = () => {
    telemetry.capture('billing_opened', { action: 'upgrade', from: 'remoteAccess' })
    if (!billing) {
      if (viaWeb) host.openUrl?.(viaWeb)
      return
    }
    setBusy(true)
    setNote(null)
    billing.upgrade().then(
      () => {
        setBusy(false)
        // The app stays on screen while Stripe's page is open in the browser: say where to look.
        if (billing.elsewhere)
          setNote({ tone: 'idle', text: 'Stripe’s checkout page is open in your browser.' })
      },
      (e: unknown) => {
        setBusy(false)
        setNote({ tone: 'danger', text: explainBillingError(e) })
      },
    )
  }
  return (
    <>
      <Button size={size} disabled={busy} onClick={open}>
        {busy ? 'Opening Stripe…' : `Become a member · ${ASTRA_MEMBER.price} a ${ASTRA_MEMBER.interval}`}
      </Button>
      {note ? (
        <span role="status" className="flex items-center text-[13px]">
          <Status tone={note.tone}>{note.text}</Status>
        </span>
      ) : null}
    </>
  )
}

/**
 * Settings on a computer: offer this computer's workspace to your phone, or to a browser on another computer.
 * Pairing keys and paired devices live here; the relay only passes encrypted traffic between them.
 */
export function RemoteAccessSection() {
  const host = useHost()
  const ra = host.remoteAccess
  const telemetry = useTelemetry()
  const [status, setStatus] = useRemoteStatus()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<Note | null>(null)
  const [key, setKey] = useState<(PairingKey & { until: number }) | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [name, setName] = useState<string | null>(null)

  useEffect(() => {
    if (!key) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [key])

  if (!ra) return null
  if (ra.viewing) {
    return (
      <Section id="remote" title="Remote access">
        <p className="m-0 text-ink-muted">
          This app is showing <b className="font-semibold text-ink">{ra.viewing.name}</b>. Go back to its own
          workspace to offer it to your other devices.
        </p>
        <div>
          <Button variant="outline" size="sm" onClick={() => void ra.disconnect()}>
            Back to this computer
          </Button>
        </div>
      </Section>
    )
  }

  const run = (what: string, f: () => Promise<RemoteAccessStatus | undefined>) => {
    setBusy(true)
    setNote(null)
    telemetry.capture('setting_changed', { setting: 'remote_access', value: what })
    f().then(
      (s) => {
        if (s) setStatus(s)
        setBusy(false)
      },
      (e: unknown) => {
        setBusy(false)
        setNote({ tone: 'danger', text: explainRemoteAccessError(e) })
      },
    )
  }

  const state = status?.host ?? { state: 'off' as const }
  const label = hostLabel[state.state]
  const on = state.state !== 'off' && state.state !== 'stopped'
  const left = key ? Math.max(0, Math.round((key.until - now) / 1000)) : 0
  const listedAs = name ?? status?.name ?? ''

  return (
    <Section id="remote" title="Remote access">
      <p className="m-0 max-w-[640px] text-ink-muted">
        Open this computer's workspace from your phone, or from a browser on another computer, anywhere:
        missions, threads, approvals and steering. The sync server only passes encrypted traffic between them
        and never sees your work. Part of {ASTRA_MEMBER.name}. Astra must be running here.
      </p>
      <KVList
        dense
        items={[
          {
            k: 'Status',
            v: (
              <Status tone={label.tone}>
                {state.state === 'online' ? `${label.label} · ${connected(state.devices)}` : label.label}
              </Status>
            ),
          },
          ...(state.state === 'offline' ? [{ k: 'Why', v: state.reason }] : []),
          {
            k: 'Account',
            v: status?.signedIn ? (
              <Data className="break-all">{status.person?.name ?? status.server}</Data>
            ) : (
              'Not signed in'
            ),
          },
          ...(on ? [{ k: 'Listed on your devices as', v: status?.name ?? '—' }] : []),
        ]}
      />
      {!on && status?.signedIn ? (
        <Field label="Name on your devices" className="max-w-[360px]">
          {(id) => (
            <TextInput
              id={id}
              size="sm"
              value={listedAs}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
      ) : null}
      <div className="flex flex-wrap gap-3">
        {status && !status.signedIn ? (
          <Link to="/remote/signin" className={buttonClass('primary', 'sm')}>
            Sign in to turn on
          </Link>
        ) : null}
        {status?.signedIn && !on ? (
          <Button size="sm" disabled={busy} onClick={() => run('on', () => ra.enable(listedAs))}>
            Turn on remote access
          </Button>
        ) : null}
        {state.state === 'online' ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              run('pair', async () => {
                const k = await ra.pairingKey()
                setKey({ ...k, until: Date.now() + k.expiresInSecs * 1000 })
                setNow(Date.now())
                return undefined
              })
            }
          >
            Pair a device
          </Button>
        ) : null}
        {state.state === 'proRequired' ? <UpgradeButton server={status?.server ?? null} size="sm" /> : null}
        {state.state === 'unauthorized' ? (
          <Link to="/remote/signin" className={buttonClass('primary', 'sm')}>
            Sign in again
          </Link>
        ) : null}
        {on ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setKey(null)
              run('off', () => ra.disable())
            }}
          >
            Turn off
          </Button>
        ) : null}
      </div>
      {key && left > 0 ? (
        <div className="flex max-w-[640px] flex-col gap-2 border border-line bg-surface-raised p-4">
          <Spec>Pairing key</Spec>
          <Data className="select-all text-heading tracking-[0.06em]">{key.key}</Data>
          <p className="m-0 text-[13px] leading-5 text-ink-muted">
            On your phone or in the web app, open Settings, then Your computers, pick{' '}
            {status?.name ?? 'this computer'} and type this key. It works once, for {Math.floor(left / 60)}:
            {String(left % 60).padStart(2, '0')} more.
          </p>
          {host.copy ? (
            <div>
              <Button variant="text" size="sm" onClick={() => void host.copy?.(key.key)}>
                Copy key
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {status && status.devices.length > 0 ? (
        <div className="flex flex-col gap-2">
          <Spec>Paired devices</Spec>
          <KVList
            dense
            items={status.devices.map((d) => ({
              k: (
                <span className="flex flex-col">
                  <Data className="break-all">{d.nodeId}</Data>
                  <span className="text-[13px] text-ink-muted">Paired {day(d.pairedAt)}</span>
                </span>
              ),
              v: (
                <Button
                  variant="text"
                  size="sm"
                  disabled={busy}
                  onClick={() => run('forget', () => ra.forget(d.publicKey))}
                >
                  Forget
                </Button>
              ),
            }))}
          />
        </div>
      ) : null}
      <div role="status" className="min-h-5 text-[13px]">
        {note ? <Status tone={note.tone}>{note.text}</Status> : null}
      </div>
    </Section>
  )
}

/** Settings on a phone, or in the web app: your computers offering remote access, and opening one. */
export function RemoteComputersSection() {
  const host = useHost()
  const ra = host.remoteAccess
  const telemetry = useTelemetry()
  const { layout } = usePlatform()
  const size = layout === 'mobile' ? 'touch' : 'sm'
  const { relay } = useConnectivity()
  // Where "back" goes: this device's own workspace.
  const here = layout === 'mobile' ? 'this phone' : ra?.viewerOnly ? 'this browser' : 'this computer'
  const [status] = useRemoteStatus()
  const [computers, setComputers] = useState<RemoteComputer[] | null>(null)
  const [error, setError] = useState<RemoteAccessError | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<Note | null>(null)
  const signedIn = status?.signedIn ?? false

  const load = () => {
    if (!ra) return
    setError(null)
    ra.computers().then(setComputers, (e: unknown) => {
      setComputers(null)
      setError(e instanceof RemoteAccessError ? e : new RemoteAccessError('server'))
    })
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: load once signed in
  useEffect(() => {
    if (signedIn && !ra?.viewing) load()
  }, [signedIn, ra])

  if (!ra) return null

  if (ra.viewing) {
    return (
      <Section id="computers" title="Your computers">
        <KVList
          dense
          items={[
            { k: 'Showing', v: <Data>{ra.viewing.name}</Data> },
            {
              k: 'Connection',
              v:
                relay === 'disconnected' ? (
                  <Status tone="needsYou">Reconnecting</Status>
                ) : (
                  <Status tone="success">Connected</Status>
                ),
            },
            { k: 'Through', v: 'Remote access, encrypted end to end' },
          ]}
        />
        <p className="m-0 text-ink-muted">
          Missions, threads and approvals here are your computer's. Agents keep running there.
          {relay === 'disconnected'
            ? ' It is not answering right now: what you do here is kept and sent when it is back.'
            : null}
        </p>
        <div>
          <Button variant="outline" size={size} onClick={() => void ra.disconnect()}>
            Back to {here}
          </Button>
        </div>
      </Section>
    )
  }

  const connect = (c: RemoteComputer) => {
    const key = c.paired && !typed.trim() ? null : typed
    if (key !== null) {
      if (!parsePairingKey(key))
        return setNote({ tone: 'danger', text: explainRemoteAccessError(new RemoteAccessError('badKey')) })
      if (!pairingKeyMatches(key, c))
        return setNote({
          tone: 'danger',
          text: explainRemoteAccessError(new RemoteAccessError('keyMismatch')),
        })
    }
    setBusy(true)
    setNote(null)
    telemetry.capture('setting_changed', { setting: 'remote_access', value: 'open' })
    ra.connect(c, key).then(
      () => {
        setBusy(false)
        setNote({ tone: 'working', text: `Opening ${c.name}…` })
      },
      (e: unknown) => {
        setBusy(false)
        setNote({ tone: 'danger', text: explainRemoteAccessError(e) })
        // A computer that went away, or forgot this device, is listed differently now.
        if (e instanceof RemoteAccessError && (e.code === 'offline' || e.code === 'keyRefused')) {
          if (e.code === 'keyRefused' && c.paired) setOpen(c.nodeId)
          ra.computers().then(setComputers, () => {})
        }
      },
    )
  }

  // The web app signs in as a whole: an ended session goes back to its sign-in screen.
  const signInAgain =
    ra.viewerOnly && host.signOut ? (
      <Button size={size} onClick={() => host.signOut?.()}>
        Sign in again
      </Button>
    ) : (
      <Link to="/remote/signin" className={buttonClass('primary', size)}>
        Sign in again
      </Link>
    )

  return (
    <Section id="computers" title="Your computers">
      <p className="m-0 max-w-[640px] text-ink-muted">
        Open and monitor a computer's workspace from here, anywhere: which computers are online, their
        missions, agents and approvals. Turn on remote access in Settings on the computer first. Part of{' '}
        {ASTRA_MEMBER.name}.
        {ra.viewerOnly
          ? ' The connection is encrypted between this browser and the computer; its files, terminal and keys stay there.'
          : null}
      </p>
      {status && !signedIn ? (
        <div>
          <Link to="/remote/signin" className={buttonClass('primary', size)}>
            Sign in to reach your computers
          </Link>
        </div>
      ) : null}
      {error ? (
        <div className="flex flex-col gap-3">
          <Status tone={error.code === 'proRequired' ? 'needsYou' : 'danger'}>
            {explainRemoteAccessError(error)}
          </Status>
          <div className="flex flex-wrap gap-3">
            {error.code === 'proRequired' ? (
              <UpgradeButton server={status?.server ?? null} size={size} />
            ) : null}
            {error.code === 'unauthorized' ? (
              signInAgain
            ) : (
              <Button variant="outline" size={size} onClick={load}>
                Try again
              </Button>
            )}
          </div>
        </div>
      ) : null}
      {computers && computers.length === 0 ? (
        <div className="flex flex-col gap-3">
          <p className="m-0 text-ink-muted">
            None of your computers is offering remote access right now. It must be on, with Astra open and
            remote access turned on.
          </p>
          <div>
            <Button variant="outline" size={size} onClick={load}>
              Refresh
            </Button>
          </div>
        </div>
      ) : null}
      {computers && computers.length > 0 ? (
        <ul className="m-0 flex max-w-[640px] list-none flex-col border-t border-line p-0">
          {computers.map((c) => {
            const expanded = open === c.nodeId
            return (
              <li key={c.nodeId} className="flex flex-col gap-3 border-b border-line py-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-heading">{c.name}</span>
                    <span className="flex flex-wrap gap-x-3">
                      <Status tone="success">Online</Status>
                      <Spec className="self-center">{c.paired ? 'Paired' : 'Not paired'}</Spec>
                    </span>
                  </span>
                  {c.paired && !expanded ? (
                    <Button size={size} disabled={busy} onClick={() => connect(c)}>
                      Open
                    </Button>
                  ) : !expanded ? (
                    <Button
                      variant="outline"
                      size={size}
                      onClick={() => {
                        setOpen(c.nodeId)
                        setTyped('')
                        setNote(null)
                      }}
                    >
                      Pair
                    </Button>
                  ) : null}
                </div>
                {expanded ? (
                  <form
                    className="flex flex-col gap-3"
                    onSubmit={(e) => {
                      e.preventDefault()
                      connect(c)
                    }}
                  >
                    <Field label={`Pairing key from ${c.name} (Settings, Remote access, Pair a device)`}>
                      {(id) => (
                        <TextInput
                          id={id}
                          size={size}
                          mono
                          autoCapitalize="characters"
                          autoCorrect="off"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="K7QM-2XRD · 9F3A 81C2 …"
                          value={typed}
                          onChange={(e) => setTyped(e.target.value)}
                        />
                      )}
                    </Field>
                    <div className="flex gap-3">
                      <Button type="submit" size={size} disabled={busy || !typed.trim()}>
                        Pair and open
                      </Button>
                      <Button variant="text" size={size} type="button" onClick={() => setOpen(null)}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      <div role="status" className="min-h-5 text-[13px]">
        {note ? <Status tone={note.tone}>{note.text}</Status> : null}
      </div>
    </Section>
  )
}

/**
 * Signing remote access in to your Astra account without leaving this workspace: a local-only workspace on a
 * computer keeps its threads where they are, and a phone keeps its own.
 */
export function RemoteSignIn() {
  useStandAlone()
  const { account, remoteAccess, openUrl, copy, focusWindow } = useHost()
  const { layout } = usePlatform()
  const navigate = useNavigate()
  const [server, setServer] = useState(account?.server ?? '')
  const base = serverBaseUrl(server)
  const auth = useMemo(() => (account && base ? account.auth(base) : null), [account, base])
  if (!account || !remoteAccess) return <Navigate to="/settings" />
  return (
    <SignIn
      auth={auth ?? noServer}
      server={{ value: server, onChange: setServer, valid: auth !== null }}
      purpose="see your name, so your phone and this computer find each other"
      openUrl={openUrl}
      copyText={copy}
      onSignedIn={async (session) => {
        focusWindow?.()
        await remoteAccess.signIn(base ?? '', session)
        await navigate({ to: '/settings', hash: layout === 'mobile' ? 'computers' : 'remote' })
      }}
      header={<AppHeader border={false} byline="REMOTE ACCESS" />}
      member={{ kind: 'browser' }}
    />
  )
}
