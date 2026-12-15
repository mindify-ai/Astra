/**
 * Cloud GPUs as runner nodes (the desktop app). You rent a GPU machine from Lambda, Google Cloud or Glows.AI,
 * and once it is running Astra connects to it over SSH like any other remote host, so agents can train on it.
 *
 * The Rust shell talks to the providers. Lambda and Glows.AI keys are kept in this machine's keychain,
 * write-only: you can ask whether one is saved, never read it back. Google Cloud goes through your own `gcloud`
 * command and its sign-in, so Astra holds no Google credential. Nothing here is an op: keys, offers and
 * instances never reach the relay or another device.
 */

export type GpuProvider = 'lambda' | 'gcp' | 'glows'

/** Providers that sign in with a key typed into Astra (Google Cloud uses `gcloud` instead). */
export type GpuKeyProvider = Exclude<GpuProvider, 'gcp'>

export const GPU_PROVIDERS: readonly GpuProvider[] = ['lambda', 'gcp', 'glows']

export interface GpuProviderInfo {
  name: string
  /** What the key is called on the provider's site; null when the provider uses a command-line sign-in. */
  keyLabel: string | null
  /** Where you create that key (or install the command line tool). */
  keyUrl: string
  /** One line on what Astra needs from you. */
  setup: string
  /** Kinds of machine it rents, in the order a picker shows them. */
  kinds: readonly GpuMachineKind[]
  /** Whether you choose what the machine boots: an image, one you add by registry link, or a snapshot. */
  images: boolean
  /** Whether a launch takes a start command, environment variables and HTTP ports. */
  startup: boolean
  /** The provider's own guide to renting a machine, for someone new to it; null where Astra links none. */
  docsUrl: string | null
  /**
   * The provider's page on reaching a machine: where it shows the SSH command and password, for a machine
   * that was rented without your SSH key. Null where every machine is rented with the key.
   */
  accessDocsUrl: string | null
}

export const gpuProviderInfo: Record<GpuProvider, GpuProviderInfo> = {
  lambda: {
    name: 'Lambda',
    keyLabel: 'Lambda Cloud API key',
    keyUrl: 'https://cloud.lambda.com/api-keys',
    setup: 'Create an API key in the Lambda Cloud console and paste it here.',
    kinds: ['gpu'],
    images: false,
    startup: false,
    docsUrl: null,
    accessDocsUrl: null,
  },
  gcp: {
    name: 'Google Cloud',
    keyLabel: null,
    keyUrl: 'https://cloud.google.com/sdk/docs/install',
    setup:
      'Astra runs your own gcloud command. Install it, then run gcloud auth login and gcloud config set project.',
    kinds: ['gpu'],
    images: false,
    startup: false,
    docsUrl: null,
    accessDocsUrl: null,
  },
  glows: {
    name: 'Glows.AI',
    keyLabel: 'Glows.AI SDK token',
    keyUrl: 'https://platform.glows.ai/profile',
    setup:
      'Create an SDK token under Profile, Platform Setting, SDK Token and paste it here. Astra puts your SSH public key on each machine it rents and signs in with it, never a password.',
    kinds: ['gpu', 'vgpu', 'npu', 'cpu'],
    images: true,
    startup: true,
    docsUrl: 'https://docs.glows.ai/docs/create-new',
    accessDocsUrl: 'https://docs.glows.ai/docs/my-instance',
  },
}

/**
 * Whether Astra can use a provider now. `needsKey`: no key is saved. `needsCli`: the provider's command line
 * tool is missing or not signed in (Google Cloud).
 */
export type GpuProviderState = 'ready' | 'needsKey' | 'needsCli'

export interface GpuProviderStatus {
  provider: GpuProvider
  state: GpuProviderState
  /** The account or project in use, or what is missing; null when there is nothing to say. */
  detail: string | null
}

export interface GpuRegion {
  /** What a launch is given (a region code, or a zone on Google Cloud). */
  id: string
  /** How it reads; the id when the provider gives no description. */
  name: string
  /** One unit's price here when it differs by region (Glows.AI); null means the offer's price. */
  priceCentsPerHour: number | null
  /** How many units are free here now, when the provider says (Glows.AI). */
  availableUnits: number | null
}

/** What a machine is built around. Only Glows.AI rents anything but GPUs. */
export type GpuMachineKind = 'gpu' | 'vgpu' | 'npu' | 'cpu'

export const gpuMachineKindLabel: Record<GpuMachineKind, string> = {
  gpu: 'GPU',
  vgpu: 'vGPU',
  npu: 'NPU',
  cpu: 'CPU only',
}

/** How a machine runs. Lambda and Google Cloud rent virtual machines; Glows.AI both. */
export type GpuRuntime = 'container' | 'vm'

