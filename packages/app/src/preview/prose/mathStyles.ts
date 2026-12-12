import katexCss from 'katex/dist/katex.min.css?raw'

/**
 * KaTeX's stylesheet with its fonts inside it, for a page that has to stand on its own (an exported file,
 * a printed one). The fonts come from the app's own bundle, read the first time something is exported.
 */

const fontFiles = import.meta.glob<string>('../../../node_modules/katex/dist/fonts/*.woff2', {
  query: '?inline',
  import: 'default',
})

export interface MathStyles {
  /** Everything but the fonts. */
  rules: string
  /** Each `@font-face`, with its font as a `data:` address. */
  faces: { family: string; css: string }[]
}

/** Fonts only some documents use; the rest are always included. A page gets one when it has the class. */
const OPTIONAL: Record<string, RegExp> = {
  KaTeX_Caligraphic: /mathcal/,
  KaTeX_Fraktur: /mathfrak|textfrak/,
  KaTeX_SansSerif: /mathsf|textsf|mathboldsf|mathitsf/,
  KaTeX_Script: /mathscr|textscr/,
  KaTeX_Typewriter: /mathtt|texttt/,
}

let loaded: Promise<MathStyles> | null = null

export function loadMathStyles(): Promise<MathStyles> {
  loaded ??= (async () => {
    const byName = new Map<string, () => Promise<string>>()
    for (const [path, load] of Object.entries(fontFiles))
      byName.set(path.slice(path.lastIndexOf('/') + 1), load)
    const faces: MathStyles['faces'] = []
    const blocks = katexCss.match(/@font-face\{[^}]*\}/g) ?? []
    for (const block of blocks) {
      const family = /font-family:\s*([^;}]+)/.exec(block)?.[1]?.trim().replace(/["']/g, '') ?? ''
      const file = /url\(([^)]*\.woff2)\)/.exec(block)?.[1]?.replace(/^.*\//, '')
      const load = file ? byName.get(file) : undefined
      if (!load) continue
      const css = block.replace(/src:[^;}]*/, `src:url(${await load()}) format("woff2")`)
      faces.push({ family, css })
    }
    return { rules: katexCss.replace(/@font-face\{[^}]*\}/g, ''), faces }
  })()
  loaded.catch(() => {
    loaded = null
  })
  return loaded
}

/** The stylesheet for one page: the rules, and the fonts its markup can use. */
export function mathCssFor(styles: MathStyles, body: string): string {
  if (!body.includes('class="katex')) return ''
  const faces = styles.faces.filter((f) => OPTIONAL[f.family]?.test(body) ?? true)
  return faces.map((f) => f.css).join('') + styles.rules
}
