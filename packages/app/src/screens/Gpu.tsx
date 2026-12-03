import {
  formatUsd,
  GPU_PROVIDERS,
  type GpuInstance,
  type GpuKeyProvider,
  type GpuOffer,
  type GpuProvider,
  type GpuProviderStatus,
  gpuProviderInfo,
  runnerNodes,
  sshNodeId,
  suggestGpuName,
  validGpuName,
} from '@astra/client'
import { Button, cx, Eyebrow, Field, Select, Spec, Status, TextInput } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useState } from 'react'
import { useAstraState, useHost, useUi } from '../context'
import {
  allInstances,
  type GpuApi,
  gpuProviderStateLabel,
  gpuStateLabel,
  instancesOf,
  offersOf,
  useGpu,
} from '../shared/gpu'
import { sshLive, sshStateLabel, sshStatusOf, useSsh } from '../shared/ssh'
import { AppHeader, Page } from '../shell/AppHeader'

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

/** `1× A10 (24 GB PCIe)`: the count first, as on a price list. */
export const gpuLabel = (m: { gpu: string; gpuCount: number }) => `${m.gpuCount}× ${m.gpu}`

/** `$0.75 / HR`, or what to say when the provider's API gives no price. */
export const priceLabel = (cents: number | null) =>
  cents === null ? 'PRICE ON PROVIDER' : `${formatUsd(cents)} / HR`

/** One provider: its state, and the form that saves or forgets its key. */
function ProviderPanel({
  gpu,
  status,
  selected,
  onSelect,
}: {
  gpu: GpuApi
  status: GpuProviderStatus
  selected: boolean
  onSelect: () => void
}) {
  const host = useHost()
  const info = gpuProviderInfo[status.provider]
  const { tone, label } = gpuProviderStateLabel[status.state]
  const [key, setKey] = useState('')
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const keyed = info.keyLabel !== null
  const showForm = keyed && (status.state === 'needsKey' || editing)

  const save = async (value: string) => {
    setBusy(true)
    setError(null)
    try {
      await gpu.setKey(status.provider as GpuKeyProvider, value)
      setKey('')
      setEditing(false)
    } catch (e) {
      setError(errorText(e, 'The key could not be saved.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <li
      aria-current={selected ? 'true' : undefined}
      className={cx(
        'flex flex-col gap-2 border-b border-line-subtle px-3 py-3',
        selected && 'border-l-2 border-l-signal bg-signal-soft',
      )}
    >
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="flex-[1_1_160px] text-heading">{info.name}</span>
        <span className="flex-[1_1_140px]">
          <Status tone={tone}>{label}</Status>
        </span>
        {status.detail && status.state === 'ready' ? (
          <Spec className="flex-[1_1_160px]">{status.detail}</Spec>
        ) : null}
        <span className="flex flex-[0_0_auto] items-center justify-end gap-4">
          {keyed && status.state === 'ready' && !editing ? (
            <>
              <Button
                variant="text"
                size="sm"
                disabled={busy}
                aria-label={`Replace the ${info.name} key`}
                onClick={() => setEditing(true)}
              >
                Replace key
              </Button>
              <Button
                variant="text"
                size="sm"
                disabled={busy}
                aria-label={`Forget the ${info.name} key`}
                onClick={() => void save('')}
              >
                Forget key
              </Button>
            </>
          ) : null}
          {status.state === 'ready' ? (
            <Button
              variant="outline"
              size="sm"
              aria-pressed={selected}
              aria-label={`Show ${info.name} machines`}
              onClick={onSelect}
            >
              {selected ? 'Showing' : 'Show machines'}
            </Button>
          ) : null}
        </span>
      </div>
      {status.state !== 'ready' ? (
        <p className="m-0 max-w-[640px] text-ink-muted">
          {status.state === 'needsCli' && status.detail ? `${status.detail} ` : ''}
          {info.setup}
        </p>
      ) : null}
      {status.state !== 'ready' || editing ? (
        <div className="flex flex-wrap items-center gap-3">
          <code className="font-mono text-code text-ink-muted">{info.keyUrl}</code>
          {host.openUrl ? (
            <Button
              variant="text"
              size="sm"
              aria-label={`Open ${info.name} in the browser`}
              onClick={() => host.openUrl?.(info.keyUrl)}
            >
              Open
            </Button>
          ) : null}
        </div>
      ) : null}
      {showForm ? (
        <form
          className="flex max-w-[640px] flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (key.trim()) void save(key)
          }}
        >
          <Field label={info.keyLabel} className="flex-[1_1_320px]">
            {(id) => (
              <TextInput
                id={id}
                type="password"
                mono
                autoComplete="off"
                spellCheck={false}
                value={key}
                onChange={(e) => {
                  setKey(e.target.value)
                  setError(null)
                }}
              />
            )}
          </Field>
          <Button type="submit" variant="outline" disabled={busy || !key.trim()}>
            Save key
          </Button>
          {editing ? (
            <Button
              type="button"
              variant="text"
              disabled={busy}
              onClick={() => {
                setEditing(false)
                setKey('')
                setError(null)
              }}
            >
              Cancel
            </Button>
          ) : null}
        </form>
      ) : null}
      {keyed && showForm ? (
        <Spec as="p" className="m-0">
          Kept in this machine's keychain. Astra never shows it again or syncs it.
        </Spec>
      ) : null}
      {status.provider === 'gcp' && status.state !== 'ready' ? (
        <div>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void gpu.refresh()}>
            Check again
          </Button>
        </div>
      ) : null}
      <div role="status" className="text-[13px]">
        {error ? <Status tone="danger">{error}</Status> : null}
      </div>
    </li>
  )
}

