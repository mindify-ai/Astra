import {
  DEFAULT_GPU_QUERY,
  type DesktopTarget,
  type DesktopView,
  GPU_PROVIDERS,
  type GpuHost,
  type GpuImage,
  type GpuInstance,
  type GpuInstanceState,
  type GpuKeyProvider,
  type GpuLaunch,
  type GpuOffer,
  type GpuOfferQuery,
  type GpuProvider,
  type GpuProviderState,
  type GpuProviderStatus,
  gpuSettling,
} from '@astra/client'
import type { Tone } from '@astra/ui'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

/** How each machine state reads: a tone and a word (status is always a dot and a word). */
export const gpuStateLabel: Record<GpuInstanceState, { tone: Tone; label: string }> = {
  starting: { tone: 'working', label: 'Starting' },
  running: { tone: 'success', label: 'Running' },
  stopping: { tone: 'working', label: 'Terminating' },
  stopped: { tone: 'idle', label: 'Stopped' },
  error: { tone: 'danger', label: 'Error' },
}

export const gpuProviderStateLabel: Record<GpuProviderState, { tone: Tone; label: string }> = {
  ready: { tone: 'success', label: 'Ready' },
  needsKey: { tone: 'idle', label: 'No key' },
  needsCli: { tone: 'needsYou', label: 'Needs gcloud' },
}

export type Load<T> =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; value: T }
  | { kind: 'error'; message: string }

const IDLE: Load<never> = { kind: 'idle' }
const message = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

/** Cloud GPUs, shared by the GPU screen, the Robotics screen and the palette. */
export interface GpuApi {
  providers: Load<GpuProviderStatus[]>
  offers: Readonly<Partial<Record<GpuProvider, Load<GpuOffer[]>>>>
  /** What each provider's offers were last listed for (kind and image). */
  queries: Readonly<Partial<Record<GpuProvider, GpuOfferQuery>>>
  images: Readonly<Partial<Record<GpuProvider, Load<GpuImage[]>>>>
  instances: Readonly<Partial<Record<GpuProvider, Load<GpuInstance[]>>>>
  /** Loads the providers, and the machines at each one that is ready, the first time a screen asks. */
  activate: () => void
  refresh: () => Promise<void>
  /** Lists offers for `query`, or for the provider's last query. A newer call wins over an older one. */
  loadOffers: (provider: GpuProvider, query?: GpuOfferQuery) => Promise<void>
  loadImages: (provider: GpuProvider) => Promise<void>
  /** Adds an image by registry link and puts it first in the list. Rejects with the provider's message. */
  addImage: (provider: GpuProvider, link: string) => Promise<GpuImage>
  /** Deletes an image you added. Rejects with the provider's message. */
  removeImage: (provider: GpuProvider, id: string) => Promise<void>
  /** Saves (or, with an empty key, forgets) a provider's key, then reloads. Rejects with the shell's message. */
  setKey: (provider: GpuKeyProvider, key: string) => Promise<void>
  /** Rents a machine and adds it to the list. Rejects with the provider's message. */
  launch: (request: GpuLaunch) => Promise<GpuInstance>
  /** Terminates a machine. Rejects with the provider's message. */
  terminate: (provider: GpuProvider, id: string) => Promise<void>
  /** Opens (or reuses) an SSH port forward to a machine's streamed desktop. Rejects with ssh's message. */
  openDesktop: (target: DesktopTarget) => Promise<DesktopView>
  /** Closes a forward `openDesktop` opened. */
  closeDesktop: (id: string) => Promise<void>
  /**
   * Where this computer's SSH public key is, or null when it has none: then a rented machine cannot be signed
   * in to, and the screens offer to create one.
   */
  sshKey: Load<string | null>
  /** Creates an SSH key when this computer has none. Rejects with the shell's message. */
  createSshKey: () => Promise<void>
}

const GpuContext = createContext<GpuApi | null>(null)

/** Cloud GPUs, or null when this host cannot rent them (the web app, phones). */
export const useGpu = () => useContext(GpuContext)

