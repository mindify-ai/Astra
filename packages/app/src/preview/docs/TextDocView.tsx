import { cx, Data, KVList, Spec } from '@astra/ui'
import { useMemo, useState } from 'react'
import { PreviewFrame, ToolButton } from '../frame'
import {
  type DocBlock,
  type DocParagraph,
  isEdited,
  joinParagraph,
  listMarkers,
  paragraphs,
  runsOf,
  setParagraphText,
  splitParagraph,
  type TextDocument,
} from './docx'
import { ParagraphText, useEditing } from './ParagraphText'
import type { ViewProps } from './viewProps'

const levelClass = ['', 'text-title', 'text-heading', 'text-body font-semibold', 'text-body font-semibold']
const alignClass = { start: 'text-left', center: 'text-center', end: 'text-right', justify: 'text-justify' }
const SIZES = [0.85, 1, 1.15, 1.3, 1.5]

const voice = (p: DocParagraph): string => {
  if (p.role === 'title') return 'text-title'
  if (p.role === 'subtitle') return 'text-lead text-ink-muted'
  if (p.role === 'quote') return 'border-l border-line-strong pl-4 text-ink-muted'
  return p.level > 0 ? (levelClass[p.level] ?? 'text-body-sm font-semibold') : ''
}

const gap = (p: DocParagraph): string => {
  if (p.role === 'title') return 'mt-2 mb-1'
  if (p.level === 1) return 'mt-8 mb-3 first:mt-0'
  if (p.level > 1) return 'mt-6 mb-2 first:mt-0'
  return p.list ? 'my-1' : 'my-3'
}

