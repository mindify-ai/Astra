/**
 * Turning a package into an installed extension: read `package.json`, check it, convert the contributions Astra
 * applies, and list the ones it does not. A package with nothing Astra can apply is refused.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { convertColorTheme, loadColorTheme, type UiTheme, variantId } from './colorTheme'
import { loadIconTheme } from './iconTheme'
import { parseJsonc } from './jsonc'
import {
  type ColorTheme,
  EXTENSION_PROTOCOL_VERSION,
  EXTENSION_RECORD_FORMAT,
  EXTENSION_RECORD_VERSION,
  ExtensionError,
  type ExtensionSource,
  type IconTheme,
  type InstalledExtension,
} from './types'
import { type ExtensionPackage, openVsix, readText, resolvePath } from './vsix'

/** `package.json`, the fields Astra reads. */
export interface ExtensionManifest {
  publisher: string
  name: string
  version: string
  displayName?: string
  description?: string
  engines?: { vscode?: string; astra?: string }
  main?: string
  browser?: string
  contributes?: Record<string, unknown>
}

/** Contribution points Astra applies; every other one is listed as skipped. */
export const APPLIED_CONTRIBUTIONS = ['themes', 'iconThemes'] as const

/** What the skipped list says about contributions people ask about. */
const SKIPPED: Record<string, string> = {
  grammars: 'Grammars (new languages) are not applied yet: files keep Astra’s highlighting.',
  languages: 'Language definitions are not applied yet.',
  snippets: 'Snippets are not applied yet.',
  productIconThemes: 'Product icon themes are not applied: Astra keeps its own interface icons.',
  commands: 'Commands need the extension’s code, which never runs in Astra.',
  keybindings: 'Key bindings are not applied.',
  configuration: 'Settings need the extension’s code, which never runs in Astra.',
}

const ID_PART = /^[a-z0-9][a-z0-9-_]*$/i

export function readManifest(pkg: ExtensionPackage): ExtensionManifest {
  let m: ExtensionManifest
  try {
    m = parseJsonc(readText(pkg, 'package.json') ?? '') as ExtensionManifest
  } catch {
    throw new ExtensionError('extension/package.json is not valid JSON.')
  }
  if (!m || typeof m !== 'object') throw new ExtensionError('extension/package.json is not a JSON object.')
  if (typeof m.publisher !== 'string' || !ID_PART.test(m.publisher))
    throw new ExtensionError('package.json has no valid "publisher".')
  if (typeof m.name !== 'string' || !ID_PART.test(m.name))
    throw new ExtensionError('package.json has no valid "name".')
  if (typeof m.version !== 'string' || !m.version) throw new ExtensionError('package.json has no "version".')
  const astra = m.engines?.astra
  if (typeof astra === 'string' && !allowsProtocol(astra))
    throw new ExtensionError(`This extension needs a newer Astra (engines.astra "${astra}").`)
  return m
}

/**
 * Whether an `engines.astra` range allows this protocol version. Ranges name the protocol's major version:
 * `*`, `1`, `^1.0.0`, `>=1`. A range whose lowest version is above ours is refused.
 */
export function allowsProtocol(range: string): boolean {
  const r = range.trim()
  if (r === '*' || r === '') return true
  const m = r.match(/^(\^|~|>=|>)?\s*v?(\d+)/)
  if (!m) return false
  const major = Number(m[2])
  if (m[1] === '>=' || m[1] === '>') return major <= EXTENSION_PROTOCOL_VERSION
  return major === EXTENSION_PROTOCOL_VERSION
}

const UI_THEMES = new Set<UiTheme>(['vs', 'vs-dark', 'hc-black', 'hc-light'])

/** Reads a package and converts what Astra applies. Throws `ExtensionError` with a readable message. */
export function readExtension(
  bytes: Uint8Array,
  source: ExtensionSource,
  now: () => Date = () => new Date(),
): InstalledExtension {
  const pkg = openVsix(bytes)
  const m = readManifest(pkg)
  const id = `${m.publisher}.${m.name}`.toLowerCase()
  const c = m.contributes && typeof m.contributes === 'object' ? m.contributes : {}
  const skipped: string[] = []

  const colorThemes: ColorTheme[] = []
  const ids = new Set<string>()
  for (const t of Array.isArray(c.themes) ? c.themes : []) {
    const entry = t as { label?: unknown; id?: unknown; uiTheme?: unknown; path?: unknown }
    const label =
      typeof entry.label === 'string' ? entry.label : typeof entry.id === 'string' ? entry.id : null
    const path = typeof entry.path === 'string' ? resolvePath('package.json', entry.path) : null
    const uiTheme = UI_THEMES.has(entry.uiTheme as UiTheme) ? (entry.uiTheme as UiTheme) : null
    if (!label || !path || !uiTheme) {
      skipped.push(`A color theme entry without a label, path or uiTheme was left out.`)
      continue
    }
    let vid = variantId(id, label)
    for (let n = 2; ids.has(vid); n++) vid = `${variantId(id, label).slice(0, 76)}-${n}`
    ids.add(vid)
    colorThemes.push(convertColorTheme(loadColorTheme(pkg, path), { id: vid, label, uiTheme }))
  }

  const iconThemes: IconTheme[] = []
  for (const t of Array.isArray(c.iconThemes) ? c.iconThemes : []) {
    const entry = t as { id?: unknown; label?: unknown; path?: unknown }
    const themeId = typeof entry.id === 'string' ? entry.id : null
    const path = typeof entry.path === 'string' ? resolvePath('package.json', entry.path) : null
    if (!themeId || !path) {
      skipped.push('A file icon theme entry without an id or path was left out.')
      continue
    }
    const label = typeof entry.label === 'string' ? entry.label : themeId
    iconThemes.push(loadIconTheme(pkg, path, { id: `${id}/${themeId}`, label }))
  }

  for (const key of Object.keys(c)) {
    if ((APPLIED_CONTRIBUTIONS as readonly string[]).includes(key)) continue
    skipped.push(SKIPPED[key] ?? `“${key}” is not applied.`)
  }
  if (typeof m.main === 'string' || typeof m.browser === 'string')
    skipped.unshift(
      'The extension also has code. Astra applies only its themes and icons; the code never runs.',
    )

  if (!colorThemes.length && !iconThemes.length)
    throw new ExtensionError(
      'Nothing here Astra can apply: the extension adds no color theme or file icon theme.',
    )

  return {
    format: EXTENSION_RECORD_FORMAT,
    formatVersion: EXTENSION_RECORD_VERSION,
    id,
    publisher: m.publisher,
    name: m.name,
    displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : m.name,
    description: typeof m.description === 'string' ? m.description : '',
    version: m.version,
    source,
    sha256: bytesToHex(sha256(bytes)),
    installedAt: now().toISOString(),
    colorThemes,
    iconThemes,
    skipped: [...new Set(skipped)],
  }
}
