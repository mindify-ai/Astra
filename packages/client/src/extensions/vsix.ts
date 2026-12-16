/**
 * Reading a VSIX: a zip with `extension.vsixmanifest`, `[Content_Types].xml` and the extension's files under
 * `extension/`. Only the files Astra can use are inflated (JSON, SVG and PNG under `extension/`), within fixed
 * limits, and paths are resolved inside `extension/` so a file cannot reach outside it.
 */

import { unzipSync } from 'fflate'
import { ExtensionError } from './types'

/** The largest package Astra opens, compressed. */
export const MAX_PACKAGE_BYTES = 32 * 1024 * 1024
/** The most Astra inflates from one package. */
export const MAX_UNPACKED_BYTES = 64 * 1024 * 1024
const MAX_FILES = 20_000
const ROOT = 'extension/'
const WANTED = /\.(json|jsonc|svg|png)$/i

export interface ExtensionPackage {
  /** Files under `extension/`, by their path inside it (`package.json`, `themes/dark.json`). */
  files: Map<string, Uint8Array>
}

export function openVsix(bytes: Uint8Array): ExtensionPackage {
  if (bytes.length > MAX_PACKAGE_BYTES)
    throw new ExtensionError(`The package is larger than ${MAX_PACKAGE_BYTES / 1024 / 1024} MB.`)
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b)
    throw new ExtensionError('This is not a .vsix package (not a zip).')
  let count = 0
  let unpacked = 0
  let tooBig = false
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(bytes, {
      filter: (f) => {
        count++
        if (!f.name.startsWith(ROOT) || !WANTED.test(f.name)) return false
        unpacked += f.originalSize
        if (count > MAX_FILES || unpacked > MAX_UNPACKED_BYTES) tooBig = true
        return !tooBig
      },
    })
  } catch {
    throw new ExtensionError('The package could not be read: the zip is damaged.')
  }
  if (tooBig) throw new ExtensionError('The package unpacks to more than Astra opens.')
  const files = new Map<string, Uint8Array>()
  for (const [name, data] of Object.entries(entries)) {
    const path = normalizePath(name.slice(ROOT.length))
    if (path) files.set(path, data)
  }
  if (!files.has('package.json')) throw new ExtensionError('The package has no extension/package.json.')
  return { files }
}

/**
 * A path inside the extension, relative to the file `from` (or the root): `./`, `../` and `\` resolved, and
 * null when it would leave the extension or is absolute.
 */
export function resolvePath(from: string, relative: string): string | null {
  if (/^([a-z]+:|\/)/i.test(relative)) return null
  const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : ''
  return normalizePath(dir ? `${dir}/${relative}` : relative)
}

function normalizePath(path: string): string | null {
  const out: string[] = []
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (!out.length) return null
      out.pop()
    } else out.push(part)
  }
  return out.length ? out.join('/') : null
}

const decoder = new TextDecoder()

export function readText(pkg: ExtensionPackage, path: string): string | null {
  const data = pkg.files.get(path)
  return data ? decoder.decode(data) : null
}