/** More CPU, memory or disk on top of a machine, for a price. */
export interface GpuExtra {
  /** Opaque: pass it back as `GpuLaunch.extraId`. */
  id: string
  vcpus: number
  memoryGib: number
  storageGib: number
  priceCentsPerHour: number | null
}

/** A machine you can rent. */
export interface GpuOffer {
  provider: GpuProvider
  /** Opaque: pass it back to `launch`. */
  id: string
  kind: GpuMachineKind
  /** The accelerator, as the provider names it; the processor for a CPU machine. */
  gpu: string
  /** 0 for a CPU machine. */
  gpuCount: number
  vcpus: number
  memoryGib: number
  /** Null when the provider does not say (Google Cloud: you choose the disk). */
  storageGib: number | null
  /** One unit's cheapest price where it can be launched now, in US cents an hour; null when the provider's API gives no price (Google Cloud). */
  priceCentsPerHour: number | null
  /** The image the machine boots, when the offer is tied to one (Glows.AI); null otherwise. */
  image: string | null
  /** Where it can be launched now. Empty: no capacity anywhere at the moment. */
  regions: GpuRegion[]
  /** Never empty. */
  runtimes: GpuRuntime[]
  /** The most units one launch may ask for: 1 where a machine is a fixed size. */
  maxUnits: number
  extras: GpuExtra[]
}

/** What a machine boots: an image, or a snapshot of one of your earlier machines. */
export type GpuSourceKind = 'image' | 'snapshot'

export interface GpuSource {
  kind: GpuSourceKind
  id: string
}

/** An image or snapshot you can boot (Glows.AI). */
export interface GpuImage {
  kind: GpuSourceKind
  id: string
  name: string
  /** Yours: you added it (and may remove it), or a snapshot of your machine. */
  owned: boolean
  /** ISO 8601; null when the provider does not say. */
  createdAt: string | null
  /** A snapshot's size and the machine it came from, or an added image's registry link. */
  detail: string | null
}

/** What to list offers for. Glows.AI lists the machines that can boot the image. */
export interface GpuOfferQuery {
  kind: GpuMachineKind
  /** Null: the provider's default (a CUDA image on Glows.AI). */
  source: GpuSource | null
}

export const DEFAULT_GPU_QUERY: GpuOfferQuery = { kind: 'gpu', source: null }

export interface GpuEnvVar {
  name: string
  value: string
}

export interface GpuLaunch {
  provider: GpuProvider
  offerId: string
  region: string
  /** Lowercase letters, digits and hyphens (see `validGpuName`). */
  name: string
  /** Null: the image the offers were listed for by default. */
  source: GpuSource | null
  /** How many of the offer's units (1 to `maxUnits`). */
  units: number
  extraId: string | null
  /** Null: the provider's default (a container on Glows.AI). */
  runtime: GpuRuntime | null
  /** What the machine runs at start instead of the image's own command; null for the image's. */
  command: string | null
  env: GpuEnvVar[]
  /** Ports served over HTTP to make reachable (a notebook, TensorBoard). SSH is always reachable. */
  httpPorts: number[]
}

/** A plain launch: one unit, and the provider's defaults for everything else. */
export function basicGpuLaunch(
  request: Pick<GpuLaunch, 'provider' | 'offerId' | 'region' | 'name'>,
): GpuLaunch {
  return {
    ...request,
    source: null,
    units: 1,
    extraId: null,
    runtime: null,
    command: null,
    env: [],
    httpPorts: [],
  }
}

/** `stopped` covers terminated, released and preempted: the machine is gone and no longer billed. */
export type GpuInstanceState = 'starting' | 'running' | 'stopping' | 'stopped' | 'error'

export interface GpuInstance {
  provider: GpuProvider
  id: string
  name: string
  state: GpuInstanceState
  gpu: string
  gpuCount: number
  region: string
  priceCentsPerHour: number | null
  /** `user@host[:port]` once the machine can be reached over SSH; null before. */
  destination: string | null
  /** The provider's own status word, or why it failed; null when there is nothing to add. */
  detail: string | null
  /** ISO 8601; null when the provider does not say. */
  createdAt: string | null
  /** The machine's ports the provider publishes at a web address (Glows.AI's HTTP ports). */
  web: GpuWebAccess[]
}

/** A port on a machine that its provider publishes at a web address (`WebAccess` in `astra-gpu`). */
export interface GpuWebAccess {
  port: number
  /** `https://…` where the provider serves it. */
  url: string
}

/** Where the desktop viewer reaches a streamed desktop over SSH. */
export interface DesktopTarget {
  /** `user@host[:port]`, or a `Host` alias from your SSH config. */
  destination: string
  /** The desktop's port on the machine's loopback. */
  port: number
  /** A machine Astra rented: its first host key is accepted. */
  rented: boolean
}

