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
}

export const gpuProviderInfo: Record<GpuProvider, GpuProviderInfo> = {
  lambda: {
    name: 'Lambda',
    keyLabel: 'Lambda Cloud API key',
    keyUrl: 'https://cloud.lambda.com/api-keys',
    setup: 'Create an API key in the Lambda Cloud console and paste it here.',
  },
  gcp: {
    name: 'Google Cloud',
    keyLabel: null,
    keyUrl: 'https://cloud.google.com/sdk/docs/install',
    setup:
      'Astra runs your own gcloud command. Install it, then run gcloud auth login and gcloud config set project.',
  },
  glows: {
    name: 'Glows.AI',
    keyLabel: 'Glows.AI SDK token',
    keyUrl: 'https://platform.glows.ai/profile',
    setup:
      'Create an SDK token under Profile, Platform Setting, SDK Token and paste it here. Add your SSH public key to your Glows.AI account too: Astra signs in with your key, never a password.',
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
}

/** A machine you can rent. */
export interface GpuOffer {
  provider: GpuProvider
  /** Opaque: pass it back to `launch`. */
  id: string
  /** The GPU model, as the provider names it. */
  gpu: string
  gpuCount: number
  vcpus: number
  memoryGib: number
  /** Null when the provider does not say (Google Cloud: you choose the disk). */
  storageGib: number | null
  /** US cents an hour; null when the provider's API gives no price (Google Cloud). */
  priceCentsPerHour: number | null
  /** The image the machine boots, when the offer is tied to one (Glows.AI); null otherwise. */
  image: string | null
  /** Where it can be launched now. Empty: no capacity anywhere at the moment. */
  regions: GpuRegion[]
}

export interface GpuLaunch {
  provider: GpuProvider
  offerId: string
  region: string
  /** Lowercase letters, digits and hyphens (see `validGpuName`). */
  name: string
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
}

export interface GpuHost {
  /** Every provider, with whether Astra can use it now. */
  providers(): Promise<GpuProviderStatus[]>
  /** Saves a provider's key in this machine's keychain; an empty key forgets it. */
  setKey(provider: GpuKeyProvider, key: string): Promise<void>
  /** What the provider rents now, cheapest first. Rejects with the provider's message. */
  offers(provider: GpuProvider): Promise<GpuOffer[]>
  /** Your machines at the provider that are running or on the way up or down. */
  instances(provider: GpuProvider): Promise<GpuInstance[]>
  /** Rents a machine. It starts billing now; it is usually `starting` when this resolves. */
  launch(request: GpuLaunch): Promise<GpuInstance>
  /** Terminates a machine for good: its disk is deleted and billing stops. */
  terminate(provider: GpuProvider, id: string): Promise<void>
}

/** A name every provider accepts: 2 to 32 lowercase letters, digits and hyphens, starting with a letter. */
export function validGpuName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(name)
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
    offers: (provider) => invoke<GpuOffer[]>('gpu_offers', { provider }),
    instances: (provider) => invoke<GpuInstance[]>('gpu_instances', { provider }),
    launch: (request) => invoke<GpuInstance>('gpu_launch', { request }),
    terminate: (provider, id) => invoke<void>('gpu_terminate', { provider, id }),
  }
})()

const demoOffers: GpuOffer[] = [
  {
    provider: 'lambda',
    id: 'gpu_1x_a10',
    gpu: 'A10 (24 GB PCIe)',
    gpuCount: 1,
    vcpus: 30,
    memoryGib: 200,
    storageGib: 1400,
    priceCentsPerHour: 75,
    image: null,
    regions: [
      { id: 'us-west-1', name: 'California, USA' },
      { id: 'us-east-1', name: 'Virginia, USA' },
    ],
  },
  {
    provider: 'lambda',
    id: 'gpu_1x_h100_pcie',
    gpu: 'H100 (80 GB PCIe)',
    gpuCount: 1,
    vcpus: 26,
    memoryGib: 200,
    storageGib: 1024,
    priceCentsPerHour: 249,
    image: null,
    regions: [{ id: 'us-west-3', name: 'Utah, USA' }],
  },
  {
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
  },
  {
    provider: 'gcp',
    id: 'g2-standard-8',
    gpu: 'NVIDIA L4',
    gpuCount: 1,
    vcpus: 8,
    memoryGib: 32,
    storageGib: null,
    priceCentsPerHour: null,
    image: null,
    regions: [
      { id: 'us-central1-a', name: 'us-central1-a' },
      { id: 'asia-east1-a', name: 'asia-east1-a' },
    ],
  },
  {
    provider: 'glows',
    id: 'img-demo|NVIDIA GeForce RTX 4090',
    gpu: 'NVIDIA GeForce RTX 4090',
    gpuCount: 1,
    vcpus: 10,
    memoryGib: 42,
    storageGib: 100,
    priceCentsPerHour: 49,
    image: 'Ubuntu 22.04 CUDA 12.8',
    regions: [{ id: 'TW-03', name: 'TW-03' }],
  },
]

/**
 * Cloud GPUs for tests and the demo. Lambda starts ready, Google Cloud has no `gcloud`, and Glows.AI has no
 * key. A launched machine is `starting`, and `running` the next time `instances` is asked; a terminated one is
 * `stopping`, then gone. An offer whose id starts with `fail` cannot be launched.
 */
export class MockGpuHost implements GpuHost {
  /** Calls made, for assertions (key values are never recorded). */
  readonly calls: string[] = []
  private ready: Set<GpuProvider>
  private machines: GpuInstance[] = []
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

  async offers(provider: GpuProvider) {
    this.check(provider)
    return this.offered.filter((o) => o.provider === provider)
  }

  async instances(provider: GpuProvider) {
    this.check(provider)
    // Each look moves a settling machine on one step, so tests need no timers.
    const seen = this.machines.filter((m) => m.provider === provider).map((m) => ({ ...m }))
    this.machines = this.machines
      .filter((m) => m.provider !== provider || m.state !== 'stopping')
      .map((m) =>
        m.provider === provider && m.state === 'starting'
          ? { ...m, state: 'running', detail: null, destination: `ubuntu@${m.name}.gpu.example` }
          : m,
      )
    return seen
  }

  async launch(request: GpuLaunch) {
    this.calls.push(`launch ${request.provider} ${request.offerId} ${request.region} ${request.name}`)
    this.check(request.provider)
    const offer = this.offered.find((o) => o.provider === request.provider && o.id === request.offerId)
    if (!offer) throw new Error(`Unknown machine type: ${request.offerId}`)
    if (!validGpuName(request.name)) throw new Error(`Not a machine name: ${request.name || '(empty)'}`)
    if (request.offerId.startsWith('fail') || !offer.regions.some((r) => r.id === request.region))
      throw new Error('Not enough capacity to fulfill launch request.')
    const instance: GpuInstance = {
      provider: request.provider,
      id: `i-${String(this.next++).padStart(4, '0')}`,
      name: request.name,
      state: 'starting',
      gpu: offer.gpu,
      gpuCount: offer.gpuCount,
      region: request.region,
      priceCentsPerHour: offer.priceCentsPerHour,
      destination: null,
      detail: 'booting',
      createdAt: this.now(),
    }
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
        ? { ...m, state: 'stopping', detail: 'terminating', destination: null }
        : m,
    )
  }
}
