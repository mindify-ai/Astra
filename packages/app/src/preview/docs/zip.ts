import { unzipSync, type Zippable, zipSync } from 'fflate'
import { DocumentError } from './bytes'

/** A ZIP's files by name, in the archive's order. Office files, EPUB books and the like are ZIPs. */
export type Archive = Map<string, Uint8Array>

/** Refuse archives that unpack to more than this: a small file claiming gigabytes is a zip bomb. */
const MAX_UNPACKED = 256 * 1024 * 1024
const MAX_FILES = 20_000

export function readZip(bytes: Uint8Array, what = 'file'): Archive {
  let total = 0
  let count = 0
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes, {
      // fflate inflates into a buffer of the declared size, so the declared sizes bound the work.
      filter(file) {
        total += file.originalSize
        count += 1
        if (total > MAX_UNPACKED || count > MAX_FILES) {
          throw new DocumentError(`This ${what} unpacks to more than Astra opens (256 MB).`)
        }
        return true
      },
    })
  } catch (err) {
    if (err instanceof DocumentError) throw err
    throw new DocumentError(`This ${what} is damaged: it isn't a readable ZIP archive.`)
  }
  const out: Archive = new Map()
  for (const [name, data] of Object.entries(files)) {
    if (!name.endsWith('/')) out.set(name, data)
  }
  return out
}

/** Packs an archive. Names in `stored` are written uncompressed (an EPUB's `mimetype` must be). */
export function writeZip(archive: Archive, stored: readonly string[] = []): Uint8Array {
  const input: Zippable = {}
  for (const [name, data] of archive) {
    input[name] = stored.includes(name) ? [data, { level: 0 }] : [data, { level: 6 }]
  }
  return zipSync(input)
}

/** A file by name, ignoring case when the exact name is missing (some writers disagree with their own rels). */
export function entry(archive: Archive, name: string): Uint8Array | null {
  const exact = archive.get(name)
  if (exact) return exact
  const lower = name.toLowerCase()
  for (const [n, data] of archive) if (n.toLowerCase() === lower) return data
  return null
}