/** An open port forward to a streamed desktop (`DesktopView` in `astra-remote`). */
export interface DesktopView {
  /** Names the forward, for closing it. */
  id: string
  /** `http://127.0.0.1:<localPort>/`: the page the viewer shows. */
  url: string
  localPort: number
  /** Whether the desktop answered its health check; false while its session is still starting. */
  ready: boolean
}

export interface GpuHost {
  /** Every provider, with whether Astra can use it now. */
  providers(): Promise<GpuProviderStatus[]>
  /** Saves a provider's key in this machine's keychain; an empty key forgets it. */
  setKey(provider: GpuKeyProvider, key: string): Promise<void>
  /** What the provider rents now, cheapest first. Rejects with the provider's message. */
  offers(provider: GpuProvider, query?: GpuOfferQuery): Promise<GpuOffer[]>
  /** Images and snapshots a machine can boot: yours first. Empty where the provider picks the image. */
  images(provider: GpuProvider): Promise<GpuImage[]>
  /** Adds a container image by its registry link (see `validImageLink`). */
  addImage(provider: GpuProvider, link: string): Promise<GpuImage>
  /** Deletes an image you added. Machines already running from it keep running. */
  removeImage(provider: GpuProvider, id: string): Promise<void>
  /** Your machines at the provider that are running or on the way up or down. */
  instances(provider: GpuProvider): Promise<GpuInstance[]>
  /** Rents a machine. It starts billing now; it is usually `starting` when this resolves. */
  launch(request: GpuLaunch): Promise<GpuInstance>
  /** Terminates a machine for good: its disk is deleted and billing stops. */
  terminate(provider: GpuProvider, id: string): Promise<void>
  /**
   * Opens an SSH port forward to a streamed desktop that listens on a machine's loopback (the Astra game-dev
   * image), or reuses the one already open. Rejects with ssh's message when the machine can't be reached.
   */
  openDesktop(target: DesktopTarget): Promise<DesktopView>
  /** Closes a forward `openDesktop` opened. */
  closeDesktop(id: string): Promise<void>
  /**
   * Where your SSH public key is (`~/.ssh/id_ed25519.pub`), or null when this computer has none. A provider
   * puts it on each machine Astra rents; without one, `ssh` cannot sign in to the machine.
   */
  sshKey(): Promise<string | null>
  /**
   * Creates an SSH key (`~/.ssh/id_ed25519`, no passphrase) when this computer has none, and resolves with
   * where its public half is. A key that is already there is never replaced.
   */
  createSshKey(): Promise<string>
}

/** Where a streamed desktop listens: the Selkies default, and the Astra game-dev image's. */
export const DESKTOP_PORT = 8080

/** One way the viewer can reach a machine's desktop. */
export type GpuDesktopRoute = { kind: 'tunnel'; destination: string } | { kind: 'web'; url: string }

/**
 * How the desktop viewer can reach a machine's desktop on `port`, best first: an SSH port forward (no login, and
 * encrypted by SSH), then the address the provider publishes the port at (the desktop asks for its own login
 * there). Empty until the machine runs and can be reached.
 */
export function gpuDesktopRoutes(instance: GpuInstance, port = DESKTOP_PORT): GpuDesktopRoute[] {
  if (instance.state !== 'running') return []
  const routes: GpuDesktopRoute[] = []
  if (instance.destination) routes.push({ kind: 'tunnel', destination: instance.destination })
  const web = instance.web.find((w) => w.port === port && /^https?:\/\//.test(w.url))
  if (web) routes.push({ kind: 'web', url: web.url })
  return routes
}

/** A name every provider accepts: 2 to 32 lowercase letters, digits and hyphens, starting with a letter. */
export function validGpuName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(name)
}

/** The longest start command and environment Glows.AI takes, and the most HTTP ports Astra asks for. */
export const MAX_GPU_COMMAND_CHARS = 512
export const MAX_GPU_ENV_CHARS = 512
export const MAX_GPU_HTTP_PORTS = 8

/** A variable name a shell accepts (`valid_env_name` in `astra-gpu`). */
export function validEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)
}

/** A container image reference a registry takes, with no spaces or scheme (`valid_image_link` in `astra-gpu`). */
export function validImageLink(link: string): boolean {
  return (
    link.length >= 3 &&
    link.length <= 512 &&
    /^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/.test(link) &&
    !link.includes('//')
  )
}

/**
 * `KEY=value` lines (blank lines and `#` comments skipped) as variables, or the first line that is not one.
 * A value cannot hold `;`: Glows.AI separates variables with it.
 */
