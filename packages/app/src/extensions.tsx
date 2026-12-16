// Installed extensions on this device (docs/EXTENSIONS.md): their color themes drawn as theme variants, their
// icon themes drawn by `FileIcon`, and installing and removing them.

import {
  type ColorTheme,
  colorThemesCss,
  defaultExtensionStore,
  ExtensionError,
  type ExtensionRegistry,
  type ExtensionStore,
  type IconTheme,
  type InstalledExtension,
  iconFor,
  isInstalledExtension,
  normalizeRegistryUrl,
  OpenVsxRegistry,
  readExtension,
} from '@astra/client'
import { type FileIconSource, FileIconSourceContext } from '@astra/ui'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react'
import { defaultThemeVariants, readStored, writeStored } from './preferences'

export interface ExtensionsConfig {
  /** Where installed extensions are kept; IndexedDB by default. */
  store?: ExtensionStore
  /** The registry to search and install from; open-vsx.org (or the one saved in this device's preferences). */
  registry?: ExtensionRegistry
}

export type InstalledColorTheme = ColorTheme & { extensionId: string }
export type InstalledIconTheme = IconTheme & { extensionId: string }

export interface ExtensionsState {
  /** False until the installed list has been read from the device. */
  ready: boolean
  installed: InstalledExtension[]
  colorThemes: InstalledColorTheme[]
  iconThemes: InstalledIconTheme[]
  registry: ExtensionRegistry
  /** Sets the registry address (https); null restores open-vsx.org. Returns a sentence when it is refused. */
  setRegistryUrl: (url: string | null) => string | null
  installFile: (file: { name: string; bytes: Uint8Array }) => Promise<InstalledExtension>
  installFromRegistry: (id: string, version?: string) => Promise<InstalledExtension>
  remove: (id: string) => Promise<void>
}

const ExtensionsContext = createContext<ExtensionsState | null>(null)

export function useExtensions(): ExtensionsState {
  const e = useContext(ExtensionsContext)
  if (!e) throw new Error('useExtensions outside <AstraProvider>')
  return e
}

const THEMES_KEY = 'astra.extensionThemes'
const REGISTRY_KEY = 'astra.extensionRegistry'
const STYLE_ID = 'astra-extension-themes'

/**
 * The color themes from the last run, so the chosen theme draws on the first frame instead of after the store
 * is read. Regenerated through `colorThemesCss`, which writes only validated values.
 */
function cachedThemes(): InstalledColorTheme[] {
  try {
    const raw = JSON.parse(readStored(THEMES_KEY) ?? '[]')
    return Array.isArray(raw) ? (raw as InstalledColorTheme[]) : []
  } catch {
    return []
  }
}

function useThemeStyleSheet(themes: readonly ColorTheme[]) {
  const css = useMemo(() => colorThemesCss(themes), [themes])
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null
    if (!el) {
      el = document.createElement('style')
      el.id = STYLE_ID
      document.head.append(el)
    }
    el.textContent = css
  }, [css])
}

const drawnTheme = (): 'dark' | 'light' =>
  typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'

/** `dark` or `light`, as drawn now (follows the OS while the theme is `system`). */
function useDrawnTheme(): 'dark' | 'light' {
  const [drawn, setDrawn] = useState(drawnTheme)
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return
    const o = new MutationObserver(() => setDrawn(drawnTheme()))
    o.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => o.disconnect()
  }, [])
  return drawn
}

