import rehypeHighlight from 'rehype-highlight'
import rehypeKatex from 'rehype-katex'
import rehypeStringify from 'rehype-stringify'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'
import { escapeHtml, htmlPage } from './exportHtml'
import { type HastNode, isRemote, pictureKey, rehypeLandmarks, splitFrontMatter } from './markdown'
import { KATEX_LIMITS } from './math'
import type { MathStyles } from './mathStyles'

/** Embeds the repository's pictures, and makes links safe to follow from a file on disk. */
function rehypeStandalone(pictures: Readonly<Record<string, string | null | undefined>>) {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      const p = node.properties
      if (node.type === 'element' && p) {
        if (node.tagName === 'img' && typeof p.src === 'string') {
          const embedded = isRemote(p.src) ? null : pictures[pictureKey(p.src)]
          if (embedded) p.src = embedded
          else {
            // A picture that isn't in the file would be fetched when the page opens: name it instead, as
            // a link the reader may follow when it is on the web.
            const label = typeof p.alt === 'string' && p.alt ? p.alt : p.src
            node.tagName = /^https?:/i.test(p.src) ? 'a' : 'span'
            node.properties = node.tagName === 'a' ? { href: p.src } : { className: ['placeholder'] }
            node.children = [{ type: 'text', value: label }]
            return
          }
        }
        if (node.tagName === 'a' && typeof p.href === 'string' && !/^(https?:|mailto:|#)/i.test(p.href)) {
          // A link to another file of the repository means nothing outside it.
          if (isRemote(p.href)) delete p.href
        }
      }
      for (const child of node.children ?? []) walk(child)
    }
    walk(tree)
  }
}

/** A Markdown file as a standalone HTML page: the same reading as the preview. */
export function markdownToHtml(
  source: string,
  options: {
    title: string
    pictures?: Readonly<Record<string, string | null | undefined>>
    /** KaTeX's styles and fonts, to typeset math as the preview does; without them math is plain MathML. */
    math?: MathStyles
  },
): string {
  const { frontMatter, body } = splitFrontMatter(source)
  const html = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkRehype)
    .use(rehypeKatex, { ...KATEX_LIMITS, output: options.math ? 'htmlAndMathml' : 'mathml' })
    .use(rehypeHighlight, { detect: false })
    .use(rehypeLandmarks, { ids: true })
    .use(rehypeStandalone, options.pictures ?? {})
    .use(rehypeStringify)
    .processSync(body)
  const heading = /^#\s+(.+?)\s*#*\s*$/m.exec(body)?.[1]
  const head = frontMatter === null ? '' : `<pre class="frontmatter">${escapeHtml(frontMatter)}</pre>\n`
  return htmlPage(heading ?? options.title, head + String(html), 'md', options.math)
}