export function parseGpuEnv(text: string): { env: GpuEnvVar[]; error: string | null } {
  const env: GpuEnvVar[] = []
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    const name = (eq < 0 ? line : line.slice(0, eq)).trim()
    const value = eq < 0 ? '' : line.slice(eq + 1).trim()
    if (eq < 0 || !validEnvName(name))
      return { env: [], error: `Line ${i + 1}: write NAME=value, with a name of letters, digits and _.` }
    if (value.includes(';')) return { env: [], error: `Line ${i + 1}: a value cannot hold a semicolon.` }
    if (env.some((v) => v.name === name)) return { env: [], error: `Line ${i + 1}: ${name} is set twice.` }
    env.push({ name, value })
  }
  const total = env.map((v) => `${v.name}=${v.value}`).join(';').length
  if (total > MAX_GPU_ENV_CHARS)
    return { env: [], error: `The variables add up to more than ${MAX_GPU_ENV_CHARS} characters.` }
  return { env, error: null }
}

/** `8888, 6006` as ports to expose over HTTP, or why it is not a list of them. */
export function parseGpuPorts(text: string): { ports: number[]; error: string | null } {
  const ports: number[] = []
  for (const word of text.split(/[\s,]+/).filter(Boolean)) {
    const port = /^\d{1,5}$/.test(word) ? Number(word) : Number.NaN
    if (!(port >= 1 && port <= 65535)) return { ports: [], error: `Not a port: ${word}` }
    if (port === 22) return { ports: [], error: 'SSH already has port 22.' }
    if (!ports.includes(port)) ports.push(port)
  }
  if (ports.length > MAX_GPU_HTTP_PORTS)
    return { ports: [], error: `Expose at most ${MAX_GPU_HTTP_PORTS} ports.` }
  return { ports, error: null }
}

/** One unit's price in a region: the region's own, or the offer's. */
export function gpuRegionPrice(offer: GpuOffer, regionId: string): number | null {
  return offer.regions.find((r) => r.id === regionId)?.priceCentsPerHour ?? offer.priceCentsPerHour
}

/** The most units a launch in a region may ask for. */
export function gpuMaxUnits(offer: GpuOffer, regionId: string): number {
  const free = offer.regions.find((r) => r.id === regionId)?.availableUnits
  return Math.max(1, Math.min(offer.maxUnits, free ?? offer.maxUnits))
}

/** What a launch costs an hour: the units at the region's price, plus extras. Null when a price is unknown. */
export function gpuLaunchCents(offer: GpuOffer, launch: Pick<GpuLaunch, 'region' | 'units' | 'extraId'>) {
  const unit = gpuRegionPrice(offer, launch.region)
  if (unit === null) return null
  const extra = launch.extraId === null ? null : offer.extras.find((e) => e.id === launch.extraId)
  if (extra && extra.priceCentsPerHour === null) return null
  return unit * Math.max(1, launch.units) + (extra?.priceCentsPerHour ?? 0)
}

/** How the catalogue of offers is narrowed and ordered. */
export interface GpuOfferFilter {
  /** Matched against the model name, case-insensitively. */
  search: string
  /** Only offers with this many accelerators or more per unit. */
  minGpus: number
  /** Only offers with at least this much memory per unit. */
  minMemoryGib: number
  /** Only offers launchable in this region; null for anywhere. */
  region: string | null
  /** Hide offers with no capacity anywhere. */
  availableOnly: boolean
  sort: GpuOfferSort
}

export type GpuOfferSort = 'price' | 'priceDesc' | 'gpus' | 'memory' | 'name'

export const DEFAULT_GPU_FILTER: GpuOfferFilter = {
  search: '',
  minGpus: 0,
  minMemoryGib: 0,
  region: null,
  availableOnly: false,
  sort: 'price',
}

/** The offers that match, in the chosen order. Sold-out offers always go after available ones. */
export function filterGpuOffers(offers: readonly GpuOffer[], filter: GpuOfferFilter): GpuOffer[] {
  const words = filter.search.toLowerCase().split(/\s+/).filter(Boolean)
  const price = (o: GpuOffer) =>
    filter.region === null ? o.priceCentsPerHour : gpuRegionPrice(o, filter.region)
  const byPrice = (a: GpuOffer, b: GpuOffer, sign: 1 | -1) => {
    const pa = price(a)
    const pb = price(b)
    if (pa === null || pb === null) return (pa === null ? 1 : 0) - (pb === null ? 1 : 0)
    return sign * (pa - pb)
  }
  const order: Record<GpuOfferSort, (a: GpuOffer, b: GpuOffer) => number> = {
    price: (a, b) => byPrice(a, b, 1),
    priceDesc: (a, b) => byPrice(a, b, -1),
    gpus: (a, b) => b.gpuCount - a.gpuCount,
    memory: (a, b) => b.memoryGib - a.memoryGib,
    name: (a, b) => a.gpu.localeCompare(b.gpu),
  }
  return offers
    .filter((o) => words.every((w) => o.gpu.toLowerCase().includes(w)))
    .filter((o) => o.gpuCount >= filter.minGpus && o.memoryGib >= filter.minMemoryGib)
    .filter((o) => filter.region === null || o.regions.some((r) => r.id === filter.region))
    .filter((o) => !filter.availableOnly || o.regions.length > 0)
    .map((o, i) => ({ o, i }))
    .sort(
      (a, b) =>
        (a.o.regions.length === 0 ? 1 : 0) - (b.o.regions.length === 0 ? 1 : 0) ||
        order[filter.sort](a.o, b.o) ||
        a.i - b.i,
    )
    .map(({ o }) => o)
}

