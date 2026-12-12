import { type Block, FLOAT_NAMES, type Inline, plainText, type TexDoc } from './latex'
import { mathMarkup } from './math'
import { type MathStyles, mathCssFor } from './mathStyles'

/**
 * A document as one HTML file that stands on its own: its styles are inside it, and so are the fonts its
 * math is set in and the pictures it shows from the repository. Nothing in the file loads anything, except
 * links the reader chooses to follow.
 */

export const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const PAGE_CSS = `
:root{color-scheme:light dark}
body{margin:0;background:Canvas;color:CanvasText}
article{box-sizing:border-box;max-width:46rem;margin:0 auto;padding:3rem 1.5rem;font-size:17px;line-height:1.55;overflow-wrap:break-word}
article.tex{font-family:"Latin Modern Roman","CMU Serif","Computer Modern",Georgia,"Times New Roman",serif;text-align:justify;hyphens:auto}
article.md{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.6em 0 .6em;text-align:left}
h1{font-size:1.9em}h2{font-size:1.4em}h3{font-size:1.17em}h4,h5,h6{font-size:1em}
.md h1,.md h2{padding-bottom:.3em;border-bottom:1px solid color-mix(in srgb,CanvasText 20%,transparent)}
p{margin:.8em 0}
a{color:LinkText;text-decoration:none}a:hover{text-decoration:underline}
img{max-width:100%}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em}
pre{overflow-x:auto;padding:.8em 1em;border:1px solid color-mix(in srgb,CanvasText 20%,transparent);text-align:left;hyphens:none}
.md :not(pre)>code{padding:.1em .3em;border:1px solid color-mix(in srgb,CanvasText 15%,transparent)}
blockquote{margin:1em 2em}
.md blockquote{margin:1em 0;padding-left:1em;border-left:3px solid color-mix(in srgb,CanvasText 25%,transparent);opacity:.85}
table{border-collapse:collapse;margin:0 auto}
td,th{padding:.25em .75em;vertical-align:top}
.md td,.md th{border:1px solid color-mix(in srgb,CanvasText 25%,transparent)}
tr.rule>td{border-top:1px solid CanvasText}
figure{margin:1.5em 0;text-align:center}
figure.sub{display:inline-block;margin:.5em}
figcaption{font-size:.92em;margin:.5em auto;max-width:90%}
header.title{text-align:center;margin-bottom:2em}
header.title h1{font-weight:normal;text-align:center;margin:0 0 .5em}
header.title .authors{display:flex;flex-wrap:wrap;justify-content:center;gap:.5em 2.5em;font-size:1.15em}
header.title .date{margin-top:.6em;font-size:1.1em}
.abstract{margin:1.5em 2em;font-size:.92em}.abstract>.name{text-align:center;font-weight:bold}
.display{margin:1em 0;overflow-x:auto;overflow-y:hidden;text-align:center}.display>.katex-display{margin:0}
.theorem{margin:1em 0}.theorem.italic{font-style:italic}.theorem .head{font-style:normal;font-weight:bold}
.theorem.proof .head{font-style:italic;font-weight:normal}.qed{text-align:right;font-style:normal;margin-top:-.5em}
.center{text-align:center}.right{text-align:right}.left{text-align:left}
.sc{font-variant:small-caps}.sans{font-family:system-ui,sans-serif}.small{font-size:.85em}.large{font-size:1.25em}
.missing,.math-error{font-weight:bold;color:#b3261e}
.placeholder{margin:1em 0;padding:1em;border:1px dashed color-mix(in srgb,CanvasText 40%,transparent);text-align:center;font-family:system-ui,sans-serif;font-size:.85em;opacity:.8}
ol.references,ol.footnotes,ul.toc{list-style:none;padding:0;text-align:left}
ol.references>li{display:flex;gap:.75em;margin:.5em 0}ol.references .label{flex:none}
section.footnotes{margin-top:2.5em;padding-top:.75em;border-top:1px solid color-mix(in srgb,CanvasText 30%,transparent);font-size:.88em}
dl dt{font-weight:bold}
.task-list-item{list-style:none}.task-list-item input{margin-right:.5em}
.frontmatter{opacity:.75}
.hljs-comment,.hljs-quote{opacity:.6;font-style:italic}.hljs-keyword,.hljs-selector-tag,.hljs-literal{font-weight:bold}
@media print{article{max-width:none;padding:0}a{color:inherit}pre,figure,table,.display,.katex-display{break-inside:avoid}h1,h2,h3,h4{break-after:avoid}@page{margin:2cm}}
`