export const offersOf = (api: GpuApi, p: GpuProvider): Load<GpuOffer[]> => api.offers[p] ?? IDLE
export const imagesOf = (api: GpuApi, p: GpuProvider): Load<GpuImage[]> => api.images[p] ?? IDLE
export const queryOf = (api: GpuApi, p: GpuProvider): GpuOfferQuery => api.queries[p] ?? DEFAULT_GPU_QUERY
export const instancesOf = (api: GpuApi, p: GpuProvider): Load<GpuInstance[]> => api.instances[p] ?? IDLE

/** Every machine heard of so far, across providers. */
export function allInstances(api: GpuApi): GpuInstance[] {
  return GPU_PROVIDERS.flatMap((p) => {
    const load = instancesOf(api, p)
    return load.kind === 'ready' ? load.value : []
  })
}

/** How often machines that are starting or terminating are asked about again. */
const POLL_MS = 5000

export function GpuProviderContext({
  gpu,
  pollMs = POLL_MS,
  children,
}: {
  gpu: GpuHost | undefined
  pollMs?: number
  children: ReactNode
}) {
  const [providers, setProviders] = useState<Load<GpuProviderStatus[]>>(IDLE)
  const [offers, setOffers] = useState<Partial<Record<GpuProvider, Load<GpuOffer[]>>>>({})
  const [queries, setQueries] = useState<Partial<Record<GpuProvider, GpuOfferQuery>>>({})
  const [images, setImages] = useState<Partial<Record<GpuProvider, Load<GpuImage[]>>>>({})
  /** The latest offers request per provider: an older answer that arrives late is dropped. */
  const offerSeq = useRef<Partial<Record<GpuProvider, number>>>({})
  const queriesRef = useRef(queries)
  queriesRef.current = queries
  const [instances, setInstances] = useState<Partial<Record<GpuProvider, Load<GpuInstance[]>>>>({})
  const [sshKey, setSshKey] = useState<Load<string | null>>(IDLE)
  /** The host the lists were loaded for; a different one (tests, a restart) loads again. */
  const activeFor = useRef<GpuHost | null>(null)

  const loadInstances = useCallback(
    async (provider: GpuProvider, quiet = false) => {
      if (!gpu) return
      if (!quiet) setInstances((m) => ({ ...m, [provider]: { kind: 'loading' } }))
      try {
        const value = await gpu.instances(provider)
        setInstances((m) => ({ ...m, [provider]: { kind: 'ready', value } }))
      } catch (e) {
        // A failed poll keeps the last list: the machines are still there, and still billed.
        setInstances((m) =>
          quiet && m[provider]?.kind === 'ready'
            ? m
            : {
                ...m,
                [provider]: { kind: 'error', message: message(e, 'Could not list your machines.') },
              },
        )
      }
    },
    [gpu],
  )

  const refresh = useCallback(async () => {
    if (!gpu) return
    // Not knowing whether there is a key is not worth an error of its own: the notice just stays away.
    void gpu.sshKey().then(
      (value) => setSshKey({ kind: 'ready', value }),
      () => setSshKey(IDLE),
    )
    try {
      const value = await gpu.providers()
      setProviders({ kind: 'ready', value })
      const ready = value.filter((p) => p.state === 'ready').map((p) => p.provider)
      setInstances((m) => Object.fromEntries(ready.map((p) => [p, m[p] ?? { kind: 'loading' }])))
      setOffers((m) => Object.fromEntries(ready.filter((p) => m[p]).map((p) => [p, m[p]])))
      await Promise.all(ready.map((p) => loadInstances(p, true)))
    } catch (e) {
      setProviders({ kind: 'error', message: message(e, 'Astra could not check your GPU providers.') })
    }
  }, [gpu, loadInstances])

  const activate = useCallback(() => {
    if (!gpu || activeFor.current === gpu) return
    activeFor.current = gpu
    setProviders({ kind: 'loading' })
    setOffers({})
    setQueries({})
    setImages({})
    setInstances({})
    setSshKey(IDLE)
    void refresh()
  }, [gpu, refresh])

  // Machines on their way up or down change on their own: keep asking until they settle.
  const settling = useMemo(
    () =>
      GPU_PROVIDERS.filter((p) => {
        const load = instances[p]
        return load?.kind === 'ready' && load.value.some((i) => gpuSettling(i.state))
      }),
    [instances],
  )
  const settlingKey = settling.join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settlingKey` stands for `settling`
  useEffect(() => {
    if (settling.length === 0) return
    const timer = setInterval(() => {
      for (const p of settling) void loadInstances(p, true)
    }, pollMs)
    return () => clearInterval(timer)
  }, [settlingKey, loadInstances, pollMs])

  const loadOffers = useCallback(
    async (provider: GpuProvider, query?: GpuOfferQuery) => {
      if (!gpu) return
      const q = query ?? queriesRef.current[provider] ?? DEFAULT_GPU_QUERY
      const seq = (offerSeq.current[provider] ?? 0) + 1
      offerSeq.current[provider] = seq
      setQueries((m) => ({ ...m, [provider]: q }))
      setOffers((m) => ({ ...m, [provider]: { kind: 'loading' } }))
      const settle = (load: Load<GpuOffer[]>) => {
        if (offerSeq.current[provider] === seq) setOffers((m) => ({ ...m, [provider]: load }))
      }
      try {
        settle({ kind: 'ready', value: await gpu.offers(provider, q) })
      } catch (e) {
        settle({ kind: 'error', message: message(e, 'Could not list machines to rent.') })
      }
    },
    [gpu],
  )

  const loadImages = useCallback(
    async (provider: GpuProvider) => {
      if (!gpu) return
      setImages((m) => ({ ...m, [provider]: { kind: 'loading' } }))
      try {
        const value = await gpu.images(provider)
        setImages((m) => ({ ...m, [provider]: { kind: 'ready', value } }))
      } catch (e) {
        setImages((m) => ({
          ...m,
          [provider]: { kind: 'error', message: message(e, 'Could not list images.') },
        }))
      }
    },
    [gpu],
  )

  const api = useMemo<GpuApi | null>(() => {
    if (!gpu) return null
    return {
      providers,
      offers,
      queries,
      images,
      instances,
      activate,
      refresh,
      loadOffers,
      loadImages,
      addImage: async (provider, link) => {
        const image = await gpu.addImage(provider, link)
        setImages((m) => {
          const prev = m[provider]
          const list = prev?.kind === 'ready' ? prev.value.filter((i) => i.id !== image.id) : []
          return { ...m, [provider]: { kind: 'ready', value: [image, ...list] } }
        })
        return image
      },
      removeImage: async (provider, id) => {
        await gpu.removeImage(provider, id)
        setImages((m) => {
          const prev = m[provider]
          if (prev?.kind !== 'ready') return m
          return { ...m, [provider]: { kind: 'ready', value: prev.value.filter((i) => i.id !== id) } }
        })
      },
      setKey: async (provider, key) => {
        await gpu.setKey(provider, key)
        await refresh()
      },
      launch: async (request) => {
        const instance = await gpu.launch(request)
        setInstances((m) => {
          const prev = m[request.provider]
          const list = prev?.kind === 'ready' ? prev.value.filter((i) => i.id !== instance.id) : []
          return { ...m, [request.provider]: { kind: 'ready', value: [...list, instance] } }
        })
        return instance
      },
      openDesktop: (target) => gpu.openDesktop(target),
      closeDesktop: (id) => gpu.closeDesktop(id),
      sshKey,
      createSshKey: async () => {
        const value = await gpu.createSshKey()
        setSshKey({ kind: 'ready', value })
      },
      terminate: async (provider, id) => {
        await gpu.terminate(provider, id)
        setInstances((m) => {
          const prev = m[provider]
          if (prev?.kind !== 'ready') return m
          return {
            ...m,
            [provider]: {
              kind: 'ready',
              value: prev.value.map((i) =>
                i.id === id ? { ...i, state: 'stopping' as const, destination: null } : i,
              ),
            },
          }
        })
      },
    }
  }, [gpu, providers, offers, queries, images, instances, sshKey, activate, refresh, loadOffers, loadImages])

  return <GpuContext.Provider value={api}>{children}</GpuContext.Provider>
}