/** Every region any offer can launch in, by name. */
export function gpuOfferRegions(offers: readonly GpuOffer[]): GpuRegion[] {
  const seen = new Map<string, GpuRegion>()
  for (const o of offers) for (const r of o.regions) if (!seen.has(r.id)) seen.set(r.id, r)
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** A name to offer for a new machine: `astra-` and the repository's name, cut to what providers accept. */
export function suggestGpuName(repoName: string | null | undefined): string {
  let slug = (repoName ?? '')
    .split('/')
    .pop()
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
  if (slug === undefined) slug = ''
  let start = 0
  let end = slug.length
  while (start < end && slug[start] === '-') start++
  while (end > start && slug[end - 1] === '-') end--
  slug = slug.slice(start, end)
  const name = `astra-${slug || 'gpu'}`.slice(0, 32).replace(/-+$/, '')
  return validGpuName(name) ? name : 'astra-gpu'
}

/** `$1.29` for 129 cents; whole dollars keep their cents so a column lines up. */
export function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}

/** A machine that still costs money, or is about to. */
export const gpuBilling = (s: GpuInstanceState) => s === 'starting' || s === 'running' || s === 'error'

/** A machine whose state will change on its own: worth asking the provider again soon. */
export const gpuSettling = (s: GpuInstanceState) => s === 'starting' || s === 'stopping'

/** The desktop app's cloud GPUs, through the Rust shell. */
export const tauriGpu: GpuHost = (() => {
  const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const core = await import('@tauri-apps/api/core')
    try {
      return await core.invoke<T>(cmd, args)
    } catch (e) {
      throw new Error(typeof e === 'string' ? e : e instanceof Error ? e.message : String(e))
    }
  }
  return {
    providers: () => invoke<GpuProviderStatus[]>('gpu_providers'),
    setKey: (provider, key) => invoke<void>('gpu_key_set', { provider, key }),
    offers: (provider, query) => invoke<GpuOffer[]>('gpu_offers', { provider, query: query ?? null }),
    images: (provider) => invoke<GpuImage[]>('gpu_images', { provider }),
    addImage: (provider, link) => invoke<GpuImage>('gpu_image_add', { provider, link }),
    removeImage: (provider, id) => invoke<void>('gpu_image_remove', { provider, id }),
    instances: (provider) => invoke<GpuInstance[]>('gpu_instances', { provider }),
    launch: (request) => invoke<GpuInstance>('gpu_launch', { request }),
    terminate: (provider, id) => invoke<void>('gpu_terminate', { provider, id }),
    openDesktop: (target) => invoke<DesktopView>('desktop_open', { ...target }),
    closeDesktop: (id) => invoke<void>('desktop_close', { id }),
    sshKey: () => invoke<string | null>('gpu_ssh_key'),
    createSshKey: () => invoke<string>('gpu_ssh_key_create'),
  }
})()

/** A region the provider says nothing more about than its name. */
const at = (id: string, name = id): GpuRegion => ({ id, name, priceCentsPerHour: null, availableUnits: null })

/** A fixed-size virtual machine (Lambda, Google Cloud). */
const fixed = (o: Omit<GpuOffer, 'kind' | 'runtimes' | 'maxUnits' | 'extras'>): GpuOffer => ({
  ...o,
  kind: 'gpu',
  runtimes: ['vm'],
  maxUnits: 1,
  extras: [],
})

const glowsExtras: GpuExtra[] = [
  { id: '4:0:0', vcpus: 4, memoryGib: 0, storageGib: 0, priceCentsPerHour: 2 },
  { id: '0:16384:0', vcpus: 0, memoryGib: 16, storageGib: 0, priceCentsPerHour: 3 },
  { id: '0:0:200', vcpus: 0, memoryGib: 0, storageGib: 200, priceCentsPerHour: 2 },
]

