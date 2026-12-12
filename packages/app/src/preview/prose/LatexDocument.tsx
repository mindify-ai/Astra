import { cx } from '@astra/ui'
import { createContext, type MouseEvent, memo, useContext, useMemo } from 'react'
import { type Block, FLOAT_NAMES, type Inline, type TexDoc } from './latex'
import { Tex } from './math'

/** KaTeX's text face is Computer Modern, so the page reads like the PDF TeX would make. */
export const TEX_FONT = 'KaTeX_Main, "Times New Roman", Times, serif'

/** A picture the document includes: its address once read, null when it can't be shown, undefined while loading. */
export type Pictures = Readonly<Record<string, string | null | undefined>>

interface Shared {
  macros: Record<string, string>
  pictures: Pictures
}
const SharedContext = createContext<Shared>({ macros: {}, pictures: {} })

const STYLES: Record<string, string> = {
  bold: 'font-bold',
  italic: 'italic',
  mono: 'font-mono text-[0.88em]',
  smallcaps: '[font-variant:small-caps]',
  sans: 'font-sans',
  underline: 'underline',
  strike: 'line-through',
  small: 'text-[0.85em]',
  large: 'text-[1.25em]',
}

/** Links a document may open: nothing that could run script. */
export const safeHref = (href: string | null) =>
  href && /^(https?:|mailto:)/i.test(href.trim()) ? href.trim() : null

const linkClass = 'cursor-pointer text-signal no-underline hover:underline'

function Picture({ path, width }: { path: string; width: number | null }) {
  const { pictures } = useContext(SharedContext)
  const src = pictures[path]
  if (!src) {
    return (
      <span className="inline-block border border-dashed border-line-strong px-3 py-2 font-mono text-code text-ink-muted">
        {src === undefined ? `Loading ${path}…` : `${path} can't be shown here`}
      </span>
    )
  }
  return (
    <img
      src={src}
      alt={path}
      className="inline-block max-w-full align-middle"
      style={width ? { width: `${width * 100}%` } : undefined}
    />
  )
}

function Inlines({ nodes }: { nodes: readonly Inline[] }) {
  const { macros } = useContext(SharedContext)
  return nodes.map((n, i) => {
    const key = i
    switch (n.type) {
      case 'text':
        return n.text
      case 'styled':
        if (n.style === 'sup' || n.style === 'sub') {
          const Tag = n.style
          return (
            <Tag key={key}>
              <Inlines nodes={n.children} />
            </Tag>
          )
        }
        return (
          <span key={key} className={STYLES[n.style]}>
            <Inlines nodes={n.children} />
          </span>
        )
      case 'math':
        return <Tex key={key} tex={n.tex} macros={macros} />
      case 'code':
        return (
          <code key={key} className="font-mono text-[0.88em]">
            {n.text}
          </code>
        )
      case 'link': {
        const href = safeHref(n.href)
        if (href) {
          return (
            <a key={key} href={href} target="_blank" rel="noreferrer noopener" className={linkClass}>
              <Inlines nodes={n.children} />
            </a>
          )
        }
        if (n.anchor) {
          return (
            <a key={key} href={`#${n.anchor}`} data-goto={n.anchor} className={linkClass}>
              <Inlines nodes={n.children} />
            </a>
          )
        }
        return <Inlines key={key} nodes={n.children} />
      }
      case 'image':
        return <Picture key={key} path={n.path} width={n.width} />
      case 'footnote':
        return (
          <sup key={key}>
            <a href={`#fn-${n.number}`} data-goto={`fn-${n.number}`} className={linkClass}>
              {n.number}
            </a>
          </sup>
        )
      case 'anchor':
        return <span key={key} data-anchor={n.anchor} />
      case 'break':
        return <br key={key} />
      default:
        return (
          <span key={key} className="font-bold text-danger" title="This has no target in the document">
            {n.text}
          </span>
        )
    }
  })
}

const HEADINGS = [
  'mt-10 mb-4 text-[1.75em] leading-tight font-bold',
  'mt-8 mb-3 text-[1.4em] leading-snug font-bold',
  'mt-6 mb-2 text-[1.17em] leading-snug font-bold',
  'mt-5 mb-2 font-bold',
  'mt-4 mb-1 font-bold',
]

function Blocks({ blocks, doc }: { blocks: readonly Block[]; doc: TexDoc }) {
  return blocks.map((b, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: blocks are redrawn in order as the source changes
    <BlockView key={i} block={b} doc={doc} />
  ))
}

