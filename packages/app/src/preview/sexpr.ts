/** An S-expression, as KiCad writes them: an atom (quoted or not) or a list. */
export type SExpr = string | SExpr[]
export type SList = SExpr[]

/** Parses one or more S-expressions; returns the first top-level list. */
export function parseSExpr(text: string): SList {
  const stack: SList[] = [[]]
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i] as string
    if (c === '(') {
      const list: SList = []
      ;(stack[stack.length - 1] as SList).push(list)
      stack.push(list)
      i++
    } else if (c === ')') {
      if (stack.length === 1) throw new Error(`Unbalanced ")" at offset ${i}`)
      stack.pop()
      i++
    } else if (c === '"') {
      let out = ''
      i++
      while (i < n && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < n) {
          const next = text[i + 1]
          out += next === 'n' ? '\n' : next
          i += 2
        } else {
          out += text[i]
          i++
        }
      }
      if (i >= n) throw new Error('Unterminated string')
      i++
      ;(stack[stack.length - 1] as SList).push(out)
    } else if (c === ' ' || c === '\n' || c === '\r' || c === '\t') {
      i++
    } else {
      const start = i
      while (i < n && !' \n\r\t()"'.includes(text[i] as string)) i++
      ;(stack[stack.length - 1] as SList).push(text.slice(start, i))
    }
  }
  if (stack.length !== 1) throw new Error('Unbalanced "(": the file ends inside a list')
  const top = (stack[0] as SList).find((x): x is SList => Array.isArray(x))
  if (!top) throw new Error('No S-expression found')
  return top
}

export const isList = (x: SExpr | undefined): x is SList => Array.isArray(x)
export const head = (x: SExpr | undefined): string | null =>
  isList(x) && typeof x[0] === 'string' ? x[0] : null

/** The first child list named `name`. */
export function child(list: SList, name: string): SList | null {
  for (const x of list) if (isList(x) && x[0] === name) return x
  return null
}

/** Every child list named `name`. */
export function children(list: SList, name: string): SList[] {
  return list.filter((x): x is SList => isList(x) && x[0] === name)
}

/** The numeric atom at `index`, or `fallback`. */
export function num(list: SList | null, index: number, fallback = 0): number {
  const v = list?.[index]
  if (typeof v !== 'string') return fallback
  const n = Number.parseFloat(v)
  return Number.isFinite(n) ? n : fallback
}

/** The string atom at `index`, or null. */
export function str(list: SList | null, index: number): string | null {
  const v = list?.[index]
  return typeof v === 'string' ? v : null
}

/** Whether the list holds a bare atom (`hide`) or a `(name yes)` flag. */
export function flag(list: SList | null, name: string): boolean {
  if (!list) return false
  for (const x of list) {
    if (x === name) return true
    if (isList(x) && x[0] === name) return x[1] !== 'no'
  }
  return false
}
