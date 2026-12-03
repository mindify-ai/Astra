/**
 * Editing a paragraph's text without flattening its formatting. A paragraph in a Word or PowerPoint file is
 * a row of runs, each with its own formatting. When the text changes, only the runs the change touches are
 * rewritten: the part of the text that stayed the same, at the start and at the end, keeps its runs exactly.
 * The same plan drives what the editor draws and what is written back to the file.
 */

/** A piece of a paragraph's text. `fixed` pieces are single characters stored as elements (tab, line break). */
export interface Segment {
  text: string
  fixed?: boolean
}

export interface SplicePlan {
  /** Each segment's text after the change; a `fixed` segment is either unchanged or '' (removed). */
  texts: string[]
  /** Text that needs a new run, each placed before segment `before` (`segments.length` appends it). */
  inserts: { before: number; text: string }[]
}

/** One replaced stretch of the old text: `[start, end)` becomes `text`. */
export interface Hunk {
  start: number
  end: number
  text: string
}

/**
 * The stretches that differ between two strings (a character diff). Two edits in one paragraph come out as
 * two hunks, so the untouched text between them keeps its formatting. Very different strings come out as a
 * single hunk.
 */
export function diffText(prev: string, next: string): Hunk[] {
  if (prev === next) return []
  let head = 0
  const max = Math.min(prev.length, next.length)
  while (head < max && prev[head] === next[head]) head++
  let tail = 0
  while (tail < max - head && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++
  // Never split a surrogate pair between the kept and the replaced text.
  if (head > 0 && isHigh(prev.charCodeAt(head - 1))) head--
  if (tail > 0 && isLow(prev.charCodeAt(prev.length - tail))) tail--
  const a = prev.slice(head, prev.length - tail)
  const b = next.slice(head, next.length - tail)
  const whole: Hunk[] = [{ start: head, end: head + a.length, text: b }]
  if (a.length === 0 || b.length === 0) return whole

  // Myers' algorithm on the differing middle, bounded so a rewritten paragraph stays cheap.
  const n = a.length
  const m = b.length
  const limit = Math.min(n + m, 400)
  const size = 2 * limit + 3
  const v = new Int32Array(size)
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= limit && found < 0; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      const down =
        k === -d || (k !== d && (v[limit + 1 + k - 1] as number) < (v[limit + 1 + k + 1] as number))
      let x = down ? (v[limit + 1 + k + 1] as number) : (v[limit + 1 + k - 1] as number) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[limit + 1 + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
  }
  if (found < 0) return whole

  // Walk the trace back into runs of deletions and insertions.
  const hunks: Hunk[] = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const prevV = trace[d] as Int32Array
    const k = x - y
    const down =
      k === -d || (k !== d && (prevV[limit + 1 + k - 1] as number) < (prevV[limit + 1 + k + 1] as number))
    const fromK = down ? k + 1 : k - 1
    const fromX = prevV[limit + 1 + fromK] as number
    const fromY = fromX - fromK
    // The edit is the step from (fromX, fromY); the rest of the way to (x, y) was a run of equal characters.
    const last = hunks[0]
    if (down && last && last.start === head + fromX) {
      last.text = b[fromY] + last.text
    } else if (!down && last && last.start === head + fromX + 1) {
      last.start -= 1
    } else {
      hunks.unshift(
        down
          ? { start: head + fromX, end: head + fromX, text: b[fromY] as string }
          : { start: head + fromX, end: head + fromX + 1, text: '' },
      )
    }
    x = fromX
    y = fromY
  }
  const safe = hunks.every(
    (h) =>
      !(h.start > 0 && isHigh(prev.charCodeAt(h.start - 1)) && isLow(prev.charCodeAt(h.start))) &&
      !(
        h.end > 0 &&
        h.end < prev.length &&
        isHigh(prev.charCodeAt(h.end - 1)) &&
        isLow(prev.charCodeAt(h.end))
      ) &&
      !isLow(h.text.charCodeAt(0)) &&
      !isHigh(h.text.charCodeAt(h.text.length - 1)),
  )
  return safe && hunks.length > 0 ? hunks : whole
}

/** Plans the change from the segments' text to `next`. */
export function splice(segments: readonly Segment[], next: string): SplicePlan {
  const prev = segments.map((s) => s.text).join('')
  const texts = segments.map((s) => s.text)
  const inserts: SplicePlan['inserts'] = []
  // Right to left, so the positions of the hunks still to do aren't moved by the ones done.
  const hunks = diffText(prev, next)
  for (let h = hunks.length - 1; h >= 0; h--) {
    const { start, end, text } = hunks[h] as Hunk
    const insert = replaceRange(segments, texts, start, end, text)
    if (insert) inserts.unshift(insert)
  }
  return { texts, inserts }
}

