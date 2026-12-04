import { cx, Spec } from '@astra/ui'
import { createElement, type ReactNode } from 'react'
import type { RichNode, Tag } from './html'

/** How each element of a sanitized tree is drawn, in the reading voice. */
const classes: Partial<Record<Tag, string>> = {
  p: 'my-3',
  div: '',
  h1: 'mt-8 mb-3 text-title first:mt-0',
  h2: 'mt-6 mb-2 text-heading',
  h3: 'mt-5 mb-2 text-body font-semibold',
  h4: 'mt-4 mb-1 text-body font-semibold',
  h5: 'mt-4 mb-1 text-body-sm font-semibold',
  h6: 'mt-4 mb-1 text-body-sm font-semibold',
  ul: 'my-3 list-disc pl-6',
  ol: 'my-3 list-decimal pl-6',
  li: 'my-1',
  dl: 'my-3',
  dt: 'font-semibold',
  dd: 'mb-2 ml-6',
  blockquote: 'my-3 border-l border-line-strong pl-4 text-ink-muted',
  pre: 'my-3 overflow-x-auto rounded-sm border border-line bg-surface-sunken p-3 font-mono text-code',
  code: 'font-mono text-code',
  small: 'text-body-sm',
  mark: 'bg-selection-match text-ink',
  hr: 'my-6 border-0 border-t border-line',
  table: 'my-3 border-collapse text-body-sm',
  td: 'border border-line px-2 py-1 align-top',
  th: 'border border-line bg-surface-alt px-2 py-1 text-left align-top font-semibold',
  caption: 'mb-1 text-body-sm text-ink-muted',
  figure: 'mx-0 my-4',
  figcaption: 'mt-1 text-body-sm text-ink-muted',
  a: 'text-ink underline underline-offset-2',
}

/**
 * Draws a sanitized tree as React elements. Nothing from the file reaches the page as markup; links leave
 * the app in a new window, and links inside the document call `onNavigate`.
 */
export function Rich({
  nodes,
  onNavigate,
  anchorId,
}: {
  nodes: readonly RichNode[]
  onNavigate?: (to: string) => void
  /** Turns an anchor in the file into an element id, so the viewer can scroll to it. */
  anchorId?: (anchor: string) => string
}) {
  const draw = (node: RichNode, key: number): ReactNode => {
    if (typeof node === 'string') return node
    const id = node.anchor && anchorId ? anchorId(node.anchor) : undefined
    const children = node.children.length > 0 ? node.children.map(draw) : undefined
    switch (node.tag) {
      case 'br':
        return <br key={key} />
      case 'hr':
        return <hr key={key} className={classes.hr} />
      case 'img':
        return node.src ? (
          <img key={key} id={id} src={node.src} alt={node.alt ?? ''} className="h-auto max-w-full" />
        ) : (
          <Spec key={key} className="inline-block border border-line px-2 py-1">
            {node.alt ? `PICTURE NOT LOADED · ${node.alt}` : 'PICTURE NOT LOADED'}
          </Spec>
        )
      case 'a':
        if (node.href) {
          return (
            <a
              key={key}
              id={id}
              href={node.href}
              target="_blank"
              rel="noopener noreferrer"
              className={classes.a}
            >
              {children}
            </a>
          )
        }
        if (node.to !== undefined && onNavigate) {
          const to = node.to
          return (
            <a
              key={key}
              id={id}
              href={`#${to}`}
              onClick={(e) => {
                e.preventDefault()
                onNavigate(to)
              }}
              className={classes.a}
            >
              {children}
            </a>
          )
        }
        return (
          <span key={key} id={id}>
            {children}
          </span>
        )
      case 'td':
      case 'th':
        return createElement(
          node.tag,
          { key, id, colSpan: node.colSpan, rowSpan: node.rowSpan, className: classes[node.tag] },
          children,
        )
      case 'ol':
        return (
          <ol key={key} id={id} start={node.start} className={classes.ol}>
            {children}
          </ol>
        )
      default:
        return createElement(node.tag, { key, id, className: cx(classes[node.tag]) || undefined }, children)
    }
  }
  return <>{nodes.map(draw)}</>
}
