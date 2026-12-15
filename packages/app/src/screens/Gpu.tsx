import {
  basicGpuLaunch,
  DEFAULT_GPU_FILTER,
  filterGpuOffers,
  formatUsd,
  GPU_PROVIDERS,
  type GpuExtra,
  type GpuImage,
  type GpuInstance,
  type GpuKeyProvider,
  type GpuMachineKind,
  type GpuOffer,
  type GpuOfferFilter,
  type GpuOfferQuery,
  type GpuOfferSort,
  type GpuProvider,
  type GpuProviderStatus,
  type GpuRuntime,
  type GpuSource,
  gpuDesktopRoutes,
  gpuLaunchCents,
  gpuMachineKindLabel,
  gpuMaxUnits,
  gpuOfferRegions,
  gpuProviderInfo,
  gpuRegionPrice,
  MAX_GPU_COMMAND_CHARS,
  parseGpuEnv,
  parseGpuPorts,
  runnerNodes,
  sshDenied,
  sshNodeId,
  suggestGpuName,
  validGpuName,
  validImageLink,
} from '@astra/client'
import {
  Badge,
  Button,
  buttonClass,
  CloseIcon,
  cx,
  Eyebrow,
  Field,
  Fieldset,
  KVList,
  Radio,
  Select,
  Spec,
  Status,
  TextArea,
  TextInput,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useState } from 'react'
import { useAstraState, useHost, useUi } from '../context'
import {
  allInstances,
  type GpuApi,
  gpuProviderStateLabel,
  gpuStateLabel,
  imagesOf,
  instancesOf,
  offersOf,
  queryOf,
  useGpu,
} from '../shared/gpu'
import { sshLive, sshStateLabel, sshStatusOf, useSsh } from '../shared/ssh'
import { CreateSshKey, SshDeniedHelp } from '../shared/sshHelp'
import { AppHeader, Page } from '../shell/AppHeader'

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

/** `1× A10 (24 GB PCIe)`: the count first, as on a price list. A CPU machine is just its processor. */
export const gpuLabel = (m: { gpu: string; gpuCount: number }) =>
  m.gpuCount > 0 ? `${m.gpuCount}× ${m.gpu}` : m.gpu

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
          {host.openUrl && info.docsUrl ? (
            <Button
              variant="text"
              size="sm"
              aria-label={`Open the ${info.name} guide to renting a machine`}
              title={info.docsUrl}
              onClick={() => host.openUrl?.(info.docsUrl ?? info.keyUrl)}
            >
              {info.name} docs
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

/** A small row of toggle buttons (the desktop form of `Segmented`): bordered, the chosen one an invert fill. */
export function Toggles<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: { value: T; label: string }[]
  value: T
  onChange: (v: T) => void
}) {
  return (
    <fieldset aria-label={label} className="m-0 flex min-w-0 rounded-sm border border-line-strong p-0">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cx(
            'h-8 border-0 px-3 text-label uppercase not-first:border-l not-first:border-line-strong',
            o.value === value
              ? 'bg-invert text-on-invert'
              : 'bg-transparent text-ink hover:bg-surface-raised',
          )}
        >
          {o.label}
        </button>
      ))}
    </fieldset>
  )
}

/** `30 VCPU · 200 GB RAM · 1400 GB DISK`. */
const specsLabel = (o: { vcpus: number; memoryGib: number; storageGib: number | null }) =>
  [`${o.vcpus} VCPU`, `${o.memoryGib} GB RAM`, o.storageGib === null ? null : `${o.storageGib} GB DISK`]
    .filter(Boolean)
    .join(' · ')

/** `+4 VCPU · +16 GB RAM`: what an extra adds. */
const extraLabel = (e: GpuExtra) =>
  [
    e.vcpus ? `+${e.vcpus} VCPU` : null,
    e.memoryGib ? `+${e.memoryGib} GB RAM` : null,
    e.storageGib ? `+${e.storageGib} GB DISK` : null,
  ]
    .filter(Boolean)
    .join(' · ')

const runtimeInfo: Record<GpuRuntime, { title: string; description: string }> = {
  container: {
    title: 'Container',
    description: 'Starts in seconds from the image. Root inside the container.',
  },
  vm: {
    title: 'Virtual machine',
    description: 'A full VM with its own kernel: for drivers, Docker and systemd.',
  },
}

