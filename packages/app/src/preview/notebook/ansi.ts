/**
 * Terminal colour codes in notebook output (IPython's tracebacks, colourful logs) as runs of text with token
 * classes. Only SGR colour and weight codes are kept; every other escape sequence is dropped.
 */

export interface AnsiRun {
  text: string
  /** Token classes for the run's colour and weight; '' for plain text. */
  className: string
}

/** The eight terminal colours (and their bright forms) as design-token text colours. */
const COLOURS = [
  'text-ink', // black
  'text-danger', // red
  'text-success', // green
  'text-warning', // yellow
  'text-chart-3', // blue
  'text-marking-internal', // magenta
  'text-signal', // cyan
  'text-ink-muted', // white
] as const

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escape sequences is the point
const SEQUENCE = /\u001b\[([0-9;]*)([A-Za-z])|\u001b[()][A-Za-z0-9]|\u001b[@-_]/g

export function parseAnsi(text: string): AnsiRun[] {
  const runs: AnsiRun[] = []
  let fg: number | null = null
  let bold = false
  let italic = false
  let underline = false
  const className = () =>
    [
      fg === null ? '' : COLOURS[fg % 8],
      bold ? 'font-semibold' : '',
      italic ? 'italic' : '',
      underline ? 'underline' : '',
    ]
      .filter(Boolean)
      .join(' ')
  const push = (s: string) => {
    if (!s) return
    const cls = className()
    const prev = runs[runs.length - 1]
    if (prev && prev.className === cls) prev.text += s
    else runs.push({ text: s, className: cls })
  }
  let at = 0
  for (const m of text.matchAll(SEQUENCE)) {
    push(text.slice(at, m.index))
    at = (m.index as number) + m[0].length
    if (m[2] !== 'm') continue
    const codes = (m[1] || '0').split(';').map((n) => Number(n) || 0)
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i] as number
      if (code === 0) {
        fg = null
        bold = italic = underline = false
      } else if (code === 1) bold = true
      else if (code === 3) italic = true
      else if (code === 4) underline = true
      else if (code === 22) bold = false
      else if (code === 23) italic = false
      else if (code === 24) underline = false
      else if (code >= 30 && code <= 37) fg = code - 30
      else if (code >= 90 && code <= 97) fg = code - 90
      else if (code === 39) fg = null
      else if (code === 38 || code === 48) {
        // 256-colour and true-colour forms: the nearest basic colour for 38;5;n under 16, else plain.
        if (codes[i + 1] === 5) {
          const n = codes[i + 2] ?? 0
          if (code === 38) fg = n < 16 ? n % 8 : null
          i += 2
        } else if (codes[i + 1] === 2) {
          if (code === 38) fg = null
          i += 4
        }
      }
    }
  }
  push(text.slice(at))
  return runs
}

/** The text without any escape sequences. */
export const stripAnsi = (text: string) => text.replace(SEQUENCE, '')