const demoOffers: GpuOffer[] = [
  fixed({
    provider: 'lambda',
    id: 'gpu_1x_a10',
    gpu: 'A10 (24 GB PCIe)',
    gpuCount: 1,
    vcpus: 30,
    memoryGib: 200,
    storageGib: 1400,
    priceCentsPerHour: 75,
    image: null,
    regions: [at('us-west-1', 'California, USA'), at('us-east-1', 'Virginia, USA')],
  }),
  fixed({
    provider: 'lambda',
    id: 'gpu_1x_h100_pcie',
    gpu: 'H100 (80 GB PCIe)',
    gpuCount: 1,
    vcpus: 26,
    memoryGib: 200,
    storageGib: 1024,
    priceCentsPerHour: 249,
    image: null,
    regions: [at('us-west-3', 'Utah, USA')],
  }),
  fixed({
    provider: 'lambda',
    id: 'gpu_8x_h100_sxm5',
    gpu: 'H100 (80 GB SXM5)',
    gpuCount: 8,
    vcpus: 208,
    memoryGib: 1800,
    storageGib: 22528,
    priceCentsPerHour: 2392,
    image: null,
    regions: [],
  }),
  fixed({
    provider: 'gcp',
    id: 'g2-standard-8',
    gpu: 'NVIDIA L4',
    gpuCount: 1,
    vcpus: 8,
    memoryGib: 32,
    storageGib: null,
    priceCentsPerHour: null,
    image: null,
    regions: [at('us-central1-a'), at('asia-east1-a')],
  }),
  {
    provider: 'glows',
    id: 'gpu|cnR4NDA5MC0xZ3B1|NVIDIA GeForce RTX 4090',
    kind: 'gpu',
    gpu: 'NVIDIA GeForce RTX 4090',
    gpuCount: 1,
    vcpus: 10,
    memoryGib: 42,
    storageGib: 100,
    priceCentsPerHour: 49,
    image: 'Ubuntu 22.04 CUDA 12.8',
    regions: [
      { id: 'TW-03', name: 'TW-03', priceCentsPerHour: 49, availableUnits: 8 },
      { id: 'TW-04', name: 'TW-04', priceCentsPerHour: 55, availableUnits: 2 },
    ],
    runtimes: ['container', 'vm'],
    maxUnits: 8,
    extras: glowsExtras,
  },
  {
    provider: 'glows',
    id: 'gpu|bDQwcy0xZ3B1|NVIDIA L40S',
    kind: 'gpu',
    gpu: 'NVIDIA L40S',
    gpuCount: 1,
    vcpus: 16,
    memoryGib: 96,
    storageGib: 200,
    priceCentsPerHour: 99,
    image: 'Ubuntu 22.04 CUDA 12.8',
    regions: [{ id: 'TW-03', name: 'TW-03', priceCentsPerHour: 99, availableUnits: 4 }],
    runtimes: ['container'],
    maxUnits: 4,
    extras: glowsExtras,
  },
  {
    provider: 'glows',
    id: 'gpu|aDEwMC04Z3B1|NVIDIA H100 80GB HBM3',
    kind: 'gpu',
    gpu: 'NVIDIA H100 80GB HBM3',
    gpuCount: 8,
    vcpus: 128,
    memoryGib: 1536,
    storageGib: 2000,
    priceCentsPerHour: 1999,
    image: 'Ubuntu 22.04 CUDA 12.8',
    regions: [],
    runtimes: ['container', 'vm'],
    maxUnits: 1,
    extras: [],
  },
  {
    provider: 'glows',
    id: 'npu|YXNjZW5kLTFucHU=|Ascend 910B',
    kind: 'npu',
    gpu: 'Ascend 910B',
    gpuCount: 1,
    vcpus: 24,
    memoryGib: 192,
    storageGib: 500,
    priceCentsPerHour: 129,
    image: 'Ubuntu 22.04 CUDA 12.8',
    regions: [{ id: 'TW-04', name: 'TW-04', priceCentsPerHour: 129, availableUnits: 2 }],
    runtimes: ['container'],
    maxUnits: 2,
    extras: [],
  },
  {
    provider: 'glows',
    id: 'cpu||Intel Xeon Platinum 8352V',
    kind: 'cpu',
    gpu: 'Intel Xeon Platinum 8352V',
    gpuCount: 0,
    vcpus: 16,
    memoryGib: 64,
    storageGib: 100,
    priceCentsPerHour: 9,
    image: 'Ubuntu 22.04 CUDA 12.8',
    regions: [{ id: 'TW-03', name: 'TW-03', priceCentsPerHour: 9, availableUnits: 16 }],
    runtimes: ['container', 'vm'],
    maxUnits: 16,
    extras: glowsExtras,
  },
]

const demoImages: GpuImage[] = [
  {
    kind: 'image',
    id: 'img-cuda128',
    name: 'Ubuntu 22.04 CUDA 12.8',
    owned: false,
    createdAt: '2025-11-02T00:00:00Z',
    detail: null,
  },
  {
    kind: 'image',
    id: 'img-torch25',
    name: 'PyTorch 2.5 CUDA 12.4',
    owned: false,
    createdAt: '2025-10-14T00:00:00Z',
    detail: null,
  },
  {
    kind: 'image',
    id: 'img-vllm',
    name: 'vLLM 0.6 CUDA 12.4',
    owned: false,
    createdAt: '2025-09-30T00:00:00Z',
    detail: null,
  },
  {
    kind: 'snapshot',
    id: 'snap-7f3k2',
    name: 'snap-7f3k2',
    owned: true,
    createdAt: '2025-12-01T09:30:00Z',
    detail: '38.2 GB · from ins-4q9x',
  },
]

