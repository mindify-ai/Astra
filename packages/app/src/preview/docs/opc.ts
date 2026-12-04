import { DocumentError } from './bytes'
import { all, attr, parseXml } from './xml'
import { type Archive, entry } from './zip'

/** One relationship of an Office package part: where an `r:id` points. */
export interface Rel {
  id: string
  /** The last segment of the relationship type URI (`image`, `slideLayout`, `hyperlink`). */
  type: string
  /** For internal targets, the part's path in the archive; for external ones, the URL as written. */
  target: string
  external: boolean
}

/** Resolves a relationship target against the part that holds it. */
export function resolvePart(base: string, target: string): string {
  if (target.startsWith('/')) return normalise(target.slice(1))
  const dir = base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) : ''
  return normalise(dir + target)
}

function normalise(path: string): string {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return out.join('/')
}

/** Where a part's relationships live: `word/document.xml` → `word/_rels/document.xml.rels`. */
export function relsPath(part: string): string {
  const slash = part.lastIndexOf('/')
  return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`
}

/** The relationships of a part ('' is the package itself). Missing files mean none. */
export function relsOf(archive: Archive, part: string): Rel[] {
  const data = entry(archive, relsPath(part))
  if (!data) return []
  const doc = parseXml(data, 'A relationships part')
  return all(doc, 'Relationship').map((r) => {
    const external = attr(r, 'TargetMode') === 'External'
    const target = attr(r, 'Target') ?? ''
    return {
      id: attr(r, 'Id') ?? '',
      type: (attr(r, 'Type') ?? '').split('/').pop() ?? '',
      target: external ? target : resolvePart(part, target),
      external,
    }
  })
}

/** The package's main part (`officeDocument`), or a readable error for a ZIP that isn't an Office file. */
export function mainPart(archive: Archive, what: string): string {
  const rel = relsOf(archive, '').find((r) => r.type === 'officeDocument')
  if (!rel || !entry(archive, rel.target)) {
    if (entry(archive, 'EncryptedPackage')) {
      throw new DocumentError(`This ${what} is password-protected. Remove the password to open it here.`)
    }
    throw new DocumentError(`This file isn't a ${what}: it has no main document part.`)
  }
  return rel.target
}

export function xmlPart(archive: Archive, path: string, what = path): Document | null {
  const data = entry(archive, path)
  return data ? parseXml(data, what) : null
}