export function ExtensionsProvider({
  config,
  iconTheme,
  setIconTheme,
  themeVariants,
  setThemeVariants,
  children,
}: {
  config: ExtensionsConfig
  iconTheme: string | null
  setIconTheme: (id: string | null) => void
  themeVariants: { dark: string; light: string }
  setThemeVariants: (v: { dark: string; light: string }) => void
  children: ReactNode
}) {
  const store = useMemo(() => config.store ?? defaultExtensionStore(), [config.store])
  const [registryUrl, setRegistryUrlState] = useState(() => readStored(REGISTRY_KEY))
  const registry = useMemo(() => {
    if (config.registry) return config.registry
    const url = registryUrl ? normalizeRegistryUrl(registryUrl) : null
    return new OpenVsxRegistry(url ?? undefined)
  }, [config.registry, registryUrl])
  const setRegistryUrl = useCallback((url: string | null) => {
    if (url === null || !url.trim()) {
      setRegistryUrlState(null)
      writeStored(REGISTRY_KEY, '')
      return null
    }
    const normal = normalizeRegistryUrl(url)
    if (!normal) return 'Use an https address with no user name, query or fragment.'
    setRegistryUrlState(normal)
    writeStored(REGISTRY_KEY, normal)
    return null
  }, [])

  const [ready, setReady] = useState(false)
  const [installed, setInstalled] = useState<InstalledExtension[]>([])
  const refresh = useCallback(async () => {
    const list = await store.list()
    setInstalled(list.filter(isInstalledExtension))
    setReady(true)
  }, [store])
  useEffect(() => {
    refresh().catch(() => setReady(true))
  }, [refresh])

  const colorThemes = useMemo<InstalledColorTheme[]>(
    () =>
      ready
        ? installed.flatMap((e) => e.colorThemes.map((t) => ({ ...t, extensionId: e.id })))
        : cachedThemes(),
    [installed, ready],
  )
  const iconThemes = useMemo<InstalledIconTheme[]>(
    () => installed.flatMap((e) => e.iconThemes.map((t) => ({ ...t, extensionId: e.id }))),
    [installed],
  )
  useEffect(() => {
    if (ready) writeStored(THEMES_KEY, JSON.stringify(colorThemes))
  }, [ready, colorThemes])
  useThemeStyleSheet(colorThemes)

  const keep = useCallback(
    async (ext: InstalledExtension) => {
      await store.put(ext)
      await refresh()
      return ext
    },
    [store, refresh],
  )

  const installFile = useCallback(
    (file: { name: string; bytes: Uint8Array }) =>
      keep(readExtension(file.bytes, { kind: 'file', fileName: file.name })),
    [keep],
  )

  const installFromRegistry = useCallback(
    async (id: string, version?: string) => {
      const found = await registry.get(id, version)
      const bytes = await registry.download(found)
      const ext = readExtension(bytes, { kind: 'registry', registry: registry.url })
      if (ext.id !== found.id.toLowerCase())
        throw new ExtensionError(`The registry sent ${ext.id} instead of ${found.id}. It was not installed.`)
      return keep(ext)
    },
    [registry, keep],
  )

  const remove = useCallback(
    async (id: string) => {
      const ext = installed.find((e) => e.id === id)
      await store.remove(id)
      // What was in use goes back to Astra's own look.
      if (ext) {
        const gone = new Set(ext.colorThemes.map((t) => t.id))
        if (gone.has(themeVariants.dark) || gone.has(themeVariants.light))
          setThemeVariants({
            dark: gone.has(themeVariants.dark) ? defaultThemeVariants.dark : themeVariants.dark,
            light: gone.has(themeVariants.light) ? defaultThemeVariants.light : themeVariants.light,
          })
        if (iconTheme && ext.iconThemes.some((t) => t.id === iconTheme)) setIconTheme(null)
      }
      await refresh()
    },
    [installed, store, refresh, themeVariants, setThemeVariants, iconTheme, setIconTheme],
  )

  const drawn = useDrawnTheme()
  const active = iconThemes.find((t) => t.id === iconTheme) ?? null
  const iconSource = useMemo<FileIconSource | null>(
    () => (active ? (name, o) => iconFor(active, name, { ...o, light: drawn === 'light' }) : null),
    [active, drawn],
  )

  const value = useMemo<ExtensionsState>(
    () => ({
      ready,
      installed,
      colorThemes,
      iconThemes,
      registry,
      setRegistryUrl,
      installFile,
      installFromRegistry,
      remove,
    }),
    [
      ready,
      installed,
      colorThemes,
      iconThemes,
      registry,
      setRegistryUrl,
      installFile,
      installFromRegistry,
      remove,
    ],
  )

  return (
    <ExtensionsContext.Provider value={value}>
      <FileIconSourceContext.Provider value={iconSource}>{children}</FileIconSourceContext.Provider>
    </ExtensionsContext.Provider>
  )
}