/**
 * Cloud GPUs for tests and the demo. Lambda starts ready, Google Cloud has no `gcloud`, and Glows.AI has no
 * key. A launched machine is `starting`, and `running` the next time `instances` is asked; a terminated one is
 * `stopping`, then gone. An offer whose id starts with `fail` cannot be launched. Glows.AI lists the same
 * machines whatever image is chosen, and filters them by kind.
 */
export class MockGpuHost implements GpuHost {
  /** Calls made, for assertions (key values are never recorded). */
  readonly calls: string[] = []
  private ready: Set<GpuProvider>
  private machines: GpuInstance[] = []
  /** The HTTP ports each machine was launched with, which Glows.AI publishes once it runs. */
  private published = new Map<string, number[]>()
  /** Port forwards the viewer has open, by id. */
  readonly desktops = new Set<string>()
  /** Where this computer's SSH public key is; set it to null for a computer that has none yet. */
  key: string | null = '~/.ssh/id_ed25519.pub'
  private imageList: GpuImage[] = demoImages.map((i) => ({ ...i }))
  private next = 1

  constructor(
    ready: readonly GpuProvider[] = ['lambda'],
    private readonly offered: GpuOffer[] = demoOffers,
    /** The time a launch is stamped with; fixed so screenshots and tests do not change. */
    private readonly now: () => string = () => '2026-01-01T00:00:00Z',
  ) {
    this.ready = new Set(ready)
  }

  async providers(): Promise<GpuProviderStatus[]> {
    return GPU_PROVIDERS.map((provider) => {
      if (this.ready.has(provider))
        return { provider, state: 'ready', detail: provider === 'gcp' ? 'demo-project' : null }
      return provider === 'gcp'
        ? { provider, state: 'needsCli', detail: 'gcloud is not installed on this machine.' }
        : { provider, state: 'needsKey', detail: null }
    })
  }

  async setKey(provider: GpuKeyProvider, key: string) {
    this.calls.push(`key ${provider} ${key.trim() ? 'set' : 'cleared'}`)
    if (key.trim()) this.ready.add(provider)
    else this.ready.delete(provider)
  }

  private check(provider: GpuProvider) {
    if (!this.ready.has(provider)) throw new Error(`${gpuProviderInfo[provider].name} is not set up yet.`)
  }

  async offers(provider: GpuProvider, query: GpuOfferQuery = DEFAULT_GPU_QUERY) {
    this.check(provider)
    if (provider !== 'glows') return this.offered.filter((o) => o.provider === provider)
    if (query.source && !this.imageList.some((i) => i.id === query.source?.id))
      throw new Error(`No such image: ${query.source.id}`)
    const label = query.source
      ? (this.imageList.find((i) => i.id === query.source?.id)?.name ?? query.source.id)
      : null
    return this.offered
      .filter((o) => o.provider === provider && o.kind === query.kind)
      .map((o) => (label ? { ...o, image: label } : o))
  }

  async images(provider: GpuProvider) {
    this.check(provider)
    if (!gpuProviderInfo[provider].images) return []
    return [
      ...this.imageList.filter((i) => i.owned && i.kind === 'image'),
      ...this.imageList.filter((i) => !i.owned || i.kind === 'snapshot'),
    ].map((i) => ({ ...i }))
  }

  async addImage(provider: GpuProvider, link: string) {
    this.calls.push(`add image ${provider} ${link.trim()}`)
    this.check(provider)
    if (!gpuProviderInfo[provider].images)
      throw new Error(
        `${gpuProviderInfo[provider].name} boots its own image: there is none to add or remove.`,
      )
    if (!validImageLink(link.trim())) throw new Error(`Not an image link: ${link.trim() || '(empty)'}.`)
    const image: GpuImage = {
      kind: 'image',
      id: `img-${String(this.next++).padStart(4, '0')}`,
      name: link.trim().split('/').pop() ?? link.trim(),
      owned: true,
      createdAt: this.now(),
      detail: link.trim(),
    }
    this.imageList.unshift(image)
    return { ...image }
  }

  async removeImage(provider: GpuProvider, id: string) {
    this.calls.push(`remove image ${provider} ${id}`)
    this.check(provider)
    const image = this.imageList.find((i) => i.id === id && i.kind === 'image')
    if (!image?.owned) throw new Error(`Only an image you added can be removed: ${id}`)
    this.imageList = this.imageList.filter((i) => i.id !== id)
  }