const sortOptions: { value: GpuOfferSort; label: string }[] = [
  { value: 'price', label: 'Price, low to high' },
  { value: 'priceDesc', label: 'Price, high to low' },
  { value: 'gpus', label: 'Most accelerators' },
  { value: 'memory', label: 'Most memory' },
  { value: 'name', label: 'Model name' },
]

const shortDate = (iso: string | null) => (iso ? iso.slice(0, 10) : null)

/** What a machine boots (Glows.AI): pick an image or snapshot, or add your own image by its registry link. */
function BootSource({
  gpu,
  provider,
  query,
  defaultLabel,
  onChoose,
}: {
  gpu: GpuApi
  provider: GpuProvider
  query: GpuOfferQuery
  /** How the provider's default image reads, once offers have named it. */
  defaultLabel: string | null
  onChoose: (source: GpuSource | null) => void
}) {
  const load = imagesOf(gpu, provider)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'all' | 'yours' | 'snapshots'>('all')
  const [search, setSearch] = useState('')
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { loadImages } = gpu
  const idle = load.kind === 'idle'
  useEffect(() => {
    if (open && idle) void loadImages(provider)
  }, [open, idle, loadImages, provider])

  const images = load.kind === 'ready' ? load.value : []
  const current = query.source ? images.find((i) => i.id === query.source?.id) : undefined
  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = images
    .filter((i) =>
      tab === 'snapshots' ? i.kind === 'snapshot' : tab === 'yours' ? i.owned : i.kind === 'image',
    )
    .filter((i) => words.every((w) => `${i.name} ${i.id} ${i.detail ?? ''}`.toLowerCase().includes(w)))

  const add = async () => {
    const value = link.trim()
    if (!validImageLink(value)) {
      setError(
        'Use a registry path with no spaces or https://, such as pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime.',
      )
      return
    }
    setBusy(true)
    setError(null)
    try {
      const image = await gpu.addImage(provider, value)
      setLink('')
      setTab('yours')
      onChoose({ kind: image.kind, id: image.id })
    } catch (e) {
      setError(errorText(e, 'The image could not be added.'))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (image: GpuImage) => {
    setBusy(true)
    setError(null)
    try {
      await gpu.removeImage(provider, image.id)
      setRemoving(null)
      if (query.source?.id === image.id) onChoose(null)
    } catch (e) {
      setError(errorText(e, 'The image could not be removed.'))
    } finally {
      setBusy(false)
    }
  }

  const sourceName = query.source
    ? (current?.name ?? query.source.id)
    : (defaultLabel ?? 'The CUDA image Glows.AI provides')
  return (
    <div className="flex flex-col gap-3 border border-line bg-surface-alt p-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Eyebrow className="flex-[0_0_auto]">Boots</Eyebrow>
        <span className="min-w-0 flex-[1_1_240px]">
          <span className="text-heading">{sourceName}</span>{' '}
          <Spec>
            {query.source
              ? [query.source.kind === 'snapshot' ? 'SNAPSHOT' : 'IMAGE', query.source.id].join(' · ')
              : 'DEFAULT'}
          </Spec>
        </span>
        {query.source ? (
          <Button variant="text" size="sm" onClick={() => onChoose(null)}>
            Use default
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          aria-expanded={open}
          aria-controls="gpu-images"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? 'Done' : 'Change image'}
        </Button>
      </div>
      {open ? (
        <div id="gpu-images" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <Toggles
              label="Which images"
              value={tab}
              onChange={setTab}
              options={[
                { value: 'all', label: 'Images' },
                { value: 'yours', label: 'Yours' },
                { value: 'snapshots', label: 'Snapshots' },
              ]}
            />
            <TextInput
              size="sm"
              type="search"
              aria-label="Search images"
              placeholder="Search images"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="flex-[1_1_200px]"
            />
            <Button
              variant="text"
              size="sm"
              disabled={load.kind === 'loading'}
              onClick={() => void loadImages(provider)}
            >
              Refresh
            </Button>
          </div>
          {load.kind === 'loading' || load.kind === 'idle' ? (
            <Status tone="working">Listing images</Status>
          ) : null}
          {load.kind === 'error' ? (
            <p role="alert" className="m-0">
              <Status tone="danger">{load.message}</Status>
            </p>
          ) : null}
          {load.kind === 'ready' ? (
            <ul
              aria-label="Images to boot"
              className="m-0 max-h-72 list-none overflow-y-auto border-t border-line p-0"
            >
              {shown.map((image) => {
                const chosen = query.source?.id === image.id
                return (
                  <li
                    key={`${image.kind}/${image.id}`}
                    className={cx(
                      'flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-2 py-1.5',
                      chosen && 'bg-signal-soft',
                    )}
                  >
                    <label className="flex min-h-8 min-w-0 flex-[1_1_280px] cursor-pointer items-center gap-2">
                      <input
                        type="radio"
                        name="gpu-image"
                        checked={chosen}
                        onChange={() => onChoose({ kind: image.kind, id: image.id })}
                      />
                      <span className="truncate">{image.name}</span>
                      {image.owned && image.kind === 'image' ? <Badge>Yours</Badge> : null}
                    </label>
                    <Spec className="flex-[1_1_200px]">
                      {[image.id, image.detail, shortDate(image.createdAt)].filter(Boolean).join(' · ')}
                    </Spec>
                    {image.owned && image.kind === 'image' ? (
                      removing === image.id ? (
                        <span className="flex items-center gap-3">
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => void remove(image)}
                          >
                            Remove it
                          </Button>
                          <Button variant="text" size="sm" disabled={busy} onClick={() => setRemoving(null)}>
                            Keep
                          </Button>
                        </span>
                      ) : (
                        <Button
                          variant="text"
                          size="sm"
                          aria-label={`Remove ${image.name}`}
                          disabled={busy}
                          onClick={() => setRemoving(image.id)}
                        >
                          Remove
                        </Button>
                      )
                    ) : null}
                  </li>
                )
              })}
              {shown.length === 0 ? (
                <li className="border-b border-line-subtle p-3 text-ink-muted">
                  {tab === 'snapshots'
                    ? 'No snapshot is ready. Snapshots of your machines show here once they finish.'
                    : tab === 'yours'
                      ? 'You have not added an image. Add one by its registry link below.'
                      : 'No image matches.'}
                </li>
              ) : null}
            </ul>
          ) : null}
          <form
            aria-label="Add an image"
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              void add()
            }}
          >
            <Field label="Add your own image by its registry link" className="flex-[1_1_360px]">
              {(id) => (
                <TextInput
                  id={id}
                  mono
                  size="sm"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="registry.example.com/team/runtime:cuda12.2"
                  value={link}
                  onChange={(e) => {
                    setLink(e.target.value)
                    setError(null)
                  }}
                />
              )}
            </Field>
            <Button type="submit" variant="outline" size="sm" disabled={busy || !link.trim()}>
              {busy ? 'Adding' : 'Add image'}
            </Button>
          </form>
          {query.source?.kind === 'snapshot' ? (
            <Spec as="p" className="m-0">
              Machines are listed for the default image; the snapshot boots with its disk as it was saved.
            </Spec>
          ) : null}
        </div>
      ) : null}
      <div role="status" className="text-[13px] empty:hidden">
        {error ? <Status tone="danger">{error}</Status> : null}
      </div>
    </div>
  )
}