/** A Word document as a reading column. In a .docx, clicking a paragraph edits its text in place. */
export function TextDocView({ label, model, onChange, tools }: ViewProps<TextDocument>) {
  const [editing, setEditing] = useEditing()
  const [size, setSize] = useState(1)
  const all = useMemo(() => paragraphs(model.blocks), [model.blocks])
  const markers = useMemo(() => listMarkers(model.blocks), [model.blocks])
  const stats = useMemo(() => {
    const text = all.map((p) => p.text).join(' ')
    return {
      words: text.split(/\s+/).filter(Boolean).length,
      characters: all.reduce((n, p) => n + p.text.length, 0),
      tables: model.blocks.filter((b) => b.kind === 'table').length,
      edited: all.filter(isEdited).length,
    }
  }, [all, model.blocks])
  const headings = all.filter((p) => (p.level > 0 || p.role === 'title') && p.text.trim() !== '')
  const readOnly = model.readOnly

  const paragraph = (p: DocParagraph) => {
    const marker = markers.get(p.id)
    const at = all.indexOf(p)
    const body = (
      <ParagraphText
        id={p.id}
        text={p.text}
        runs={runsOf(p)}
        label={p.level > 0 ? `Heading ${p.level}` : 'Paragraph'}
        readOnly={readOnly}
        editing={editing}
        onEditing={setEditing}
        onText={(text) => onChange(setParagraphText(model, p.id, text), `text:${p.id}`)}
        onSplit={(offset) => {
          const next = splitParagraph(model, p.id, offset)
          onChange(next.doc)
          setEditing({ id: next.id, caret: 0 })
        }}
        onJoin={() => {
          const next = joinParagraph(model, p.id)
          if (!next) return
          onChange(next.doc)
          setEditing({ id: next.id, caret: next.caret })
        }}
        onLeave={(direction) => {
          const to = all[at + direction]
          if (to) setEditing({ id: to.id, caret: direction < 0 ? to.text.length : 0 })
        }}
        className={cx('min-w-0 grow', voice(p), alignClass[p.align])}
      />
    )
    return (
      <div key={p.id} id={`doc-${p.id}`} className={gap(p)}>
        {p.pageBreak ? (
          <div className="my-6 flex items-center gap-3">
            <span className="h-px grow bg-line" />
            <Spec>PAGE BREAK</Spec>
            <span className="h-px grow bg-line" />
          </div>
        ) : null}
        {p.level > 0 ? (
          // biome-ignore lint/a11y/useSemanticElements: the heading's text turns into a field when edited, which an <h2> can't hold
          <div role="heading" aria-level={Math.min(p.level + 1, 6)}>
            {body}
          </div>
        ) : p.list ? (
          <div className="flex gap-2" style={{ paddingLeft: `${p.list.depth * 24 + 8}px` }}>
            <span aria-hidden="true" className="w-6 shrink-0 text-right text-ink-muted tabular-nums">
              {marker}
            </span>
            {body}
          </div>
        ) : (
          body
        )}
      </div>
    )
  }

  const block = (b: DocBlock) => {
    if (b.kind === 'paragraph') return paragraph(b)
    return (
      <div key={b.id} className="my-4 overflow-x-auto">
        <table className="w-full border-collapse text-body-sm">
          <tbody>
            {b.rows.map((row, r) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a table's rows keep their order
              <tr key={r}>
                {row.map((cell) => (
                  <td
                    key={cell.id}
                    colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}
                    rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                    className="border border-line px-2 py-1 align-top [&>div]:my-0.5"
                  >
                    {cell.blocks.map(block)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  const at = SIZES.indexOf(size)
  return (
    <PreviewFrame
      label={label}
      asideLabel="Document details"
      toolbar={
        <>
          {tools}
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
          <div>
            <Spec as="h4" className="m-0 mb-2">
              DOCUMENT
            </Spec>
            <KVList
              dense
              items={[
                ...(model.title
                  ? [{ k: 'Title', v: <span className="text-body-sm">{model.title}</span> }]
                  : []),
                ...(model.author
                  ? [{ k: 'Author', v: <span className="text-body-sm">{model.author}</span> }]
                  : []),
                { k: 'Words', v: <Data>{stats.words}</Data> },
                { k: 'Characters', v: <Data>{stats.characters}</Data> },
                { k: 'Paragraphs', v: <Data>{all.length}</Data> },
                { k: 'Tables', v: <Data>{stats.tables}</Data> },
                ...(readOnly ? [] : [{ k: 'Edited paragraphs', v: <Data>{stats.edited}</Data> }]),
              ]}
            />
          </div>
          {readOnly ? (
            <p className="m-0 text-body-sm text-ink-muted">
              Word 97–2003 files open read-only. Save the file as .docx in Word to edit it here.
            </p>
          ) : (
            <p className="m-0 text-body-sm text-ink-muted">
              Click a paragraph to edit its text. Enter starts a new paragraph; Backspace at the start joins
              it to the one before. Formatting is kept wherever the text isn’t changed.
            </p>
          )}
          {headings.length > 0 ? (
            <nav aria-label="Outline">
              <Spec as="h4" className="m-0 mb-2">
                OUTLINE
              </Spec>
              <ul className="m-0 flex list-none flex-col p-0">
                {headings.slice(0, 200).map((h) => (
                  <li key={h.id}>
                    <button
                      type="button"
                      onClick={() =>
                        document.getElementById(`doc-${h.id}`)?.scrollIntoView?.({ block: 'start' })
                      }
                      style={{ paddingLeft: `${Math.max(0, h.level - 1) * 12}px` }}
                      className="block w-full truncate border-0 bg-transparent py-1 pr-0 text-left text-body-sm text-ink-muted hover:text-ink"
                    >
                      {h.text}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
          <Kept items={model.kept} />
        </>
      }
    >
      <div className="min-h-0 grow overflow-auto">
        <article
          style={{ zoom: size }}
          className="mx-auto box-border min-h-full max-w-[816px] border-x border-line bg-surface px-12 py-12 text-body"
        >
          {model.blocks.length === 0 ? (
            <p className="m-0 text-ink-muted">This document has no text.</p>
          ) : (
            model.blocks.map(block)
          )}
        </article>
      </div>
    </PreviewFrame>
  )
}

/** What the file holds that the view doesn't draw, so nobody thinks it was lost. */
export function Kept({ items }: { items: readonly string[] }) {
  if (items.length === 0) return null
  return (
    <div>
      <Spec as="h4" className="m-0 mb-2">
        ALSO IN THIS FILE
      </Spec>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-body-sm text-ink-muted">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p className="mt-2 mb-0 text-body-sm text-ink-muted">
        Not shown here, and kept as they are when you save.
      </p>
    </div>
  )
}
