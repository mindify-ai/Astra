import { cx } from '@astra/ui'
import { createContext, memo, type ReactNode, useContext, useMemo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type { Pictures } from './LatexDocument'
import { isRemote, pictureKey, rehypeLandmarks, splitFrontMatter } from './markdown'
import { KATEX_LIMITS } from './math'

const PicturesContext = createContext<Pictures>({})

const linkClass = 'cursor-pointer text-signal underline underline-offset-2'

function Picture({ src, alt }: { src?: string; alt?: string }) {
  const pictures = useContext(PicturesContext)
  const note = (text: string) => (
    <span className="inline-block border border-dashed border-line-strong px-2 py-1 font-mono text-code text-ink-muted">
      {text}
    </span>
  )
  if (!src) return note(`[image${alt ? `: ${alt}` : ''}]`)
  // A picture the page was given (from the repository, or one a notebook cell embeds as `attachment:name`).
  const url = pictures[pictureKey(src)]
  if (url) return <img src={url} alt={alt ?? ''} className="max-w-full" />
  // Nothing is fetched from outside the repository: a remote picture shows as what it is.
  if (isRemote(src)) return note(`[image${alt ? `: ${alt}` : ''} · ${src.replace(/^data:.*/s, 'embedded')}]`)
  return note(url === undefined ? `Loading ${src}…` : `${src} can't be shown here`)
}

const components: Components = {
  h1: ({ node: _, ...p }) => (
    <h1 className="mt-8 mb-4 border-b border-line pb-2 text-display-sm normal-case first:mt-0" {...p} />
  ),
  h2: ({ node: _, ...p }) => (
    <h2 className="mt-8 mb-3 border-b border-line-subtle pb-1 text-title first:mt-0" {...p} />
  ),
  h3: ({ node: _, ...p }) => <h3 className="mt-6 mb-2 text-lead font-semibold first:mt-0" {...p} />,
  h4: ({ node: _, ...p }) => <h4 className="mt-5 mb-2 text-heading first:mt-0" {...p} />,
  h5: ({ node: _, ...p }) => <h5 className="mt-4 mb-1 text-body-sm font-semibold first:mt-0" {...p} />,
  h6: ({ node: _, ...p }) => (
    <h6 className="mt-4 mb-1 text-body-sm font-semibold text-ink-muted first:mt-0" {...p} />
  ),
  p: ({ node: _, ...p }) => <p className="my-3 first:mt-0 last:mb-0" {...p} />,
  ul: ({ node: _, className, ...p }) => (
    <ul
      className={cx(
        'my-3 pl-6',
        className?.includes('contains-task-list') ? 'list-none pl-1' : 'list-disc',
        className,
      )}
      {...p}
    />
  ),
  ol: ({ node: _, ...p }) => <ol className="my-3 list-decimal pl-6" {...p} />,
  li: ({ node: _, ...p }) => (
    <li className="my-1 [&>input]:mr-2 [&>input]:align-middle [&>input]:accent-signal" {...p} />
  ),
  a: ({ node: _, href, children, ...p }) => {
    if (href?.startsWith('#')) {
      let anchor = href.slice(1)
      try {
        anchor = decodeURIComponent(anchor)
      } catch {
        // Keep it as written.
      }
      return (
        <a href={href} data-goto={anchor} className={linkClass} {...p}>
          {children}
        </a>
      )
    }
    if (href && /^(https?:|mailto:)/i.test(href)) {
      return (
        <a href={href} target="_blank" rel="noreferrer noopener" className={linkClass} {...p}>
          {children}
        </a>
      )
    }
    // A link to another file in the repository: the explorer opens those.
    return (
      <span className="underline decoration-line-strong underline-offset-2" title={href}>
        {children}
      </span>
    )
  },
  blockquote: ({ node: _, ...p }) => (
    <blockquote className="mx-0 my-4 border-l-2 border-line-strong pl-4 text-ink-muted" {...p} />
  ),
  hr: ({ node: _, ...p }) => <hr className="my-6 border-0 border-t border-line" {...p} />,
  pre: ({ node: _, ...p }) => (
    <pre
      className="my-4 overflow-x-auto rounded-sm border border-line bg-surface-sunken p-3 font-mono text-code"
      {...p}
    />
  ),
  code: ({ node: _, className, ...p }) =>
    className ? (
      <code className={className} {...p} />
    ) : (
      <code
        className="rounded-sm border border-line-subtle bg-surface-sunken px-1 py-px font-mono text-[0.9em] [pre_&]:border-0 [pre_&]:bg-transparent [pre_&]:p-0"
        {...p}
      />
    ),
  table: ({ node: _, ...p }) => (
    <div className="my-4 overflow-x-auto">
      <table className="border-collapse text-body-sm" {...p} />
    </div>
  ),
  th: ({ node: _, ...p }) => (
    <th className="border border-line bg-surface-raised px-3 py-1.5 text-left font-semibold" {...p} />
  ),
  td: ({ node: _, ...p }) => <td className="border border-line px-3 py-1.5 align-top" {...p} />,
  img: ({ node: _, src, alt }) => <Picture src={typeof src === 'string' ? src : undefined} alt={alt} />,
  sup: ({ node: _, ...p }) => <sup className="text-[0.75em]" {...p} />,
}

// Addresses are kept as written: the link and picture components above decide what each one may do.
const keepUrl = (url: string) => url

const rehypePlugins = [
  [rehypeKatex, KATEX_LIMITS],
  [rehypeHighlight, { detect: false }],
  rehypeLandmarks,
] as const

/**
 * Markdown drawn in the reading voice, without a page around it: GitHub-flavoured, with math typeset and
 * code highlighted. Raw HTML is not rendered, and pictures come only from `pictures`. A notebook's Markdown
 * cells use it directly; `MarkdownDocument` puts it on a page.
 */
export const MarkdownBody = memo(function MarkdownBody({
  source,
  pictures,
}: {
  source: string
  pictures: Pictures
}) {
  return (
    <PicturesContext.Provider value={pictures}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        // biome-ignore lint/suspicious/noExplicitAny: the plugin list's tuple types are wider than unified's
        rehypePlugins={rehypePlugins as any}
        components={components}
        urlTransform={keepUrl}
      >
        {source}
      </ReactMarkdown>
    </PicturesContext.Provider>
  )
})

/**
 * A Markdown file as a page: GitHub-flavoured (tables, task lists, footnotes, strikethrough), with math
 * (`$…$`, `$$…$$`) typeset and code highlighted. Raw HTML in the file is not rendered, and pictures come
 * from the repository only. Blocks carry their source line, as the LaTeX page's do.
 */
export const MarkdownDocument = memo(function MarkdownDocument({
  source,
  pictures,
  children,
}: {
  source: string
  pictures: Pictures
  children?: ReactNode
}) {
  const { frontMatter, body } = useMemo(() => splitFrontMatter(source), [source])
  return (
    <article className="astra-md mx-auto box-border w-full max-w-[820px] min-w-0 break-words px-10 py-10 text-body text-ink">
      {children}
      {frontMatter !== null ? (
        <pre
          data-line={1}
          data-front-matter=""
          className="mt-0 mb-6 overflow-x-auto rounded-sm border border-line bg-surface-sunken p-3 font-mono text-code text-ink-muted"
        >
          {frontMatter}
        </pre>
      ) : null}
      <MarkdownBody source={body} pictures={pictures} />
    </article>
  )
})