/** A machine to rent: pick where, then confirm the name and the price before anything is billed. */
function OfferRow({
  gpu,
  offer,
  open,
  onOpen,
  onClose,
}: {
  gpu: GpuApi
  offer: GpuOffer
  open: boolean
  onOpen: () => void
  onClose: () => void
}) {
  const state = useAstraState()
  const ui = useUi()
  const [region, setRegion] = useState(offer.regions[0]?.id ?? '')
  const [name, setName] = useState(() => suggestGpuName(state.repositories[ui.repoId]?.name))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const label = gpuLabel(offer)
  const soldOut = offer.regions.length === 0
  const specs = [
    `${offer.vcpus} VCPU`,
    `${offer.memoryGib} GB RAM`,
    offer.storageGib === null ? null : `${offer.storageGib} GB DISK`,
  ].filter(Boolean)

  const rent = async () => {
    if (!validGpuName(name)) {
      setError('Use 2 to 32 lowercase letters, digits and hyphens, starting with a letter.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await gpu.launch({ provider: offer.provider, offerId: offer.id, region, name })
      onClose()
    } catch (e) {
      setError(errorText(e, 'The machine could not be rented.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="flex flex-col gap-3 border-b border-line-subtle px-3 py-2">
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="flex-[1_1_220px]">{label}</span>
        <Spec className="flex-[1_1_220px]">{specs.join(' · ')}</Spec>
        <span className="flex-[0_0_200px]">
          {soldOut ? (
            <Status tone="idle">No capacity now</Status>
          ) : (
            <Select
              aria-label={`Region for ${label}`}
              size="sm"
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              className="w-full"
            >
              {offer.regions.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name === r.id ? r.id : `${r.name} (${r.id})`}
                </option>
              ))}
            </Select>
          )}
        </span>
        <span className="flex-[0_0_136px] text-right font-mono text-data tabular-nums">
          {priceLabel(offer.priceCentsPerHour)}
        </span>
        <span className="flex flex-[0_0_72px] justify-end">
          <Button
            variant="outline"
            size="sm"
            disabled={soldOut || open}
            aria-label={`Rent ${label}`}
            onClick={onOpen}
          >
            Rent
          </Button>
        </span>
      </div>
      {open ? (
        <form
          aria-label={`Rent ${label}`}
          className="flex flex-col gap-3 border border-line bg-surface-raised p-4"
          onSubmit={(e) => {
            e.preventDefault()
            void rent()
          }}
        >
          <p className="m-0 max-w-[640px]">
            {offer.priceCentsPerHour === null
              ? `${gpuProviderInfo[offer.provider].name} bills this machine at its own rate from the moment it starts until you terminate it.`
              : `This machine costs ${formatUsd(offer.priceCentsPerHour)} an hour from the moment it starts until you terminate it.`}
            {offer.image ? ` It boots ${offer.image}.` : ''}
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Machine name" className="flex-[1_1_280px]">
              {(id) => (
                <TextInput
                  id={id}
                  mono
                  autoComplete="off"
                  spellCheck={false}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value)
                    setError(null)
                  }}
                />
              )}
            </Field>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? 'Renting' : 'Start renting'}
            </Button>
            <Button type="button" variant="text" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
          </div>
          <div role="status" className="min-h-5 text-[13px]">
            {error ? <Status tone="danger">{error}</Status> : null}
          </div>
        </form>
      ) : null}
    </li>
  )
}