/** Replaces `[head, end)` of the current text with `replacement`, in place; returns text that needs a new run. */
function replaceRange(
  segments: readonly Segment[],
  texts: string[],
  head: number,
  end: number,
  replacement: string,
): { before: number; text: string } | null {
  // Cut the replaced range out of every segment it overlaps.
  const starts: number[] = []
  const was = texts.slice()
  let offset = 0
  let host = -1
  for (let i = 0; i < segments.length; i++) {
    const text = was[i] as string
    starts.push(offset)
    const a = offset
    const b = offset + text.length
    offset = b
    if (b <= head || a >= end || text.length === 0) continue
    if ((segments[i] as Segment).fixed) {
      texts[i] = ''
      continue
    }
    texts[i] = text.slice(0, Math.max(0, head - a)) + text.slice(Math.min(text.length, end - a))
    if (host < 0) host = i
  }
  if (replacement === '') return null
  const usable = (i: number) => !(segments[i] as Segment).fixed && (was[i] as string).length > 0

  // Put the new text in a run the change already touched…
  if (host >= 0) {
    const kept = (was[host] as string).slice(0, Math.max(0, head - (starts[host] as number)))
    texts[host] = kept + replacement + (texts[host] as string).slice(kept.length)
    return null
  }
  // …or at the end of the run just before it (typing continues that run's formatting), or at the start of
  // the run just after.
  for (let i = segments.length - 1; i >= 0; i--) {
    if (usable(i) && (starts[i] as number) + (was[i] as string).length === head) {
      texts[i] = (was[i] as string) + replacement
      return null
    }
  }
  for (let i = 0; i < segments.length; i++) {
    if (usable(i) && starts[i] === end) {
      texts[i] = replacement + (was[i] as string)
      return null
    }
  }
  // Otherwise it stands between fixed characters, or the paragraph has no text run at all.
  let before = segments.length
  for (let i = 0; i < segments.length; i++) {
    if ((starts[i] as number) >= end && (was[i] as string).length > 0) {
      before = i
      break
    }
  }
  return { before, text: replacement }
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff

/** A run as the editor draws it: text with the formatting the file gives it. */
export interface Run extends Segment {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  script?: 'super' | 'sub'
  /** Where the run links to (an external URL), when it is a hyperlink. */
  link?: string
  /** Font size in points and colour as `#rrggbb`: used by slides, where they are part of the layout. */
  size?: number
  color?: string
  /** An inline picture; its `text` is ''. */
  image?: { src: string | null; alt: string; width: number; height: number }
}

/** The runs to draw after the paragraph's text became `text`. */
export function spliceRuns(runs: readonly Run[], text: string): Run[] {
  const plan = splice(runs, text)
  const out: Run[] = []
  for (let i = 0; i <= runs.length; i++) {
    for (const ins of plan.inserts) if (ins.before === i) out.push(inserted(runs, i, ins.text))
    const r = runs[i]
    if (!r) continue
    const t = plan.texts[i] as string
    if (r.image || t !== '') out.push(t === r.text ? r : { ...r, text: t })
  }
  return out
}

/** New text takes the formatting of the run before it, like typing after it would. */
function inserted(runs: readonly Run[], before: number, text: string): Run {
  for (let i = before - 1; i >= 0; i--) {
    const r = runs[i] as Run
    if (!r.image) {
      const { fixed: _fixed, link: _link, ...format } = r
      return { ...format, text }
    }
  }
  return { text }
}

/** What a format's XML dialect must provide to write a planned change back into a paragraph element. */
export interface ParagraphDialect {
  /** The paragraph's text-bearing elements, in order, with the text each stands for. */
  segments(paragraph: Element): { el: Element; text: string; fixed: boolean }[]
  setText(el: Element, text: string): void
  /** Adds a run holding `text` before the run that owns `before`, or at the paragraph's end when null. */
  insertRun(paragraph: Element, before: Element | null, text: string): void
  /** Removes a fixed element (a tab or a line break) whose character was deleted. */
  remove(el: Element): void
}

/** Rewrites a paragraph element so its text reads `next`, touching only the runs the change reaches. */
export function applyText(paragraph: Element, next: string, dialect: ParagraphDialect) {
  const segs = dialect.segments(paragraph)
  const plan = splice(segs, next)
  // New runs go in first, while the elements they are placed before are all still there.
  for (const ins of plan.inserts) dialect.insertRun(paragraph, segs[ins.before]?.el ?? null, ins.text)
  segs.forEach((s, i) => {
    const t = plan.texts[i] as string
    if (t === s.text) return
    if (s.fixed) dialect.remove(s.el)
    else dialect.setText(s.el, t)
  })
}

/** Pasted text lands in one paragraph: its line breaks and tabs become spaces. */
export const singleLine = (text: string): string => text.replace(/[\r\n\t\v\f]+/g, ' ')
