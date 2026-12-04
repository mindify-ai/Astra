import { cx, Data, KVList, Spec } from '@astra/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import { PreviewError, PreviewFrame, ToolButton } from '../frame'
import { type Book, chapterContent } from './epub'
import { Rich } from './Rich'
import type { ViewProps } from './viewProps'

const SIZES = [0.85, 1, 1.15, 1.3, 1.5]
const anchorId = (anchor: string) => `book-${anchor}`

/** An EPUB book, one chapter at a time, with its table of contents beside it. */
export function BookView({ label, model }: ViewProps<Book>) {
  const [chapter, setChapter] = useState(0)
  const [anchor, setAnchor] = useState<string | null>(null)
  const [size, setSize] = useState(1)
  const scroller = useRef<HTMLDivElement | null>(null)
  const content = useMemo(() => {
    try {
      return { nodes: chapterContent(model, chapter), error: null }
    } catch (err) {
      return { nodes: [], error: err instanceof Error ? err.message : String(err) }
    }
  }, [model, chapter])

  // A new chapter starts at its top, or at the place a link pointed to.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the place changes, not on every render
  useEffect(() => {
    const target = anchor ? document.getElementById(anchorId(anchor)) : null
    if (target) target.scrollIntoView?.({ block: 'start' })
    else scroller.current?.scrollTo?.({ top: 0 })
  }, [chapter, anchor])

  const go = (index: number, to: string | null = null) => {
    if (index < 0 || index >= model.chapters.length) return
    setChapter(index)
    setAnchor(to)
  }
  const at = SIZES.indexOf(size)
  const count = model.chapters.length

  return (
    <PreviewFrame
      label={label}
      asideLabel="Book details"
      toolbar={
        <>
          <span className="flex items-center gap-1">
            <ToolButton disabled={chapter === 0} onClick={() => go(chapter - 1)}>
              PREVIOUS
            </ToolButton>
            <Spec>
              {chapter + 1} / {count}
            </Spec>
            <ToolButton disabled={chapter >= count - 1} onClick={() => go(chapter + 1)}>
              NEXT
            </ToolButton>
          </span>
          <span className="flex items-center">
            <ToolButton
              label="Smaller text"
              disabled={at <= 0}
              onClick={() => setSize(SIZES[at - 1] ?? size)}
            >
              A−
            </ToolButton>
            <ToolButton
              label="Larger text"
              disabled={at >= SIZES.length - 1}
              onClick={() => setSize(SIZES[at + 1] ?? size)}
            >
              A+
            </ToolButton>
          </span>
        </>
      }
      aside={
        <>
          {model.cover ? (
            <img
              src={model.cover}
              alt={`Cover of ${model.title}`}
              className="h-auto w-32 border border-line"
            />
          ) : null}
          <div>
            <Spec as="h4" className="m-0 mb-2">
              BOOK
            </Spec>
            <KVList
              dense
              items={[
                { k: 'Title', v: <span className="text-body-sm">{model.title}</span> },
                ...(model.author
                  ? [{ k: 'Author', v: <span className="text-body-sm">{model.author}</span> }]
                  : []),
                ...(model.language ? [{ k: 'Language', v: <Data>{model.language}</Data> }] : []),
                { k: 'Sections', v: <Data>{count}</Data> },
              ]}
            />
          </div>
          <nav aria-label="Contents">
            <Spec as="h4" className="m-0 mb-2">
              CONTENTS
            </Spec>
            <ul className="m-0 flex list-none flex-col p-0">
              {model.toc.map((entry, i) => {
                const current = entry.chapter === chapter
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a table of contents keeps its order
                  <li key={i}>
                    <button
                      type="button"
                      aria-current={current ? 'true' : undefined}
                      onClick={() => go(entry.chapter, entry.anchor)}
                      style={{ paddingLeft: `${entry.depth * 12}px` }}
                      className={cx(
                        'block w-full truncate border-0 bg-transparent py-1 pr-0 text-left text-body-sm hover:text-ink',
                        current ? 'text-ink' : 'text-ink-muted',
                      )}
                    >
                      {entry.title}
                    </button>
                  </li>
                )
              })}
            </ul>
          </nav>
        </>
      }
    >
      <div ref={scroller} className="min-h-0 grow overflow-auto">
        {content.error ? (
          <PreviewError title="This chapter couldn't be shown.">{content.error}</PreviewError>
        ) : (
          <article
            aria-label={model.chapters[chapter]?.title}
            style={{ zoom: size }}
            className="mx-auto box-border min-h-full max-w-[720px] border-x border-line bg-surface px-12 py-12 text-body"
          >
            <Rich
              nodes={content.nodes}
              anchorId={anchorId}
              onNavigate={(to) => {
                const hash = to.indexOf('#')
                go(Number(to.slice(0, hash)), to.slice(hash + 1) || null)
              }}
            />
          </article>
        )}
      </div>
    </PreviewFrame>
  )
}
