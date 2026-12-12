import katex from 'katex'
import { memo, useLayoutEffect, useRef, useState } from 'react'
// KaTeX's stylesheet and fonts are bundled with the app (nothing is fetched from a CDN).
import 'katex/dist/katex.min.css'

/**
 * Math typesetting for the Markdown and LaTeX previews, with KaTeX. `trust` stays off, so a formula can't
 * make links, load pictures or add markup of its own.
 */
export const KATEX_LIMITS = { strict: 'ignore', trust: false, maxExpand: 2000, maxSize: 40 } as const
const KATEX_OPTIONS = { ...KATEX_LIMITS, throwOnError: true } as const

const messageOf = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).replace(/^KaTeX parse error:\s*/, '')

/** Checked formulas for one set of macros: a document's math is checked again on every edit. */
let checkedFor = ''
let checked = new Map<string, string | null>()

/** Why a formula can't be typeset, or null when it can. */
export function mathError(tex: string, display: boolean, macros: Record<string, string>, macrosKey: string) {
  if (macrosKey !== checkedFor) {
    checkedFor = macrosKey
    checked = new Map()
  }
  const key = (display ? 'D' : 'I') + tex
  let error = checked.get(key)
  if (error === undefined) {
    try {
      katex.renderToString(tex, {
        ...KATEX_OPTIONS,
        displayMode: display,
        macros: { ...macros },
        output: 'mathml',
      })
      error = null
    } catch (err) {
      error = messageOf(err)
    }
    if (checked.size > 5000) checked.clear()
    checked.set(key, error)
  }
  return error
}

/**
 * A formula as markup, for exported pages. With `styled`, KaTeX's own typesetting, which needs its
 * stylesheet and fonts in the page (`mathStyles.ts`); without, MathML, which a browser draws unaided but
 * more roughly.
 */
export function mathMarkup(
  tex: string,
  display: boolean,
  macros: Record<string, string>,
  styled = false,
): string {
  try {
    return katex.renderToString(tex, {
      ...KATEX_OPTIONS,
      displayMode: display,
      macros: { ...macros },
      output: styled ? 'htmlAndMathml' : 'mathml',
    })
  } catch {
    const escaped = tex.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    return `<code class="math-error">${escaped}</code>`
  }
}

/** One formula. KaTeX builds its nodes itself; a formula it can't read shows as its source. */
export const Tex = memo(function Tex({
  tex,
  display = false,
  macros,
}: {
  tex: string
  display?: boolean
  /** The document's own macros. Keep the same object while they don't change. */
  macros?: Record<string, string>
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const [error, setError] = useState<string | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    try {
      katex.render(tex, el, { ...KATEX_OPTIONS, displayMode: display, macros: { ...macros } })
      setError(null)
    } catch (err) {
      el.textContent = tex
      setError(messageOf(err))
    }
  }, [tex, display, macros])
  return (
    <span
      ref={ref}
      data-math={display ? 'display' : 'inline'}
      title={error ?? undefined}
      className={error ? 'font-mono text-[0.9em] text-danger' : undefined}
    />
  )
})
