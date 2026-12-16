/**
 * Where a device keeps its installed extensions: IndexedDB in the browser and the desktop webview (icon themes
 * run to megabytes, past what localStorage holds), memory in tests. Extensions are per device, like the theme.
 */

import { createStore, del, entries, set, type UseStore } from 'idb-keyval'
import { EXTENSION_RECORD_FORMAT, EXTENSION_RECORD_VERSION, type InstalledExtension } from './types'

export interface ExtensionStore {
  list(): Promise<InstalledExtension[]>
  put(ext: InstalledExtension): Promise<void>
  remove(id: string): Promise<void>
}

/** A stored record this client can use; a newer or damaged one is passed over. */
export function isInstalledExtension(v: unknown): v is InstalledExtension {
  if (!v || typeof v !== 'object') return false
  const r = v as Partial<InstalledExtension>
  return (
    r.format === EXTENSION_RECORD_FORMAT &&
    r.formatVersion === EXTENSION_RECORD_VERSION &&
    typeof r.id === 'string' &&
    Array.isArray(r.colorThemes) &&
    Array.isArray(r.iconThemes)
  )
}

const byName = (a: InstalledExtension, b: InstalledExtension) => a.displayName.localeCompare(b.displayName)

export function memoryExtensionStore(initial: InstalledExtension[] = []): ExtensionStore {
  const map = new Map(initial.map((e) => [e.id, e]))
  return {
    list: async () => [...map.values()].sort(byName),
    put: async (e) => void map.set(e.id, e),
    remove: async (id) => void map.delete(id),
  }
}

export function idbExtensionStore(): ExtensionStore {
  let store: UseStore | null = null
  const db = () => {
    store ??= createStore('astra-extensions', 'installed')
    return store
  }
  return {
    list: async () =>
      (await entries(db()))
        .map(([, v]) => v)
        .filter(isInstalledExtension)
        .sort(byName),
    put: (e) => set(e.id, e, db()),
    remove: (id) => del(id, db()),
  }
}

/** IndexedDB where it exists, memory otherwise (tests, very old webviews). */
export function defaultExtensionStore(): ExtensionStore {
  return typeof indexedDB === 'undefined' ? memoryExtensionStore() : idbExtensionStore()
}
