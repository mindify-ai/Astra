/**
 * Extension registries: any server that speaks the read-only part of the Open VSX API (docs/EXTENSIONS.md
 * "Registry"). open-vsx.org is the default; an organisation can run its own. The Visual Studio Marketplace is
 * not used: its terms allow only Microsoft's products to download from it.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { ExtensionError } from './types'
import { MAX_PACKAGE_BYTES } from './vsix'

export const DEFAULT_REGISTRY = 'https://open-vsx.org'

export interface RegistryExtension {
  /** `namespace.name`, as the registry spells it. */
  id: string
  namespace: string
  name: string
  version: string
  displayName: string
  description: string
  /** Absolute https URL, or null. */
  iconUrl: string | null
  downloadUrl: string
  sha256Url: string | null
  downloadCount: number
  /** The registry vouches for the publisher's ownership of the namespace. */
  verified: boolean
}

export interface RegistrySearch {
  query: string
  /** Open VSX category, e.g. `Themes`. */
  category?: string
  size?: number
  offset?: number
}

export interface ExtensionRegistry {
  readonly url: string
  search(q: RegistrySearch): Promise<RegistryExtension[]>
  /** One extension, latest version unless `version` is given. */
  get(id: string, version?: string): Promise<RegistryExtension>
  /** The package's bytes, checked against the registry's published SHA-256 when it has one. */
  download(ext: RegistryExtension): Promise<Uint8Array>
}

/** `publisher.name`, the id format of VS Code and Open VSX. */
export const EXTENSION_ID = /^([a-z0-9][a-z0-9-_]*)\.([a-z0-9][a-z0-9-_]*)$/i

export function parseExtensionId(id: string): { namespace: string; name: string } | null {
  const m = id.trim().match(EXTENSION_ID)
  return m ? { namespace: m[1] as string, name: m[2] as string } : null
}

/** A registry address: https only, no credentials, no query; trailing slashes dropped. */
export function normalizeRegistryUrl(raw: string): string | null {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return null
  if (u.username || u.password || u.search || u.hash) return null
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
}

type Fetch = typeof fetch

const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== 'string') return null
  try {
    const u = new URL(v)
    return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? u.href : null
  } catch {
    return null
  }
}

function toExtension(raw: unknown): RegistryExtension | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const files = (r.files && typeof r.files === 'object' ? r.files : {}) as Record<string, unknown>
  const namespace = typeof r.namespace === 'string' ? r.namespace : null
  const name = typeof r.name === 'string' ? r.name : null
  const downloadUrl = httpsUrl(files.download)
  if (!namespace || !name || !downloadUrl || typeof r.version !== 'string') return null
  return {
    id: `${namespace}.${name}`,
    namespace,
    name,
    version: r.version,
    displayName: typeof r.displayName === 'string' && r.displayName ? r.displayName : name,
    description: typeof r.description === 'string' ? r.description : '',
    iconUrl: httpsUrl(files.icon),
    downloadUrl,
    sha256Url: httpsUrl(files.sha256),
    downloadCount: typeof r.downloadCount === 'number' ? r.downloadCount : 0,
    verified: r.verified === true,
  }
}

export class OpenVsxRegistry implements ExtensionRegistry {
  readonly url: string
  private readonly fetch: Fetch

  constructor(url: string = DEFAULT_REGISTRY, fetchFn: Fetch = (...a) => globalThis.fetch(...a)) {
    const u = normalizeRegistryUrl(url)
    if (!u) throw new ExtensionError(`${url} is not an https registry address.`)
    this.url = u
    this.fetch = fetchFn
  }

  private async json(path: string): Promise<unknown> {
    let res: Response
    try {
      res = await this.fetch(`${this.url}/api/${path}`, { headers: { accept: 'application/json' } })
    } catch {
      throw new ExtensionError(
        `Could not reach ${new URL(this.url).host}. Check the connection and try again.`,
      )
    }
    if (res.status === 404) throw new ExtensionError('The registry has no such extension.')
    if (!res.ok) throw new ExtensionError(`The registry answered ${res.status}.`)
    try {
      return await res.json()
    } catch {
      throw new ExtensionError('The registry sent an answer Astra could not read.')
    }
  }

  async search(q: RegistrySearch): Promise<RegistryExtension[]> {
    const p = new URLSearchParams({
      query: q.query,
      size: String(Math.min(Math.max(q.size ?? 20, 1), 50)),
      offset: String(Math.max(q.offset ?? 0, 0)),
      sortBy: 'relevance',
      sortOrder: 'desc',
    })
    if (q.category) p.set('category', q.category)
    const body = (await this.json(`-/search?${p}`)) as { extensions?: unknown }
    return (Array.isArray(body.extensions) ? body.extensions : [])
      .map(toExtension)
      .filter((e): e is RegistryExtension => !!e)
  }

  async get(id: string, version?: string): Promise<RegistryExtension> {
    const parsed = parseExtensionId(id)
    if (!parsed) throw new ExtensionError(`“${id}” is not an extension id (publisher.name).`)
    const path = [parsed.namespace, parsed.name, ...(version ? [version] : [])]
      .map(encodeURIComponent)
      .join('/')
    const ext = toExtension(await this.json(path))
    if (!ext) throw new ExtensionError('The registry sent an extension Astra could not read.')
    return ext
  }

  async download(ext: RegistryExtension): Promise<Uint8Array> {
    const bytes = await this.bytes(ext.downloadUrl, MAX_PACKAGE_BYTES)
    if (ext.sha256Url) {
      // A check against damage in transit and on the CDN. It comes from the same registry over the same TLS, so
      // it does not prove who published the package (docs/EXTENSIONS.md "Trust").
      const published = new TextDecoder()
        .decode(await this.bytes(ext.sha256Url, 1024))
        .trim()
        .split(/\s+/)[0]
        ?.toLowerCase()
      if (!published || !/^[0-9a-f]{64}$/.test(published))
        throw new ExtensionError('The registry’s checksum for this package could not be read.')
      if (bytesToHex(sha256(bytes)) !== published)
        throw new ExtensionError('The package does not match the registry’s checksum. It was not installed.')
    }
    return bytes
  }

  private async bytes(url: string, limit: number): Promise<Uint8Array> {
    let res: Response
    try {
      res = await this.fetch(url)
    } catch {
      throw new ExtensionError('The download failed. Check the connection and try again.')
    }
    if (!res.ok) throw new ExtensionError(`The download failed (${res.status}).`)
    const length = Number(res.headers.get('content-length') ?? 0)
    if (length > limit) throw new ExtensionError('The package is larger than Astra installs.')
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.length > limit) throw new ExtensionError('The package is larger than Astra installs.')
    return buf
  }
}
