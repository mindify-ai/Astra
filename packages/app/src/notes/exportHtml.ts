// A note as one HTML file that stands on its own: its styles and its pictures are inside it, and nothing in it
// loads anything. The same page, printed, is the PDF (`print.ts`).

import { escapeHtml } from '../preview/prose/exportHtml'
import {
  type CalloutTone,
  calloutLabel,
  embedLink,
  embedSource,
  type PmNode,
  plainText,
  safeHref,
  safeImage,
} from './doc'

const TAG: Record<string, string> = {
  bold: 'strong',
  italic: 'em',
  underline: 'u',
  strike: 's',
  code: 'code',
  highlight: 'mark',
}
const ORDER = ['link', 'bold', 'italic', 'strike', 'underline', 'highlight', 'code']

function inlineHtml(nodes: readonly PmNode[] | undefined): string {
  return (nodes ?? [])
    .map((node) => {
      if (node.type === 'hardBreak') return '<br>'
      if (node.type !== 'text' || !node.text) return ''
      let out = escapeHtml(node.text)
      for (const type of [...ORDER].reverse()) {
        const mark = node.marks?.find((m) => m.type === type)
        if (!mark) continue
        if (type === 'link') {
          const href = safeHref(mark.attrs?.href)
          if (href) out = `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${out}</a>`
        } else out = `<${TAG[type]}>${out}</${TAG[type]}>`
      }
      return out
    })
    .join('')
}

const span = (attrs: Record<string, unknown> | undefined): string => {
  const col = Number(attrs?.colspan ?? 1)
  const row = Number(attrs?.rowspan ?? 1)
  return `${col > 1 ? ` colspan="${col}"` : ''}${row > 1 ? ` rowspan="${row}"` : ''}`
}

function blockHtml(node: PmNode): string {
  const inner = () => blocksHtml(node.content ?? [])
  switch (node.type) {
    case 'paragraph':
      return `<p>${inlineHtml(node.content)}</p>`
    case 'heading': {
      // The note's title is the page's h1, so its headings start one level down.
      const level = Math.min(4, (Number(node.attrs?.level) || 1) + 1)
      return `<h${level}>${inlineHtml(node.content)}</h${level}>`
    }
    case 'bulletList':
      return `<ul>${inner()}</ul>`
    case 'orderedList': {
      const start = Number(node.attrs?.start ?? 1)
      return `<ol${start !== 1 ? ` start="${start}"` : ''}>${inner()}</ol>`
    }
    case 'listItem':
      return `<li>${inner()}</li>`
    case 'taskList':
      return `<ul class="tasks">${inner()}</ul>`
    case 'taskItem':
      return `<li><input type="checkbox" disabled${node.attrs?.checked ? ' checked' : ''}><div>${inner()}</div></li>`
    case 'blockquote':
      return `<blockquote>${inner()}</blockquote>`
    case 'callout': {
      const tone = (node.attrs?.tone as CalloutTone) ?? 'note'
      return `<aside class="callout ${escapeHtml(tone)}"><p class="label">${calloutLabel[tone] ?? 'Note'}</p>${inner()}</aside>`
    }
    case 'codeBlock': {
      const lang = node.attrs?.language
      return `<pre><code${lang ? ` class="language-${escapeHtml(String(lang))}"` : ''}>${escapeHtml(plainText(node))}</code></pre>`
    }
    case 'horizontalRule':
      return '<hr>'
    case 'image': {
      const src = safeImage(node.attrs?.src)
      if (!src) return ''
      const width = Number(node.attrs?.width)
      return `<figure><img src="${src}" alt="${escapeHtml(String(node.attrs?.alt ?? ''))}"${width ? ` width="${width}"` : ''}></figure>`
    }
    case 'embed': {
      const { kind, src, title } = node.attrs ?? {}
      const source = embedSource(kind, src)
      if (!source) return ''
      const link = embedLink(kind, src)
      const name = escapeHtml(
        String(title || (kind === 'youtube' ? 'YouTube video' : (link ?? 'Document.pdf'))),
      )
      const what = kind === 'youtube' ? 'Video' : kind === 'pdf' ? 'PDF' : 'Page'
      // The file loads nothing by itself: a page or a video is a link, and a PDF travels inside the file.
      return link
        ? `<p class="embed"><span>${what}</span> <a href="${escapeHtml(link)}" rel="noopener noreferrer">${name}</a></p>`
        : `<p class="embed"><span>${what}</span> <a href="${source}" download="${name}">${name}</a></p>`
    }
    case 'table':
      return `<table><tbody>${inner()}</tbody></table>`
    case 'tableRow':
      return `<tr>${inner()}</tr>`
    case 'tableHeader':
      return `<th${span(node.attrs)}>${inner()}</th>`
    case 'tableCell':
      return `<td${span(node.attrs)}>${inner()}</td>`
    case 'details': {
      const summary = node.content?.find((c) => c.type === 'detailsSummary')
      const content = node.content?.find((c) => c.type === 'detailsContent')
      // Open, so a printed page shows what is inside.
      return `<details open><summary>${inlineHtml(summary?.content)}</summary>${blocksHtml(content?.content ?? [])}</details>`
    }
    default:
      return inner()
  }
}