function Offers({ gpu, provider }: { gpu: GpuApi; provider: GpuProvider }) {
  const load = offersOf(gpu, provider)
  const [open, setOpen] = useState<string | null>(null)
  const { loadOffers } = gpu
  const idle = load.kind === 'idle'
  useEffect(() => {
    if (idle) void loadOffers(provider)
  }, [idle, loadOffers, provider])
  const name = gpuProviderInfo[provider].name
  return (
    <section aria-labelledby="gpu-offers" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end justify-between gap-3 px-3">
        <Eyebrow as="h2" id="gpu-offers">
          Machines to rent · {name}
        </Eyebrow>
        <Button
          variant="text"
          size="sm"
          disabled={load.kind === 'loading'}
          onClick={() => void loadOffers(provider)}
        >
          Refresh
        </Button>
      </div>
      {load.kind === 'loading' || load.kind === 'idle' ? (
        <span className="px-3">
          <Status tone="working">Asking {name} what it has</Status>
        </span>
      ) : null}
      {load.kind === 'error' ? (
        <p role="alert" className="m-0 px-3">
          <Status tone="danger">{load.message}</Status>
        </p>
      ) : null}
      {load.kind === 'ready' ? (
        <ul aria-label={`${name} machines to rent`} className="m-0 list-none border-t border-line p-0">
          {load.value.map((o) => (
            <OfferRow
              key={o.id}
              gpu={gpu}
              offer={o}
              open={open === o.id}
              onOpen={() => setOpen(o.id)}
              onClose={() => setOpen(null)}
            />
          ))}
          {load.value.length === 0 ? (
            <li className="border-b border-line-subtle p-3 text-ink-muted">
              {name} lists no GPU machines for this account.
            </li>
          ) : null}
        </ul>
      ) : null}
      {provider === 'gcp' ? (
        <Spec as="p" className="m-0 px-3 pt-1">
          Zones are where the GPU type exists; Google Cloud checks capacity and your quota when the machine
          starts.
        </Spec>
      ) : null}
      {provider === 'glows' ? (
        <Spec as="p" className="m-0 px-3 pt-1">
          Astra signs in with your SSH key, never a password. Add your public key to your Glows.AI account
          before you attach a machine.
        </Spec>
      ) : null}
    </section>
  )
}

