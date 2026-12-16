/**
 * A mission prompt is plain text. Lines under a heading such as `Done when:` or `Constraints:` are its spec:
 * the checks that make it done, and what must hold throughout. Everything else is the goal.
 */
import type { MissionSpec } from './types'

type Section = keyof MissionSpec

const HEADINGS: [RegExp, Section][] = [
  [/^(?:done when|definition of done|acceptance criteria|acceptance|checks)\s*(?::\s*(.*))?$/i, 'doneWhen'],
  [/^(?:constraints?|must not|do not|don't|rules|keep)\s*(?::\s*(.*))?$/i, 'constraints'],
]

const bullet = /^(?:[-*•]|\d{1,2}[.)])\s+(?:\[[ xX]?\]\s*)?(.*)$/

/** The heading a line opens (the words alone, or followed by a colon), with whatever follows the colon. */
function heading(line: string): { section: Section; rest: string } | null {
  const text = line.replace(/^#+\s*/, '').replace(/^\*\*(.+?)\*\*/, '$1')
  for (const [pattern, section] of HEADINGS) {
    const m = pattern.exec(text)
    if (m) return { section, rest: (m[1] ?? '').trim() }
  }
  return null
}

export interface ParsedPrompt {
  /** The prompt without its spec sections, trimmed. */
  goal: string
  /** Null when the prompt has no spec. */
  spec: MissionSpec | null
}

/** Reads the spec out of a mission prompt. The whole prompt stays the mission's goal; this is what Astra understood. */
export function parseMissionSpec(prompt: string): ParsedPrompt {
  const spec: MissionSpec = { doneWhen: [], constraints: [] }
  const goal: string[] = []
  let section: Section | null = null
  for (const raw of prompt.split('\n')) {
    const line = raw.trim()
    const opens = heading(line)
    if (opens) {
      section = opens.section
      if (opens.rest) spec[section].push(opens.rest)
      continue
    }
    if (!section) {
      // A checklist anywhere is a list of checks.
      const box = /^(?:[-*•]\s+)\[[ xX]?\]\s*(.+)$/.exec(line)
      if (box?.[1]) spec.doneWhen.push(box[1].trim())
      else goal.push(raw)
      continue
    }
    if (!line) {
      // A blank line ends a section that has items; one right after the heading is skipped.
      if (spec[section].length > 0) section = null
      continue
    }
    const item = bullet.exec(line)
    spec[section].push((item?.[1] ?? line).trim())
  }
  const empty = spec.doneWhen.length === 0 && spec.constraints.length === 0
  return { goal: goal.join('\n').trim(), spec: empty ? null : spec }
}

/** "2 checks · 1 constraint", or an empty string when the prompt has no spec. */
export function specSummary(spec: MissionSpec | null): string {
  if (!spec) return ''
  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`
  return [
    spec.doneWhen.length ? n(spec.doneWhen.length, 'check') : '',
    spec.constraints.length ? n(spec.constraints.length, 'constraint') : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * The prompt with a spec heading added on its own line, ready for the first item to be typed. A prompt that
 * already ends in that section gets another empty item instead of a second heading, and one that already waits
 * for an item is left as it is.
 */
export function withSection(prompt: string, section: Section): string {
  const head = section === 'doneWhen' ? 'Done when:' : 'Constraints:'
  if (/(^|\n)[-*] ?$/.test(prompt)) return prompt
  const body = prompt.replace(/\s+$/, '')
  const headings = body.split('\n').filter((line) => /^(done when|constraints):/i.test(line.trim()))
  const last = headings[headings.length - 1]?.trim().toLowerCase()
  if (last?.startsWith(head.toLowerCase())) return `${body}\n- `
  return `${body}${body ? '\n\n' : ''}${head}\n- `
}
