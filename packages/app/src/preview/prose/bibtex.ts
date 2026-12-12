/**
 * BibTeX, read for the LaTeX preview: the entries of a `.bib` file with their fields as written (still
 * LaTeX), `@string` abbreviations applied and `#` concatenation done. Nothing here formats a reference.
 */

export interface BibEntry {
  /** The entry type in lower case: `article`, `inproceedings`, … */
  type: string
  key: string
  /** Field names in lower case; values without their outer braces or quotes. */
  fields: Record<string, string>
}

/** Month abbreviations every BibTeX style defines. */
const MONTHS: Record<string, string> = {
  jan: 'January',
  feb: 'February',
  mar: 'March',
  apr: 'April',
  may: 'May',
  jun: 'June',
  jul: 'July',
  aug: 'August',
  sep: 'September',
  oct: 'October',
  nov: 'November',
  dec: 'December',
}

/** The entries of a `.bib` file, in file order. Malformed entries are skipped; later duplicates lose. */
export function parseBibtex(source: string): BibEntry[] {
  const entries: BibEntry[] = []
  const seen = new Set<string>()
  const strings: Record<string, string> = { ...MONTHS }
  let at = 0
  const n = source.length

  const skipSpace = () => {
    while (at < n) {
      const c = source[at] as string
      if (c === '%') while (at < n && source[at] !== '\n') at++
      else if (/\s/.test(c)) at++
      else break
    }
  }
  /** A `{…}` value from its opening brace: the text between the braces. */
  const braced = (): string | null => {
    let depth = 0
    const from = at + 1
    for (; at < n; at++) {
      const c = source[at]
      if (c === '\\') at++
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) return source.slice(from, at++)
    }
    return null
  }
  const quoted = (): string | null => {
    let depth = 0
    const from = ++at
    for (; at < n; at++) {
      const c = source[at]
      if (c === '\\') at++
      else if (c === '{') depth++
      else if (c === '}') depth--
      else if (c === '"' && depth === 0) return source.slice(from, at++)
    }
    return null
  }
  /** One value: pieces joined with `#`, each braced, quoted, a number or an abbreviation. */
  const value = (): string | null => {
    let out = ''
    for (;;) {
      skipSpace()
      const c = source[at]
      let piece: string | null
      if (c === '{') piece = braced()
      else if (c === '"') piece = quoted()
      else {
        const m = /[^\s,#{}"=()]+/y
        m.lastIndex = at
        const word = m.exec(source)?.[0]
        if (!word) return null
        at += word.length
        piece = /^\d+$/.test(word) ? word : (strings[word.toLowerCase()] ?? word)
      }
      if (piece === null) return null
      out += piece
      skipSpace()
      if (source[at] !== '#') return out
      at++
    }
  }

  while (at < n) {
    at = source.indexOf('@', at)
    if (at < 0) break
    at++
    const typeMatch = /\s*([a-zA-Z]+)\s*[{(]/y
    typeMatch.lastIndex = at
    const head = typeMatch.exec(source)
    if (!head) continue
    const type = (head[1] as string).toLowerCase()
    at += head[0].length
    if (type === 'comment' || type === 'preamble') continue
    if (type === 'string') {
      skipSpace()
      const name = /[^\s=]+/y
      name.lastIndex = at
      const id = name.exec(source)?.[0]
      if (!id) continue
      at += id.length
      skipSpace()
      if (source[at] !== '=') continue
      at++
      const v = value()
      if (v !== null) strings[id.toLowerCase()] = v
      continue
    }
    skipSpace()
    const keyMatch = /[^\s,{}]+/y
    keyMatch.lastIndex = at
    const key = keyMatch.exec(source)?.[0]
    if (!key) continue
    at += key.length
    const fields: Record<string, string> = {}
    let ok = true
    for (;;) {
      skipSpace()
      if (source[at] === ',') {
        at++
        continue
      }
      if (at >= n || source[at] === '}' || source[at] === ')') {
        at++
        break
      }
      const nameMatch = /[^\s=,{}]+/y
      nameMatch.lastIndex = at
      const name = nameMatch.exec(source)?.[0]
      if (!name) {
        ok = false
        break
      }
      at += name.length
      skipSpace()
      if (source[at] !== '=') {
        ok = false
        break
      }
      at++
      const v = value()
      if (v === null) {
        ok = false
        break
      }
      fields[name.toLowerCase()] = v.replace(/\s+/g, ' ').trim()
    }
    if (!ok || seen.has(key)) continue
    seen.add(key)
    entries.push({ type, key, fields })
  }
  return entries
}

export interface BibName {
  first: string
  /** The family name, with any `von` part: what a citation shows. */
  last: string
}

/** Splits at `sep` where it stands outside every brace group. */
function splitTopLevel(text: string, sep: RegExp): string[] {
  const out: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '{') depth++
    else if (c === '}') depth--
    else if (depth === 0) {
      sep.lastIndex = i
      const m = sep.exec(text)
      if (m && m.index === i) {
        out.push(text.slice(from, i))
        i += m[0].length - 1
        from = i + 1
      }
    }
  }
  out.push(text.slice(from))
  return out
}

/** The people in an `author` or `editor` field ("Last, First and First von Last and {An Organisation}"). */
export function bibNames(field: string): BibName[] {
  return splitTopLevel(field, /\s+and\s+/y)
    .map((raw) => raw.trim())
    .filter((raw) => raw !== '')
    .map((raw) => {
      if (raw === 'others') return { first: '', last: 'others' }
      const parts = splitTopLevel(raw, /\s*,\s*/y)
      if (parts.length >= 2) {
        // "von Last, Jr, First" keeps the junior part with the family name.
        const first = (parts[parts.length - 1] as string).trim()
        return { first, last: parts.slice(0, -1).join(', ').trim() }
      }
      const words = splitTopLevel(raw, /\s+/y).filter((w) => w !== '')
      if (words.length <= 1) return { first: '', last: raw }
      // The family name starts at the first lower-case word ("van", "de"), or is the last word.
      let split = words.length - 1
      for (let i = 1; i < words.length - 1; i++) {
        if (/^[a-z]/.test(words[i] as string)) {
          split = i
          break
        }
      }
      return { first: words.slice(0, split).join(' '), last: words.slice(split).join(' ') }
    })
}