  async instances(provider: GpuProvider) {
    this.check(provider)
    // Each look moves a settling machine on one step, so tests need no timers.
    const seen = this.machines.filter((m) => m.provider === provider).map((m) => ({ ...m }))
    this.machines = this.machines
      .filter((m) => m.provider !== provider || m.state !== 'stopping')
      .map((m) =>
        m.provider === provider && m.state === 'starting'
          ? {
              ...m,
              state: 'running',
              detail: null,
              destination: `${provider === 'glows' ? 'root' : 'ubuntu'}@${m.name}.gpu.example`,
              web:
                provider === 'glows'
                  ? (this.published.get(m.id) ?? []).map((port) => ({
                      port,
                      url: `https://${m.name}-${port}.access.example`,
                    }))
                  : [],
            }
          : m,
      )
    return seen
  }

  async launch(request: GpuLaunch) {
    const options = [
      request.source ? `from ${request.source.kind} ${request.source.id}` : null,
      request.units > 1 ? `units ${request.units}` : null,
      request.extraId ? `extra ${request.extraId}` : null,
      request.runtime ? `runtime ${request.runtime}` : null,
      request.command ? `cmd ${JSON.stringify(request.command)}` : null,
      request.env.length > 0 ? `env ${request.env.map((v) => v.name).join(',')}` : null,
      request.httpPorts.length > 0 ? `ports ${request.httpPorts.join(',')}` : null,
    ].filter((o) => o !== null)
    this.calls.push(
      [`launch ${request.provider} ${request.offerId} ${request.region} ${request.name}`, ...options].join(
        ' · ',
      ),
    )
    this.check(request.provider)
    const offer = this.offered.find((o) => o.provider === request.provider && o.id === request.offerId)
    if (!offer) throw new Error(`Unknown machine type: ${request.offerId}`)
    if (!validGpuName(request.name)) throw new Error(`Not a machine name: ${request.name || '(empty)'}`)
    if (request.offerId.startsWith('fail') || !offer.regions.some((r) => r.id === request.region))
      throw new Error('Not enough capacity to fulfill launch request.')
    if (request.units < 1 || request.units > gpuMaxUnits(offer, request.region))
      throw new Error(`Only ${gpuMaxUnits(offer, request.region)} units are free in ${request.region}.`)
    if (request.extraId !== null && !offer.extras.some((e) => e.id === request.extraId))
      throw new Error(`Unknown extra resources: ${request.extraId}`)
    if (request.runtime !== null && !offer.runtimes.includes(request.runtime))
      throw new Error(
        `That machine does not run as a ${request.runtime === 'vm' ? 'virtual machine' : 'container'}.`,
      )
    const instance: GpuInstance = {
      provider: request.provider,
      id: `i-${String(this.next++).padStart(4, '0')}`,
      name: request.name,
      state: 'starting',
      gpu: offer.gpu,
      gpuCount: offer.gpuCount * request.units,
      region: request.region,
      priceCentsPerHour: gpuLaunchCents(offer, request),
      destination: null,
      detail: 'booting',
      createdAt: this.now(),
      web: [],
    }
    this.published.set(instance.id, request.httpPorts)
    this.machines.push(instance)
    return { ...instance }
  }

  async terminate(provider: GpuProvider, id: string) {
    this.calls.push(`terminate ${provider} ${id}`)
    this.check(provider)
    if (!this.machines.some((m) => m.provider === provider && m.id === id))
      throw new Error(`No such machine: ${id}`)
    this.machines = this.machines.map((m) =>
      m.provider === provider && m.id === id
        ? { ...m, state: 'stopping', detail: 'terminating', destination: null, web: [] }
        : m,
    )
  }

  /** A forward that opens at once onto an empty page; a destination with `fail` in it can't be reached. */
  async openDesktop(target: DesktopTarget): Promise<DesktopView> {
    this.calls.push(`desktop ${target.destination} ${target.port}${target.rented ? ' rented' : ''}`)
    if (target.destination.includes('fail'))
      throw new Error(`ssh: connect to host ${target.destination}: Connection timed out`)
    if (target.destination.includes('locked'))
      throw new Error(
        `the tunnel to ${target.destination} closed (exit status: 255): ${target.destination}: Permission denied (publickey,password). Astra signs in with your SSH keys and agent only: add your key (\`ssh-add\`) or set IdentityFile for ${target.destination} in ~/.ssh/config.`,
      )
    const id = `${target.destination}|${target.port}`
    this.desktops.add(id)
    return { id, url: 'about:blank', localPort: 0, ready: !target.destination.includes('slow') }
  }

  async closeDesktop(id: string) {
    this.calls.push(`close desktop ${id}`)
    this.desktops.delete(id)
  }

  async sshKey() {
    return this.key
  }

  async createSshKey() {
    this.calls.push('create ssh key')
    this.key ??= '~/.ssh/id_ed25519.pub'
    return this.key
  }
}