/** The whole page around an article's markup. `kind` picks the typography: a paper, or a note. */
export function htmlPage(title: string, body: string, kind: 'tex' | 'md', math?: MathStyles): string {
  const mathCss = math ? mathCssFor(math, body) : ''
  // With KaTeX's fonts in the page, a paper is set in the same face as its formulas.
  const face =
    mathCss && kind === 'tex'
      ? 'article.tex{font-family:KaTeX_Main,"Times New Roman",serif}article.tex .katex{font-size:1em}'
      : ''
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Astra">
<title>${escapeHtml(title)}</title>
<style>${mathCss}${PAGE_CSS}${face}</style>
</head>
<body>
<article class="${kind}">
${body}
</article>
</body>
</html>
`
}

const safeLink = (href: string | null) =>
  href && /^(https?:|mailto:)/i.test(href.trim()) ? href.trim() : null
const anchorId = (anchor: string) => `a-${anchor.replace(/[^a-zA-Z0-9_.-]/g, '_')}`

const SPANS: Record<string, [string, string]> = {
  bold: ['<b>', '</b>'],
  italic: ['<i>', '</i>'],
  mono: ['<code>', '</code>'],
  smallcaps: ['<span class="sc">', '</span>'],
  sans: ['<span class="sans">', '</span>'],
  underline: ['<u>', '</u>'],
  strike: ['<s>', '</s>'],
  sup: ['<sup>', '</sup>'],
  sub: ['<sub>', '</sub>'],
  small: ['<span class="small">', '</span>'],
  large: ['<span class="large">', '</span>'],
}

/** A LaTeX document (as the live preview reads it) as a standalone HTML page. */
export function latexToHtml(
  doc: TexDoc,
  options: {
    title: string
    pictures?: Readonly<Record<string, string | null | undefined>>
    /** KaTeX's styles and fonts, to typeset math as the preview does; without them math is plain MathML. */
    math?: MathStyles
  },
): string {
  const pictures = options.pictures ?? {}
  const styled = options.math !== undefined
  const inl = (nodes: readonly Inline[]): string =>
    nodes
      .map((n): string => {
        switch (n.type) {
          case 'text':
            return escapeHtml(n.text)
          case 'styled': {
            const [open, close] = SPANS[n.style] as [string, string]
            return open + inl(n.children) + close
          }
          case 'math':
            return mathMarkup(n.tex, false, doc.macros, styled)
          case 'code':
            return `<code>${escapeHtml(n.text)}</code>`
          case 'link': {
            const href = safeLink(n.href)
            if (href) return `<a href="${escapeHtml(href)}">${inl(n.children)}</a>`
            if (n.anchor) return `<a href="#${anchorId(n.anchor)}">${inl(n.children)}</a>`
            return inl(n.children)
          }
          case 'image': {
            const src = pictures[n.path]
            if (!src) return `<span class="placeholder">${escapeHtml(n.path)}</span>`
            const width = n.width ? ` style="width:${Math.round(n.width * 100)}%"` : ''
            return `<img src="${escapeHtml(src)}" alt="${escapeHtml(n.path)}"${width}>`
          }
          case 'footnote':
            return `<sup><a href="#a-fn-${n.number}">${n.number}</a></sup>`
          case 'anchor':
            return `<span id="${anchorId(n.anchor)}"></span>`
          case 'break':
            return '<br>'
          default:
            return `<span class="missing">${escapeHtml(n.text)}</span>`
        }
      })
      .join('')

  const blocks = (list: readonly Block[]): string => list.map(block).join('\n')
  const block = (b: Block): string => {
    switch (b.type) {
      case 'heading': {
        const tag = ['h2', 'h2', 'h3', 'h4', 'h5'][b.level] ?? 'h5'
        const number = b.number ? `${escapeHtml(b.number)}&emsp;` : ''
        return `<${tag} id="${anchorId(b.anchor)}">${number}${inl(b.children)}</${tag}>`
      }
      case 'paragraph':
        return `<p>${inl(b.children)}</p>`
      case 'math': {
        const ids = b.anchors.map((a) => `<span id="${anchorId(a)}"></span>`).join('')
        return `<div class="display">${ids}${mathMarkup(b.tex, true, doc.macros, styled)}</div>`
      }
      case 'list': {
        if (b.items.some((i) => i.label !== null)) {
          const items = b.items.map((i) => `<dt>${inl(i.label ?? [])}</dt><dd>${blocks(i.blocks)}</dd>`)
          return `<dl>${items.join('\n')}</dl>`
        }
        const tag = b.ordered ? 'ol' : 'ul'
        return `<${tag}>${b.items.map((i) => `<li>${blocks(i.blocks)}</li>`).join('\n')}</${tag}>`
      }
      case 'quote':
        return `<blockquote>${blocks(b.blocks)}</blockquote>`
      case 'align':
        return `<div class="${b.align}">${blocks(b.blocks)}</div>`
      case 'code':
        return `<pre>${escapeHtml(b.text)}</pre>`
      case 'float': {
        const number = b.number
          ? b.sub
            ? `(${escapeHtml(b.number)}) `
            : `<b>${FLOAT_NAMES[b.kind]} ${escapeHtml(b.number)}:</b> `
          : ''
        const caption = b.caption ? `<figcaption>${number}${inl(b.caption)}</figcaption>` : ''
        const id = b.anchor ? ` id="${anchorId(b.anchor)}"` : ''
        const body = blocks(b.blocks)
        return `<figure${id}${b.sub ? ' class="sub"' : ''}>${b.kind === 'table' ? caption + body : body + caption}</figure>`
      }
      case 'table': {
        const rows = b.rows.map((row) => {
          const cells = row.cells.map((c) => {
            const span = c.span > 1 ? ` colspan="${c.span}"` : ''
            return `<td class="${c.align}"${span}>${inl(c.children)}</td>`
          })
          return `<tr${row.rule ? ' class="rule"' : ''}>${cells.join('')}</tr>`
        })
        if (b.ruleBelow) rows.push('<tr class="rule"><td></td></tr>')
        return `<table>${rows.join('\n')}</table>`
      }
      case 'theorem': {
        const note = b.note ? ` <span style="font-weight:normal">(${inl(b.note)})</span>` : ''
        const head = `<span class="head">${escapeHtml(b.name)}${b.number ? ` ${escapeHtml(b.number)}` : ''}${note}.</span> `
        const [first, ...rest] = b.blocks
        const body =
          first?.type === 'paragraph'
            ? `<p>${head}${inl(first.children)}</p>${blocks(rest)}`
            : `<p>${head}</p>${blocks(b.blocks)}`
        const classes = ['theorem', b.italic ? 'italic' : '', b.proof ? 'proof' : '']
          .filter(Boolean)
          .join(' ')
        return `<div class="${classes}" id="${anchorId(b.anchor)}">${body}${b.proof ? '<div class="qed">∎</div>' : ''}</div>`
      }
      case 'abstract':
        return `<section class="abstract"><p class="name">Abstract</p>${blocks(b.blocks)}</section>`
      case 'title': {
        const authors = doc.authors.map((a) => `<div>${inl(a)}</div>`).join('')
        return `<header class="title">${doc.title ? `<h1>${inl(doc.title)}</h1>` : ''}${
          authors ? `<div class="authors">${authors}</div>` : ''
        }${doc.date ? `<div class="date">${inl(doc.date)}</div>` : ''}</header>`
      }
      case 'toc': {
        const items = doc.outline.map(
          (e) =>
            `<li style="padding-left:${Math.max(0, e.level - 1) * 1.5}em"><a href="#${anchorId(e.anchor)}">${
              e.number ? `${escapeHtml(e.number)}&emsp;` : ''
            }${escapeHtml(e.title)}</a></li>`,
        )
        return `<nav><h2>Contents</h2><ul class="toc">${items.join('\n')}</ul></nav>`
      }
      case 'bibliography': {
        const items = b.entries.map(
          (e) =>
            `<li id="${anchorId(e.anchor)}">${e.label ? `<span class="label">${escapeHtml(e.label)}</span>` : ''}<span>${inl(e.children)}</span></li>`,
        )
        return `<section><h2>${escapeHtml(b.title)}</h2><ol class="references">${items.join('\n')}</ol></section>`
      }
      case 'placeholder':
        return `<p class="placeholder">${escapeHtml(b.text)}</p>`
    }
  }

  let body = blocks(doc.blocks)
  if (doc.footnotes.length > 0) {
    const notes = doc.footnotes.map(
      (note, i) => `<li id="a-fn-${i + 1}"><sup>${i + 1}</sup> ${inl(note)}</li>`,
    )
    body += `\n<section class="footnotes"><ol class="footnotes">${notes.join('\n')}</ol></section>`
  }
  return htmlPage(doc.title ? plainText(doc.title) : options.title, body, 'tex', options.math)
}

// ── Getting a file out of the app ──────────────────────────────────────────

/**
 * Opens the system's print dialog on a page (to print it, or save it as a PDF) without leaving the app: the
 * page loads in a frame that is taken away again once the dialog closes. The frame runs no script.
 */
export function printHtml(html: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe')
    frame.setAttribute('aria-hidden', 'true')
    frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden'
    const done = () => {
      setTimeout(() => frame.remove(), 1000)
      resolve()
    }
    frame.onload = () => {
      const view = frame.contentWindow
      if (!view || typeof view.print !== 'function') {
        frame.remove()
        reject(new Error('This window can’t open the print dialog.'))
        return
      }
      view.addEventListener('afterprint', done, { once: true })
      // Where `afterprint` never fires, don't leave the frame behind for good.
      setTimeout(done, 120_000)
      try {
        view.focus()
        view.print()
      } catch (err) {
        frame.remove()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
    frame.srcdoc = html
    document.body.append(frame)
  })
}