/** Narrows and orders the catalogue. */
function OfferFilters({
  provider,
  offers,
  query,
  filter,
  onFilter,
  onKind,
}: {
  provider: GpuProvider
  offers: GpuOffer[]
  query: GpuOfferQuery
  filter: GpuOfferFilter
  onFilter: (f: GpuOfferFilter) => void
  onKind: (k: GpuMachineKind) => void
}) {
  const info = gpuProviderInfo[provider]
  const regions = gpuOfferRegions(offers)
  const counts = [...new Set(offers.map((o) => o.gpuCount))].filter((n) => n > 1).sort((a, b) => a - b)
  const set = (patch: Partial<GpuOfferFilter>) => onFilter({ ...filter, ...patch })
  return (
    <div className="flex flex-wrap items-center gap-3">
      {info.kinds.length > 1 ? (
        <Toggles
          label="Machine kind"
          value={query.kind}
          onChange={onKind}
          options={info.kinds.map((k) => ({ value: k, label: gpuMachineKindLabel[k] }))}
        />
      ) : null}
      <TextInput
        size="sm"
        type="search"
        aria-label="Search models"
        placeholder={query.kind === 'cpu' ? 'Search processors' : 'Search models, such as 4090 or H100'}
        value={filter.search}
        onChange={(e) => set({ search: e.target.value })}
        className="flex-[1_1_220px]"
      />
      {regions.length > 1 ? (
        <Select
          size="sm"
          aria-label="Region"
          value={filter.region ?? ''}
          onChange={(e) => set({ region: e.target.value || null })}
        >
          <option value="">Any region</option>
          {regions.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </Select>
      ) : null}
      {counts.length > 0 && query.kind !== 'cpu' ? (
        <Select
          size="sm"
          aria-label="Accelerators per machine"
          value={String(filter.minGpus)}
          onChange={(e) => set({ minGpus: Number(e.target.value) })}
        >
          <option value="0">Any count</option>
          {counts.map((n) => (
            <option key={n} value={n}>
              {n} or more
            </option>
          ))}
        </Select>
      ) : null}
      <Select
        size="sm"
        aria-label="Sort by"
        value={filter.sort}
        onChange={(e) => set({ sort: e.target.value as GpuOfferSort })}
      >
        {sortOptions.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
      <label className="flex min-h-8 cursor-pointer items-center gap-2 text-[13px] text-ink-muted">
        <input
          type="checkbox"
          checked={filter.availableOnly}
          onChange={(e) => set({ availableOnly: e.target.checked })}
        />
        Available now only
      </label>
    </div>
  )
}

/** One machine in the catalogue. */
function OfferRow({
  offer,
  selected,
  region,
  onRent,
}: {
  offer: GpuOffer
  selected: boolean
  /** The region filter, whose price is shown when it is set. */
  region: string | null
  onRent: () => void
}) {
  const label = gpuLabel(offer)
  const soldOut = offer.regions.length === 0
  const free = offer.regions.reduce<number | null>(
    (sum, r) => (r.availableUnits === null ? sum : (sum ?? 0) + r.availableUnits),
    null,
  )
  const prices = offer.regions.map((r) => r.priceCentsPerHour ?? offer.priceCentsPerHour)
  const varies = new Set(prices).size > 1 && region === null
  const price = region === null ? offer.priceCentsPerHour : gpuRegionPrice(offer, region)
  const tags = [
    offer.kind === 'gpu' ? null : gpuMachineKindLabel[offer.kind].toUpperCase(),
    offer.runtimes.map((r) => (r === 'vm' ? 'VM' : 'CONTAINER')).join(' / '),
    offer.maxUnits > 1 ? `UP TO ${offer.maxUnits} UNITS` : null,
    offer.extras.length > 0 ? 'EXTRAS' : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <li
      aria-current={selected ? 'true' : undefined}
      className={cx(
        'grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-4 gap-y-1 border-b border-line-subtle px-3 py-2.5',
        selected && 'border-l-2 border-l-signal bg-signal-soft',
      )}
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex flex-wrap items-baseline gap-x-3">
          <span>{label}</span>
          <Spec>{tags}</Spec>
        </span>
        <span className="flex flex-wrap items-center gap-x-4 gap-y-0.5">
          <Spec>{specsLabel(offer)}</Spec>
          {soldOut ? (
            <Status tone="idle">No capacity now</Status>
          ) : (
            <Spec title={offer.regions.map((r) => r.name).join(', ')}>
              {offer.regions.length === 1 ? offer.regions[0]?.name : `${offer.regions.length} REGIONS`}
              {free !== null ? ` · ${free} FREE` : ''}
            </Spec>
          )}
        </span>
      </span>
      <span className="flex flex-col items-end text-right">
        {varies ? <Spec>From</Spec> : null}
        <span className="whitespace-nowrap font-mono text-data tabular-nums">{priceLabel(price)}</span>
      </span>
      <Button
        variant={selected ? 'primary' : 'outline'}
        size="sm"
        disabled={soldOut}
        aria-pressed={selected}
        aria-label={`Rent ${label}`}
        onClick={onRent}
        className="w-22"
      >
        {selected ? 'Chosen' : 'Rent'}
      </Button>
    </li>
  )
}

/** Configure the chosen machine, see what it costs, and rent it. Nothing is billed before START RENTING. */
function Configure({
  gpu,
  offer,
  query,
  preferredRegion,
  onClose,
}: {
  gpu: GpuApi
  offer: GpuOffer
  query: GpuOfferQuery
  preferredRegion: string | null
  onClose: () => void
}) {
  const state = useAstraState()
  const ui = useUi()
  const info = gpuProviderInfo[offer.provider]
  const label = gpuLabel(offer)
  const [region, setRegion] = useState(
    () => offer.regions.find((r) => r.id === preferredRegion)?.id ?? offer.regions[0]?.id ?? '',
  )
  const [units, setUnits] = useState(1)
  const [extraId, setExtraId] = useState<string | null>(null)
  const [runtime, setRuntime] = useState<GpuRuntime>(offer.runtimes[0] ?? 'vm')
  const [command, setCommand] = useState('')
  const [envText, setEnvText] = useState('')
  const [portsText, setPortsText] = useState('')
  const [name, setName] = useState(() => suggestGpuName(state.repositories[ui.repoId]?.name))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const maxUnits = gpuMaxUnits(offer, region)
  const count = Math.min(units, maxUnits)
  const env = parseGpuEnv(envText)
  const ports = parseGpuPorts(portsText)
  const commandError =
    command.length > MAX_GPU_COMMAND_CHARS ? `Keep it under ${MAX_GPU_COMMAND_CHARS} characters.` : null
  const unitPrice = gpuRegionPrice(offer, region)
  const extra = offer.extras.find((e) => e.id === extraId) ?? null
  const total = gpuLaunchCents(offer, { region, units: count, extraId })
  const regionName = offer.regions.find((r) => r.id === region)?.name ?? region
  const advanced = info.startup && (command.trim() !== '' || envText.trim() !== '' || portsText.trim() !== '')

  const rent = async () => {
    if (!validGpuName(name)) {
      setError('Use 2 to 32 lowercase letters, digits and hyphens, starting with a letter.')
      return
    }
    if (env.error || ports.error || commandError) {
      setError('Fix the startup options above first.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await gpu.launch({
        ...basicGpuLaunch({ provider: offer.provider, offerId: offer.id, region, name }),
        source: query.source,
        units: count,
        extraId,
        // Glows.AI is always told: a machine that only runs as a VM is refused when launched as the default
        // container. Lambda and Google Cloud have the one way to run, so they are not asked.
        runtime: offer.runtimes.length > (offer.provider === 'glows' ? 0 : 1) ? runtime : null,
        command: command.trim() || null,
        env: env.env,
        httpPorts: ports.ports,
      })
      onClose()
    } catch (e) {
      setError(errorText(e, 'The machine could not be rented.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      aria-label={`Rent ${label}`}
      className="flex min-w-0 flex-col gap-5 self-start border border-line bg-surface-raised p-5"
      onSubmit={(e) => {
        e.preventDefault()
        void rent()
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <Eyebrow>Configure · {info.name}</Eyebrow>
          <h3 className="m-0 text-heading">
            {count === 1
              ? label
              : offer.gpuCount > 0
                ? gpuLabel({ gpu: offer.gpu, gpuCount: offer.gpuCount * count })
                : `${count} × ${label}`}
          </h3>
          <Spec>
            {count > 1
              ? specsLabel({
                  vcpus: offer.vcpus * count,
                  memoryGib: offer.memoryGib * count,
                  storageGib: offer.storageGib === null ? null : offer.storageGib * count,
                })
              : specsLabel(offer)}
          </Spec>
        </div>
        <Button type="button" variant="text" size="sm" aria-label="Close the configuration" onClick={onClose}>
          <CloseIcon />
        </Button>
      </div>

      <Fieldset legend="Region">
        <ul className="m-0 flex list-none flex-col border-t border-line p-0">
          {offer.regions.map((r) => (
            <li key={r.id} className="flex items-center gap-3 border-b border-line-subtle">
              <Radio name="gpu-region" checked={region === r.id} onChange={() => setRegion(r.id)}>
                <span className="flex-1">{r.name === r.id ? r.id : `${r.name} (${r.id})`}</span>
              </Radio>
              <span className="ml-auto flex items-center gap-3">
                {r.availableUnits !== null ? <Spec>{r.availableUnits} FREE</Spec> : null}
                <span className="font-mono text-data tabular-nums">
                  {priceLabel(r.priceCentsPerHour ?? offer.priceCentsPerHour)}
                </span>
              </span>
            </li>
          ))}
        </ul>
      </Fieldset>

      {offer.maxUnits > 1 ? (
        <Fieldset legend={offer.kind === 'cpu' ? 'Units' : `Units of ${gpuLabel(offer)}`}>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center rounded-sm border border-line-strong">
              <button
                type="button"
                aria-label="Fewer units"
                disabled={count <= 1}
                onClick={() => setUnits(Math.max(1, count - 1))}
                className="h-8 w-9 border-0 bg-transparent text-ink disabled:text-ink-muted"
              >
                −
              </button>
              <output aria-label="Units" className="w-10 text-center font-mono text-data tabular-nums">
                {count}
              </output>
              <button
                type="button"
                aria-label="More units"
                disabled={count >= maxUnits}
                onClick={() => setUnits(Math.min(maxUnits, count + 1))}
                className="h-8 w-9 border-0 bg-transparent text-ink disabled:text-ink-muted"
              >
                +
              </button>
            </div>
            <Spec>
              UP TO {maxUnits} IN {regionName}
            </Spec>
          </div>
        </Fieldset>
      ) : null}

      {offer.runtimes.length > 1 ? (
        <Fieldset legend="Runs as">
          <div className="flex flex-col gap-1">
            {offer.runtimes.map((r) => (
              <Radio key={r} name="gpu-runtime" checked={runtime === r} onChange={() => setRuntime(r)}>
                <span className="flex flex-col py-1">
                  <span>{runtimeInfo[r].title}</span>
                  <span className="text-[13px] text-ink-muted">{runtimeInfo[r].description}</span>
                </span>
              </Radio>
            ))}
          </div>
        </Fieldset>
      ) : null}

      {offer.extras.length > 0 ? (
        <Fieldset legend="Extra resources">
          <div className="flex flex-col">
            <Radio name="gpu-extra" checked={extraId === null} onChange={() => setExtraId(null)}>
              None
            </Radio>
            {offer.extras.map((e) => (
              <Radio key={e.id} name="gpu-extra" checked={extraId === e.id} onChange={() => setExtraId(e.id)}>
                <span className="flex flex-1 items-center justify-between gap-3">
                  <Spec className="text-ink">{extraLabel(e)}</Spec>
                  <span className="font-mono text-data tabular-nums text-ink-muted">
                    {e.priceCentsPerHour === null
                      ? 'PRICE ON PROVIDER'
                      : `+${formatUsd(e.priceCentsPerHour)} / HR`}
                  </span>
                </span>
              </Radio>
            ))}
          </div>
        </Fieldset>
      ) : null}

      {info.startup ? (
        <details open={advanced || undefined} className="flex flex-col gap-3 border-t border-line pt-3">
          <summary className="cursor-pointer text-label uppercase text-ink">Startup and ports</summary>
          <div className="mt-3 flex flex-col gap-3">
            <Field label="Start command (blank: the image's own)">
              {(id) => (
                <TextInput
                  id={id}
                  mono
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="jupyter lab --ip 0.0.0.0 --port 8888"
                  value={command}
                  onChange={(e) => setCommand(e.target.value.replace(/[\r\n]/g, ' '))}
                />
              )}
            </Field>
            {commandError ? <Status tone="danger">{commandError}</Status> : null}
            <Field label="Environment variables, one NAME=value per line">
              {(id) => (
                <TextArea
                  id={id}
                  rows={3}
                  spellCheck={false}
                  placeholder={'WANDB_MODE=offline\nHF_HOME=/root/.cache/hf'}
                  className="font-mono text-data"
                  value={envText}
                  onChange={(e) => setEnvText(e.target.value)}
                />
              )}
            </Field>
            {env.error ? <Status tone="danger">{env.error}</Status> : null}
            <Field label="HTTP ports to expose">
              {(id) => (
                <TextInput
                  id={id}
                  mono
                  autoComplete="off"
                  placeholder="8888, 6006"
                  value={portsText}
                  onChange={(e) => setPortsText(e.target.value)}
                />
              )}
            </Field>
            {ports.error ? <Status tone="danger">{ports.error}</Status> : null}
            <Spec as="p" className="m-0">
              SSH on port 22 is always open, with your public key from ~/.ssh on it.
            </Spec>
          </div>
        </details>
      ) : null}

      <Field label="Machine name">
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

      <section aria-label="Cost" className="flex flex-col gap-2">
        <KVList
          dense
          items={[
            {
              k: count > 1 ? `${count} units in ${regionName}` : `In ${regionName}`,
              v: (
                <span className="font-mono text-data tabular-nums">
                  {unitPrice === null ? 'PRICE ON PROVIDER' : `${formatUsd(unitPrice * count)} / HR`}
                </span>
              ),
            },
            ...(extra
              ? [
                  {
                    k: extraLabel(extra),
                    v: (
                      <span className="font-mono text-data tabular-nums">
                        {extra.priceCentsPerHour === null
                          ? 'PRICE ON PROVIDER'
                          : `+${formatUsd(extra.priceCentsPerHour)} / HR`}
                      </span>
                    ),
                  },
                ]
              : []),
            {
              k: <span className="text-ink">Total</span>,
              v: (
                <span className="flex flex-col items-end">
                  <span className="font-mono text-data tabular-nums text-ink">{priceLabel(total)}</span>
                  {total !== null ? <Spec>≈ {formatUsd(total * 24)} A DAY</Spec> : null}
                </span>
              ),
            },
          ]}
        />
        <p className="m-0 text-[13px] text-ink-muted">
          {total === null
            ? `${info.name} bills this machine at its own rate from the moment it starts until you terminate it.`
            : `This machine costs ${formatUsd(total)} an hour from the moment it starts until you terminate it.`}
          {offer.image ? ` It boots ${offer.image}.` : ''}
        </p>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" disabled={busy || !region}>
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
  )
}

function Offers({ gpu, provider }: { gpu: GpuApi; provider: GpuProvider }) {
  const load = offersOf(gpu, provider)
  const query = queryOf(gpu, provider)
  const info = gpuProviderInfo[provider]
  const [chosen, setChosen] = useState<string | null>(null)
  const [filter, setFilter] = useState<GpuOfferFilter>(DEFAULT_GPU_FILTER)
  const { loadOffers } = gpu
  const idle = load.kind === 'idle'
  useEffect(() => {
    if (idle) void loadOffers(provider)
  }, [idle, loadOffers, provider])
  const name = info.name
  const all = load.kind === 'ready' ? load.value : []
  const shown = filterGpuOffers(all, filter)
  const available = all.filter((o) => o.regions.length > 0)
  const cheapest = available
    .map((o) => o.priceCentsPerHour)
    .filter((p): p is number => p !== null)
    .sort((a, b) => a - b)[0]
  const offer = all.find((o) => o.id === chosen && o.regions.length > 0) ?? null
  const relist = (q: GpuOfferQuery) => {
    setChosen(null)
    setFilter((f) => ({ ...f, region: null, minGpus: 0 }))
    void loadOffers(provider, q)
  }
  return (
    <section aria-labelledby="gpu-offers" className="flex flex-col gap-3">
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
      {info.images ? (
        <BootSource
          gpu={gpu}
          provider={provider}
          query={query}
          defaultLabel={query.source ? null : (all[0]?.image ?? null)}
          onChoose={(source) => relist({ ...query, source })}
        />
      ) : null}
      <OfferFilters
        provider={provider}
        offers={all}
        query={query}
        filter={filter}
        onFilter={setFilter}
        onKind={(kind) => relist({ ...query, kind })}
      />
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
        <div className={cx('grid gap-6', offer && 'xl:grid-cols-[minmax(0,1fr)_400px]')}>
          <div className="flex min-w-0 flex-col gap-2">
            <Spec as="p" className="m-0 px-3">
              {[
                `${shown.length} OF ${all.length} ${all.length === 1 ? 'MACHINE' : 'MACHINES'}`,
                `${available.length} AVAILABLE NOW`,
                cheapest !== undefined ? `FROM ${formatUsd(cheapest)} / HR` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </Spec>
            <ul aria-label={`${name} machines to rent`} className="m-0 list-none border-t border-line p-0">
              {shown.map((o) => (
                <OfferRow
                  key={o.id}
                  offer={o}
                  selected={offer?.id === o.id}
                  region={filter.region}
                  onRent={() => setChosen(offer?.id === o.id ? null : o.id)}
                />
              ))}
              {shown.length === 0 ? (
                <li className="border-b border-line-subtle p-3 text-ink-muted">
                  {all.length === 0
                    ? query.kind === 'gpu' && !query.source
                      ? `${name} lists no GPU machines for this account.`
                      : `${name} lists no ${gpuMachineKindLabel[query.kind]} machines for this image.`
                    : 'No machine matches these filters.'}
                </li>
              ) : null}
            </ul>
          </div>
          {offer ? (
            <Configure
              key={`${offer.id}/${query.source?.id ?? ''}`}
              gpu={gpu}
              offer={offer}
              query={query}
              preferredRegion={filter.region}
              onClose={() => setChosen(null)}
            />
          ) : null}
        </div>
      ) : null}
      {provider === 'gcp' ? (
        <Spec as="p" className="m-0 px-3 pt-1">
          Zones are where the GPU type exists; Google Cloud checks capacity and your quota when the machine
          starts.
        </Spec>
      ) : null}
      {provider === 'glows' ? (
        <Spec as="p" className="m-0 px-3 pt-1">
          Astra signs in with your SSH key, never a password. It puts your public key from ~/.ssh on each
          machine it rents; keys on your Glows.AI account work too.
        </Spec>
      ) : null}
    </section>
  )
}

/**
 * One of your machines: its state, DESKTOP and ATTACH once it can be reached, and TERMINATE behind a second
 * click.
 */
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
          {gpuDesktopRoutes(instance).length > 0 ? (
            <Link
              to="/gpu/desktop"
              search={{ provider: instance.provider, id: instance.id }}
              aria-label={`Desktop of ${n}`}
              title="Open its streamed desktop here (the Astra game-dev image serves one on port 8080)"
              className={buttonClass('outline', 'sm')}
            >
              Desktop
            </Link>
          ) : null}
          {ssh && dest && instance.state === 'running' && !attached ? (
            <Button
              variant="outline"
              size="sm"
              disabled={!!ssh.busy[dest]}
              aria-label={`Attach ${n}`}
              title="Connect over SSH, install astrad there if it is missing, and start it, so agents can run on it"
              onClick={() => ssh.addAndConnect(dest, { acceptNewHostKey: true, install: true })}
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
      {link?.state === 'installing' ? (
        <p className="m-0 text-ink-muted">
          Installing astrad on the machine, which it needs to run agents. It builds there, which takes about
          ten minutes the first time{link.detail ? `: ${link.detail}` : '.'}
        </p>
      ) : null}
      {link?.state === 'error' && link.detail ? <p className="m-0 text-danger">{link.detail}</p> : null}
      {link?.state === 'error' && dest && sshDenied(link.detail) ? (
        <SshDeniedHelp destination={dest} provider={instance.provider} />
      ) : null}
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

/**
 * Shown while this computer has no SSH key: without one a provider has nothing to put on the machine, and
 * Astra could not sign in to what you rent.
 */
function KeyNotice() {
  const gpu = useGpu()
  if (gpu?.sshKey.kind !== 'ready' || gpu.sshKey.value !== null) return null
  return (
    <section
      aria-labelledby="gpu-ssh-key"
      className="flex max-w-[720px] flex-col gap-2 border border-line bg-surface-raised p-4"
    >
      <Eyebrow as="h2" id="gpu-ssh-key">
        SSH key needed
      </Eyebrow>
      <CreateSshKey>
        This computer has no SSH key. A provider puts your key on each machine you rent, and Astra signs in
        with it, never a password. Create one before you rent, or the machine cannot be attached.
      </CreateSshKey>
    </section>
  )
}

function Intro({ children }: { children?: ReactNode }) {
  return (
    <div className="flex max-w-[640px] flex-col gap-2">
      <Eyebrow>GPU compute</Eyebrow>
      <h1 className="m-0 text-title">Rent a GPU and train on it</h1>
      <p className="m-0 text-ink-muted">
        Rent a machine from Lambda, Google Cloud or Glows.AI: compare models, regions and prices, choose the
        image it boots, how many units, extra resources and what it runs at start. Once it is running, attach
        it: Astra connects over SSH, installs astrad there if the machine has none, starts it, and the machine
        shows under Runs on when you set up an agent.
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
            <KeyNotice />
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