/** The head of a theorem ("Theorem 2.1 (Convergence).") runs into its first paragraph, as in print. */
function TheoremView({ block, doc }: { block: Extract<Block, { type: 'theorem' }>; doc: TexDoc }) {
  const head = (
    <span className={cx('not-italic', block.proof ? 'italic' : 'font-bold')}>
      {block.name}
      {block.number ? ` ${block.number}` : ''}
      {block.note ? (
        <span className="font-normal">
          {' ('}
          <Inlines nodes={block.note} />
          {')'}
        </span>
      ) : null}
      {'. '}
    </span>
  )
  const [first, ...rest] = block.blocks
  return (
    <div
      data-line={block.line ?? undefined}
      data-anchor={block.anchor}
      className={cx('my-4', block.italic && 'italic')}
    >
      {first?.type === 'paragraph' ? (
        <p className="my-3">
          {head}
          <Inlines nodes={first.children} />
        </p>
      ) : (
        <p className="my-3">{head}</p>
      )}
      <Blocks blocks={first?.type === 'paragraph' ? rest : block.blocks} doc={doc} />
      {block.proof ? (
        <div aria-hidden="true" className="-mt-2 text-right not-italic">
          ∎
        </div>
      ) : null}
    </div>
  )
}

const BlockView = memo(function BlockView({ block: b, doc }: { block: Block; doc: TexDoc }) {
  const { macros } = useContext(SharedContext)
  const line = 'line' in b ? (b.line ?? undefined) : undefined
  switch (b.type) {
    case 'heading': {
      const Tag = (['h2', 'h2', 'h3', 'h4', 'h5'] as const)[b.level] ?? 'h5'
      return (
        <Tag data-line={line} data-anchor={b.anchor} className={HEADINGS[b.level] ?? HEADINGS[4]}>
          {b.number ? <span className="mr-[0.8em]">{b.number}</span> : null}
          <Inlines nodes={b.children} />
        </Tag>
      )
    }
    case 'paragraph':
      return (
        <p data-line={line} className="my-3">
          <Inlines nodes={b.children} />
        </p>
      )
    case 'math':
      return (
        <div data-line={line} className="my-4 overflow-x-auto overflow-y-hidden py-1 text-center">
          {b.anchors.map((a) => (
            <span key={a} data-anchor={a} />
          ))}
          <Tex tex={b.tex} display macros={macros} />
        </div>
      )
    case 'list': {
      const described = b.items.some((i) => i.label !== null)
      const List = b.ordered ? 'ol' : 'ul'
      return (
        <List
          data-line={line}
          className={cx('my-3 pl-8', described ? 'list-none' : b.ordered ? 'list-decimal' : 'list-disc')}
        >
          {b.items.map((item, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: items are redrawn in order
            <li key={i} className="my-1 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">
              {item.label ? (
                <span className="-ml-8 mr-2 font-bold">
                  <Inlines nodes={item.label} />
                </span>
              ) : null}
              {item.label && item.blocks[0]?.type === 'paragraph' ? (
                <>
                  <Inlines nodes={item.blocks[0].children} />
                  <Blocks blocks={item.blocks.slice(1)} doc={doc} />
                </>
              ) : (
                <Blocks blocks={item.blocks} doc={doc} />
              )}
            </li>
          ))}
        </List>
      )
    }
    case 'quote':
      return (
        <blockquote data-line={line} className="mx-8 my-4">
          <Blocks blocks={b.blocks} doc={doc} />
        </blockquote>
      )
    case 'align':
      return (
        <div
          data-line={line}
          className={b.align === 'center' ? 'text-center' : b.align === 'right' ? 'text-right' : 'text-left'}
        >
          <Blocks blocks={b.blocks} doc={doc} />
        </div>
      )
    case 'code':
      return (
        <pre
          data-line={line}
          className="my-4 overflow-x-auto border border-line bg-surface-sunken p-3 text-left font-mono text-code not-italic"
        >
          {b.text}
        </pre>
      )
    case 'float': {
      const caption = b.caption ? (
        <figcaption className="max-w-[90%] text-[0.92em]">
          {b.number ? (
            <span className={b.sub ? undefined : 'font-bold'}>
              {b.sub ? `(${b.number}) ` : `${FLOAT_NAMES[b.kind]} ${b.number}: `}
            </span>
          ) : null}
          <Inlines nodes={b.caption} />
        </figcaption>
      ) : null
      return (
        <figure
          data-line={line}
          data-anchor={b.anchor ?? undefined}
          className={cx(
            'flex flex-col items-center gap-2 text-center',
            b.sub ? 'm-2 inline-flex' : 'mx-0 my-6',
          )}
        >
          {b.kind === 'table' ? caption : null}
          <div className="max-w-full">
            <Blocks blocks={b.blocks} doc={doc} />
          </div>
          {b.kind === 'table' ? null : caption}
        </figure>
      )
    }
    case 'table':
      return (
        <div data-line={line} className="my-3 overflow-x-auto">
          <table className="mx-auto border-collapse">
            <tbody>
              {b.rows.map((row, r) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows are redrawn in order
                <tr key={r} className={cx(row.rule && 'border-t border-ink')}>
                  {row.cells.map((cell, c) => (
                    <td
                      // biome-ignore lint/suspicious/noArrayIndexKey: cells are redrawn in order
                      key={c}
                      colSpan={cell.span > 1 ? cell.span : undefined}
                      className={cx(
                        'px-3 py-1 align-top',
                        cell.align === 'center'
                          ? 'text-center'
                          : cell.align === 'right'
                            ? 'text-right'
                            : 'text-left',
                      )}
                    >
                      <Inlines nodes={cell.children} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            {b.ruleBelow ? (
              <tfoot aria-hidden="true">
                <tr className="border-t border-ink">
                  <td />
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
      )
    case 'theorem':
      return <TheoremView block={b} doc={doc} />
    case 'abstract':
      return (
        <section data-line={line} aria-label="Abstract" className="mx-8 my-6 text-[0.92em]">
          <p className="my-2 text-center font-bold">Abstract</p>
          <Blocks blocks={b.blocks} doc={doc} />
        </section>
      )
    case 'title':
      return (
        <header data-line={line} className="mb-8 flex flex-col items-center gap-3 text-center">
          {doc.title ? (
            <h1 className="m-0 text-[1.9em] leading-tight font-normal">
              <Inlines nodes={doc.title} />
            </h1>
          ) : null}
          {doc.authors.length > 0 ? (
            <div className="flex flex-wrap justify-center gap-x-10 gap-y-2 text-[1.15em]">
              {doc.authors.map((author, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: authors are listed in order
                <div key={i}>
                  <Inlines nodes={author} />
                </div>
              ))}
            </div>
          ) : null}
          {doc.date ? (
            <div className="text-[1.1em]">
              <Inlines nodes={doc.date} />
            </div>
          ) : null}
        </header>
      )
    case 'toc':
      return (
        <nav data-line={line} aria-label="Contents" className="my-6">
          <p className="my-2 text-[1.4em] font-bold">Contents</p>
          <ul className="m-0 list-none p-0">
            {doc.outline.map((entry) => (
              <li key={entry.anchor} style={{ paddingLeft: `${Math.max(0, entry.level - 1) * 1.5}em` }}>
                <a href={`#${entry.anchor}`} data-goto={entry.anchor} className={linkClass}>
                  {entry.number ? `${entry.number} ` : ''}
                  {entry.title}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      )
    case 'bibliography':
      return (
        <section data-line={line} aria-label={b.title}>
          <h2 className={HEADINGS[1]}>{b.title}</h2>
          {b.entries.length === 0 ? (
            <p className="my-3 font-sans text-body-sm text-ink-muted">No references are cited yet.</p>
          ) : (
            <ol className="m-0 list-none p-0">
              {b.entries.map((entry) => (
                <li key={entry.anchor} data-anchor={entry.anchor} className="my-2 flex gap-3 text-left">
                  {entry.label ? <span className="shrink-0">{entry.label}</span> : null}
                  <span className={entry.label ? undefined : 'pl-6 -indent-6'}>
                    <Inlines nodes={entry.children} />
                  </span>
                </li>
              ))}
            </ol>
          )}
        </section>
      )
    case 'placeholder':
      return (
        <p
          data-line={line}
          className="my-4 border border-dashed border-line-strong p-4 text-center font-sans text-body-sm text-ink-muted not-italic"
        >
          {b.text}
        </p>
      )
  }
})

/**
 * A LaTeX document as the live preview draws it: typeset like the page TeX would make, in the app's colours.
 * Blocks carry the source line they came from (`data-line`), and links inside the document carry where they
 * go (`data-goto`, matched by a `data-anchor`); the pane that holds this scrolls for both.
 */
export function LatexDocument({ doc, pictures }: { doc: TexDoc; pictures: Pictures }) {
  // The same object while the macros are the same, so unchanged formulas aren't typeset again.
  const macrosKey = JSON.stringify(doc.macros)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the macros
  const macros = useMemo(() => doc.macros, [macrosKey])
  const shared = useMemo(() => ({ macros, pictures }), [macros, pictures])
  return (
    <SharedContext.Provider value={shared}>
      <article
        lang="en"
        style={{ fontFamily: TEX_FONT }}
        className="mx-auto box-border w-full max-w-[820px] hyphens-auto px-10 py-10 text-justify text-[17px] leading-[1.5] text-ink [&_.katex]:text-[1em]"
      >
        <Blocks blocks={doc.blocks} doc={doc} />
        {doc.footnotes.length > 0 ? (
          <section aria-label="Footnotes" className="mt-10 border-t border-line pt-3 text-left text-[0.88em]">
            <ol className="m-0 list-none p-0">
              {doc.footnotes.map((note, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: footnotes are numbered in order
                <li key={i} data-anchor={`fn-${i + 1}`} className="my-1 flex gap-2">
                  <sup className="shrink-0 pt-2">{i + 1}</sup>
                  <span>
                    <Inlines nodes={note} />
                  </span>
                </li>
              ))}
            </ol>
          </section>
        ) : null}
      </article>
    </SharedContext.Provider>
  )
}

/** Scrolls to the place a link inside the document points at, instead of changing the page's address. */
export function followLink(event: MouseEvent<HTMLElement>): void {
  const link = (event.target as HTMLElement).closest?.('[data-goto]')
  if (!link) return
  event.preventDefault()
  const anchor = (link.getAttribute('data-goto') ?? '').replace(/["\\]/g, '\\$&')
  event.currentTarget.querySelector(`[data-anchor="${anchor}"]`)?.scrollIntoView?.({ block: 'center' })
}