const blocksHtml = (blocks: readonly PmNode[]): string => blocks.map(blockHtml).join('\n')

const NOTE_CSS = `
:root{color-scheme:light dark}
body{margin:0;background:Canvas;color:CanvasText}
article{box-sizing:border-box;max-width:46rem;margin:0 auto;padding:3rem 1.5rem;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:17px;line-height:1.6;overflow-wrap:break-word}
h1,h2,h3,h4{line-height:1.25;margin:1.6em 0 .5em}
h1{font-size:2.1em;margin-top:0}h2{font-size:1.55em}h3{font-size:1.25em}h4{font-size:1.05em}
p{margin:.6em 0}
a{color:LinkText}
img{max-width:100%;height:auto}
figure{margin:1.2em 0}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em}
pre{overflow-x:auto;padding:.9em 1em;border:1px solid color-mix(in srgb,CanvasText 20%,transparent);white-space:pre-wrap}
:not(pre)>code{padding:.1em .3em;border:1px solid color-mix(in srgb,CanvasText 15%,transparent)}
mark{background:color-mix(in srgb,Mark 55%,transparent);color:inherit}
blockquote{margin:1em 0;padding-left:1em;border-left:3px solid color-mix(in srgb,CanvasText 30%,transparent)}
hr{border:0;border-top:1px solid color-mix(in srgb,CanvasText 25%,transparent);margin:2em 0}
ul,ol{padding-left:1.6em}li>p{margin:.2em 0}
ul,ul ul ul ul{list-style:disc}ul ul,ul ul ul ul ul{list-style:circle}ul ul ul,ul ul ul ul ul ul{list-style:square}
ol,ol ol ol ol{list-style:decimal}ol ol,ol ol ol ol ol{list-style:lower-alpha}ol ol ol,ol ol ol ol ol ol{list-style:lower-roman}
ul.tasks{list-style:none;padding-left:.2em}ul.tasks>li{display:flex;gap:.6em;align-items:baseline}ul.tasks>li>div{flex:1;min-width:0}
table{border-collapse:collapse;width:100%;margin:1em 0}
td,th{border:1px solid color-mix(in srgb,CanvasText 25%,transparent);padding:.35em .7em;vertical-align:top;text-align:left}
th{background:color-mix(in srgb,CanvasText 6%,transparent)}
td>p,th>p{margin:0}
details{margin:.8em 0}summary{font-weight:600;cursor:pointer}details>:not(summary){margin-left:1.2em}
.callout{margin:1em 0;padding:.6em 1em;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);border-left-width:4px}
.embed{padding:.6em 1em;border:1px solid color-mix(in srgb,CanvasText 25%,transparent)}.embed span{font-size:.8em;font-weight:700;letter-spacing:.08em;text-transform:uppercase;margin-right:.6em}
.callout .label{margin:0 0 .2em;font-size:.8em;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
@media print{article{max-width:none;padding:0}a{color:inherit}pre,figure,table,.callout,img{break-inside:avoid}h1,h2,h3,h4{break-after:avoid}@page{margin:2cm}}
`

/** The note's markup alone: its title and its blocks. */
export const noteArticle = (title: string, blocks: readonly PmNode[]): string =>
  `<h1>${escapeHtml(title)}</h1>\n${blocksHtml(blocks)}`

/** The whole note as an HTML file. */
export function noteHtml(title: string, blocks: readonly PmNode[]): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Astra">
<title>${escapeHtml(title)}</title>
<style>${NOTE_CSS}</style>
</head>
<body>
<article>
${noteArticle(title, blocks)}
</article>
</body>
</html>
`
}