/** One of your machines: its state, ATTACH once it can be reached, and TERMINATE behind a second click. */
function InstanceRow({ gpu, instance }: { gpu: GpuApi; instance: GpuInstance }) {
  const state = useAstraState()
  const ssh = useSsh()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { tone, label } = gpuStateLabel[instance.state]
  const dest = instance.destination
  const link = ssh && dest ? sshStatusOf(ssh, dest) : null
  const attached = !!link && sshLive(link.state)
  const node = dest ? state.nodes[sshNodeId(dest, state.workspaceId)] : undefined
  const n = instance.name

  const terminate = async () => {
    setBusy(true)
    setError(null)
    try {
      // The host is about to disappear: drop its SSH entry first so nothing keeps reconnecting to it.
      if (ssh && dest && ssh.hosts.some((h) => h.alias === dest)) ssh.remove(dest)
      await gpu.terminate(instance.provider, instance.id)
      setConfirming(false)
    } catch (e) {
      setError(errorText(e, 'The machine could not be terminated.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="flex flex-col gap-2 border-b border-line-subtle px-3 py-2">
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="flex-[1_1_180px] font-mono text-data">{n}</span>
        <Spec className="flex-[1_1_220px]">
          {[gpuProviderInfo[instance.provider].name.toUpperCase(), gpuLabel(instance), instance.region].join(
            ' · ',
          )}
        </Spec>
        <span className="flex-[0_0_120px]">
          <Status tone={tone}>{label}</Status>
        </span>
        <span className="flex-[0_0_136px] text-right font-mono text-data tabular-nums">
          {priceLabel(instance.priceCentsPerHour)}
        </span>
        <span className="flex flex-[0_0_auto] items-center justify-end gap-4">
          {ssh && dest && instance.state === 'running' && !attached ? (
            <Button
              variant="outline"
              size="sm"
              disabled={!!ssh.busy[dest]}
              aria-label={`Attach ${n}`}
              title="Connect over SSH and start astrad, so agents can run on it"
              onClick={() => ssh.addAndConnect(dest, { acceptNewHostKey: true })}
            >
              {link?.state === 'error' ? 'Retry attach' : 'Attach'}
            </Button>
          ) : null}
          {instance.state !== 'stopping' ? (
            <Button
              variant="text"
              size="sm"
              disabled={busy || confirming}
              aria-label={`Terminate ${n}`}
              onClick={() => setConfirming(true)}
            >
              Terminate
            </Button>
          ) : null}
        </span>
      </div>
      {instance.detail && instance.state !== 'running' ? (
        <p className={instance.state === 'error' ? 'm-0 text-danger' : 'm-0 text-ink-muted'}>
          {instance.detail}
        </p>
      ) : null}
      {link && link.state !== 'idle' && dest ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <Status tone={sshStateLabel[link.state].tone}>
            {link.state === 'connected' ? 'Attached' : sshStateLabel[link.state].label}
          </Status>
          {link.state === 'connected' && node ? (
            <Link
              to="/setup/agents"
              title="Set up an agent that runs on this machine"
              className="font-mono text-spec uppercase text-signal no-underline hover:underline"
            >
              RUNS ON · {node.name}
            </Link>
          ) : null}
          <Link
            to="/remotes"
            search={{ host: dest }}
            className="font-mono text-spec uppercase text-ink-muted no-underline hover:text-ink"
          >
            {dest}
          </Link>
        </div>
      ) : null}
      {link?.state === 'error' && link.detail ? <p className="m-0 text-danger">{link.detail}</p> : null}
      {confirming ? (
        <fieldset
          aria-label={`Terminate ${n}`}
          className="m-0 flex min-w-0 flex-wrap items-center gap-4 border border-line bg-surface-raised p-4"
        >
          <p className="m-0 flex-[1_1_320px]">
            Terminate {n}? Its disk is deleted, along with any checkpoint that was not pushed or copied off
            it. Billing stops.
          </p>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void terminate()}>
            {busy ? 'Terminating' : 'Terminate it'}
          </Button>
          <Button variant="text" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
            Keep it
          </Button>
        </fieldset>
      ) : null}
      <div role="status" className="text-[13px]">
        {error ? <Status tone="danger">{error}</Status> : null}
      </div>
    </li>
  )
}

function Instances({ gpu, ready }: { gpu: GpuApi; ready: GpuProvider[] }) {
  const machines = allInstances(gpu)
  const loading = ready.some((p) => {
    const k = instancesOf(gpu, p).kind
    return k === 'loading' || k === 'idle'
  })
  const errors = ready.flatMap((p) => {
    const load = instancesOf(gpu, p)
    return load.kind === 'error' ? [`${gpuProviderInfo[p].name}: ${load.message}`] : []
  })
  const billed = machines.filter((m) => m.state !== 'stopping' && m.priceCentsPerHour !== null)
  const hourly = billed.reduce((sum, m) => sum + (m.priceCentsPerHour ?? 0), 0)
  return (
    <section aria-labelledby="gpu-instances" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end justify-between gap-3 px-3">
        <Eyebrow as="h2" id="gpu-instances">
          Your machines{machines.length > 0 ? ` · ${machines.length}` : ''}
        </Eyebrow>
        <div className="flex items-center gap-4">
          {billed.length > 0 ? <Spec>{formatUsd(hourly)} / HR IN TOTAL</Spec> : null}
          <Button variant="text" size="sm" disabled={loading} onClick={() => void gpu.refresh()}>
            Refresh
          </Button>
        </div>
      </div>
      {errors.map((e) => (
        <p key={e} role="alert" className="m-0 px-3">
          <Status tone="danger">{e}</Status>
        </p>
      ))}
      <ul aria-label="Your machines" className="m-0 list-none border-t border-line p-0">
        {machines.map((m) => (
          <InstanceRow key={`${m.provider}/${m.id}`} gpu={gpu} instance={m} />
        ))}
        {machines.length === 0 ? (
          <li className="border-b border-line-subtle p-3 text-ink-muted">
            {loading ? (
              <Status tone="working">Looking for your machines</Status>
            ) : ready.length === 0 ? (
              'Set up a provider above to rent a machine.'
            ) : (
              'No machine is running. Rent one below.'
            )}
          </li>
        ) : null}
      </ul>
    </section>
  )
}

/** Runner nodes, for hosts that cannot rent GPUs themselves (the web app). */
function NodesOnly() {
  const state = useAstraState()
  const nodes = runnerNodes(state)
  return (
    <section aria-labelledby="gpu-nodes" className="flex flex-col gap-2">
      <Eyebrow as="h2" id="gpu-nodes" className="px-3">
        Runner nodes in this workspace
      </Eyebrow>
      <ul aria-label="Runner nodes" className="m-0 list-none border-t border-line p-0">
        {nodes.map((n) => (
          <li key={n.id} className="flex min-h-11 items-center border-b border-line-subtle px-3 py-1">
            {n.name}
          </li>
        ))}
        {nodes.length === 0 ? (
          <li className="border-b border-line-subtle p-3 text-ink-muted">
            No runner node has joined this workspace yet.
          </li>
        ) : null}
      </ul>
    </section>
  )
}

function Intro({ children }: { children?: ReactNode }) {
  return (
    <div className="flex max-w-[640px] flex-col gap-2">
      <Eyebrow>GPU compute</Eyebrow>
      <h1 className="m-0 text-title">Rent a GPU and train on it</h1>
      <p className="m-0 text-ink-muted">
        Rent a machine from Lambda, Google Cloud or Glows.AI. Once it is running, attach it: Astra connects
        over SSH, starts astrad there, and the machine shows under Runs on when you set up an agent.
      </p>
      {children}
    </div>
  )
}

/** GPU compute (desktop app): rent a cloud GPU, attach it as a runner node, terminate it when you are done. */
export function Gpu() {
  const gpu = useGpu()
  const activate = gpu?.activate
  useEffect(() => activate?.(), [activate])
  const [picked, setPicked] = useState<GpuProvider | null>(null)

  const statuses = gpu?.providers.kind === 'ready' ? gpu.providers.value : []
  const ready = statuses.filter((p) => p.state === 'ready').map((p) => p.provider)
  const selected = picked && ready.includes(picked) ? picked : (ready[0] ?? null)

  return (
    <Page header={<AppHeader nav={null} />}>
      <main className="flex min-w-0 max-w-[1200px] grow flex-col gap-8 p-8">
        <Intro>
          {gpu ? (
            <Spec as="p" className="m-0">
              A rented machine is billed by its provider until you terminate it here or on the provider's
              site. Closing Astra does not stop it.
            </Spec>
          ) : null}
        </Intro>
        {gpu ? (
          <>
            <section aria-labelledby="gpu-providers" className="flex flex-col gap-2">
              <Eyebrow as="h2" id="gpu-providers" className="px-3">
                Providers
              </Eyebrow>
              {gpu.providers.kind === 'loading' || gpu.providers.kind === 'idle' ? (
                <span className="px-3">
                  <Status tone="working">Checking your providers</Status>
                </span>
              ) : null}
              {gpu.providers.kind === 'error' ? (
                <p role="alert" className="m-0 px-3">
                  <Status tone="danger">{gpu.providers.message}</Status>
                </p>
              ) : null}
              {gpu.providers.kind === 'ready' ? (
                <ul aria-label="GPU providers" className="m-0 list-none border-t border-line p-0">
                  {GPU_PROVIDERS.flatMap((p) => statuses.filter((s) => s.provider === p)).map((s) => (
                    <ProviderPanel
                      key={s.provider}
                      gpu={gpu}
                      status={s}
                      selected={selected === s.provider}
                      onSelect={() => setPicked(s.provider)}
                    />
                  ))}
                </ul>
              ) : null}
            </section>
            {gpu.providers.kind === 'ready' ? <Instances gpu={gpu} ready={ready} /> : null}
            {selected ? <Offers key={selected} gpu={gpu} provider={selected} /> : null}
          </>
        ) : (
          <>
            <p className="m-0 max-w-[640px]">
              GPU machines are rented from the desktop app, where the provider keys stay in the keychain.
              These runner nodes are already in this workspace.
            </p>
            <NodesOnly />
          </>
        )}
      </main>
    </Page>
  )
}
