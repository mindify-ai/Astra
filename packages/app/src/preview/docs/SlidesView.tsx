import { cx, Data, KVList, Spec } from '@astra/ui'
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { PreviewFrame, ToolButton } from '../frame'
import { type Editing, ParagraphText, useEditing } from './ParagraphText'
import {
  type Box,
  type Deck,
  joinSlideParagraph,
  runsOfSlide,
  type Slide,
  type SlideParagraph,
  type SlideShape,
  setSlideText,
  splitSlideParagraph,
  type TextBody,
} from './pptx'
import { Kept } from './TextDocView'
import type { ViewProps } from './viewProps'

const anchorClass = { top: 'justify-start', middle: 'justify-center', bottom: 'justify-end' }
const alignClass = { start: 'text-left', center: 'text-center', end: 'text-right', justify: 'text-justify' }

const place = (box: Box): CSSProperties => ({
  left: box.x,
  top: box.y,
  width: box.w,
  height: box.h,
  transform: box.rotation ? `rotate(${box.rotation}deg)` : undefined,
})

/** What editing a slide's text needs; absent in thumbnails and in the master's own shapes. */
interface Edit {
  editing: Editing | null
  setEditing: (editing: Editing | null, from?: string) => void
  deck: Deck
  onChange: (deck: Deck, burst?: string) => void
}

function Body({ body, edit, locked }: { body: TextBody; edit: Edit | null; locked: boolean }) {
  // A running number counts the numbered paragraphs before it at the same level.
  const numbers = new Map<string, number>()
  const counters: number[] = []
  for (const p of body.paragraphs) {
    if (p.bullet !== '#') {
      counters.length = Math.min(counters.length, p.level)
      continue
    }
    counters.length = p.level + 1
    counters[p.level] = (counters[p.level] ?? 0) + 1
    numbers.set(p.id, counters[p.level] as number)
  }
  const paragraph = (p: SlideParagraph, i: number) => {
    const style: CSSProperties = {
      fontSize: `${p.size}pt`,
      color: p.color,
      fontWeight: p.bold ? 600 : 400,
      lineHeight: 1.2,
    }
    const readOnly = !edit || locked
    const text = (
      <ParagraphText
        id={p.id}
        text={p.text}
        runs={runsOfSlide(p)}
        label="Slide text"
        readOnly={readOnly}
        colors
        editing={edit?.editing ?? null}
        onEditing={edit?.setEditing ?? (() => {})}
        onText={(next) => edit?.onChange(setSlideText(edit.deck, p.id, next), `text:${p.id}`)}
        onSplit={(at) => {
          if (!edit) return
          const next = splitSlideParagraph(edit.deck, p.id, at)
          edit.onChange(next.deck)
          edit.setEditing({ id: next.id, caret: 0 })
        }}
        onJoin={() => {
          if (!edit) return
          const next = joinSlideParagraph(edit.deck, p.id)
          if (!next) return
          edit.onChange(next.deck)
          edit.setEditing({ id: next.id, caret: next.caret })
        }}
        onLeave={(direction) => {
          const to = body.paragraphs[i + direction]
          if (to && edit) edit.setEditing({ id: to.id, caret: direction < 0 ? to.text.length : 0 })
        }}
        // On a slide the hover wash would hide the slide's own colours; an outline marks the paragraph.
        className={cx(
          'min-w-0 grow hover:bg-transparent',
          readOnly ? '' : 'hover:outline hover:outline-1 hover:outline-signal',
        )}
        style={style}
      />
    )
    return (
      <div
        key={p.id}
        className={cx('flex', alignClass[p.align])}
        style={{ paddingLeft: p.level * 28, marginTop: i === 0 ? 0 : `${p.size * 0.25}pt` }}
      >
        {p.bullet ? (
          <span aria-hidden="true" className="shrink-0" style={{ ...style, width: `${p.size * 1.2}pt` }}>
            {p.bullet === '#' ? `${numbers.get(p.id)}.` : p.bullet}
          </span>
        ) : null}
        {text}
      </div>
    )
  }
  return <>{body.paragraphs.map(paragraph)}</>
}

function Shape({ shape, edit }: { shape: SlideShape; edit: Edit | null }): ReactNode {
  switch (shape.kind) {
    case 'text': {
      if (!shape.box) return null
      return (
        <div
          className={cx(
            'absolute box-border flex flex-col overflow-visible px-2 py-1',
            anchorClass[shape.body.anchor],
          )}
          style={{
            ...place(shape.box),
            background: shape.fill ?? undefined,
            border: shape.line ? `1px solid ${shape.line}` : undefined,
            borderRadius: shape.shape === 'ellipse' ? '50%' : shape.shape === 'round' ? 12 : undefined,
          }}
        >
          <Body body={shape.body} edit={edit} locked={shape.locked} />
        </div>
      )
    }
    case 'image':
      return shape.src ? (
        <img src={shape.src} alt={shape.alt} className="absolute block" style={place(shape.box)} />
      ) : (
        <Placeholder box={shape.box} label={shape.alt ? `PICTURE · ${shape.alt}` : 'PICTURE'} />
      )
    case 'table': {
      const total = shape.widths.reduce((a, b) => a + b, 0) || 1
      return (
        <table className="absolute border-collapse" style={{ ...place(shape.box), tableLayout: 'fixed' }}>
          <colgroup>
            {shape.widths.map((w, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: columns keep their order
              <col key={i} style={{ width: `${(w / total) * 100}%` }} />
            ))}
          </colgroup>
          <tbody>
            {shape.rows.map((row, r) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows keep their order
              <tr key={r} style={{ height: row.height }}>
                {row.cells.map((c, i) => (
                  <td
                    // biome-ignore lint/suspicious/noArrayIndexKey: cells keep their order
                    key={i}
                    colSpan={c.colSpan > 1 ? c.colSpan : undefined}
                    rowSpan={c.rowSpan > 1 ? c.rowSpan : undefined}
                    className="box-border border border-line-strong px-2 py-1 align-top"
                    style={{ background: c.fill ?? undefined }}
                  >
                    <Body body={c.body} edit={edit} locked={shape.locked} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )
    }
    case 'object':
      return <Placeholder box={shape.box} label={shape.label} />
  }
}

function Placeholder({ box, label }: { box: Box; label: string }) {
  return (
    <div
      className="absolute box-border flex items-center justify-center border border-dashed border-line-strong bg-surface-raised"
      style={place(box)}
    >
      <Spec className="px-2 text-center">{label}</Spec>
    </div>
  )
}

/** A slide at its own size in pixels, scaled to fit `width`. */
function SlideCanvas({
  deck,
  slide,
  width,
  edit,
}: {
  deck: Deck
  slide: Slide
  width: number
  edit: Edit | null
}) {
  const scale = width / deck.width
  return (
    <div
      className="relative shrink-0 overflow-hidden border border-line"
      style={{ width, height: deck.height * scale }}
    >
      <div
        className="absolute top-0 left-0 origin-top-left font-sans"
        style={{
          width: deck.width,
          height: deck.height,
          transform: `scale(${scale})`,
          background: slide.background,
          backgroundImage: slide.backgroundImage ? `url("${slide.backgroundImage}")` : undefined,
          backgroundSize: 'cover',
        }}
      >
        {slide.backdrop.map((s) => (
          <Shape key={s.id} shape={s} edit={null} />
        ))}
        {slide.shapes.map((s) => (
          <Shape key={s.id} shape={s} edit={edit} />
        ))}
      </div>
    </div>
  )
}

/** A deck read without its layout (a .ppt file): each slide's text, in order. */
function Outline({ slide, number }: { slide: Slide; number: number }) {
  const bodies = slide.shapes.flatMap((s) => (s.kind === 'text' ? [s] : []))
  return (
    <article
      aria-label={`Slide ${number}`}
      className="mx-auto box-border w-full max-w-[816px] border border-line bg-surface px-10 py-8"
    >
      <Spec>SLIDE {number}</Spec>
      {bodies.map((s) => (
        <div key={s.id} className={s.role === 'title' ? 'mt-2 text-title' : 'mt-3 text-body'}>
          {s.body.paragraphs.map((p) => (
            <p key={p.id} className="my-1 whitespace-pre-wrap" style={{ paddingLeft: p.level * 20 }}>
              {p.text}
            </p>
          ))}
        </div>
      ))}
      {bodies.length === 0 ? <p className="mt-2 mb-0 text-ink-muted">This slide has no text.</p> : null}
    </article>
  )
}

/**
 * A presentation: the slides down the side, the chosen one in the middle with its notes. In a .pptx, the
 * slide is drawn from its layout and clicking any text on it edits that paragraph.
 */
export function SlidesView({ label, model, onChange, tools }: ViewProps<Deck>) {
  const [current, setCurrent] = useState(0)
  const [editing, setEditing] = useEditing()
  const [stage, setStage] = useState({ w: 880, h: 520 })
  const stageRef = useRef<HTMLDivElement | null>(null)
  const at = Math.min(current, model.slides.length - 1)
  const slide = model.slides[at]
  const drawn = model.kind === 'pptx'

  useLayoutEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) setStage({ w: el.clientWidth, h: el.clientHeight })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  if (!slide) {
    return (
      <PreviewFrame label={label}>
        <p className="m-0 p-6 text-ink-muted">This presentation has no slides.</p>
      </PreviewFrame>
    )
  }
  const go = (to: number) => setCurrent(Math.max(0, Math.min(model.slides.length - 1, to)))
  const fit = Math.max(240, Math.min(stage.w - 32, ((stage.h - 32) * model.width) / model.height))
  const edit: Edit | null = model.readOnly ? null : { editing, setEditing, deck: model, onChange }

  return (
    <PreviewFrame
      label={label}
      asideLabel="Presentation details"
      toolbar={
        <>
          {tools}
          <span className="flex items-center gap-1">
            <ToolButton disabled={at === 0} onClick={() => go(at - 1)}>
              PREVIOUS
            </ToolButton>
            <Spec>
              SLIDE {at + 1} / {model.slides.length}
            </Spec>
            <ToolButton disabled={at >= model.slides.length - 1} onClick={() => go(at + 1)}>
              NEXT
            </ToolButton>
          </span>
        </>
      }
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              PRESENTATION
            </Spec>
            <KVList
              dense
              items={[
                { k: 'Slides', v: <Data>{model.slides.length}</Data> },
                ...(drawn
                  ? [
                      {
                        k: 'Slide size',
                        v: <Data>{`${Math.round(model.width)} × ${Math.round(model.height)} px`}</Data>,
                      },
                    ]
                  : []),
                { k: 'This slide', v: <span className="text-body-sm">{slide.title || 'Untitled'}</span> },
                ...(slide.hidden
                  ? [{ k: 'Shown', v: <span className="text-body-sm">Hidden in the show</span> }]
                  : []),
              ]}
            />
          </div>
          <p className="m-0 text-body-sm text-ink-muted">
            {model.readOnly
              ? 'PowerPoint 97–2003 files open read-only, as an outline of each slide’s text. Save the file as .pptx in PowerPoint to see its layout and edit it here.'
              : 'Click any text on the slide to edit it. Enter starts a new paragraph. Formatting is kept wherever the text isn’t changed.'}
          </p>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              NOTES
            </Spec>
            {slide.notes.length === 0 ? (
              <p className="m-0 text-body-sm text-ink-muted">This slide has no speaker notes.</p>
            ) : (
              slide.notes.map((note, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: notes keep their order
                <p key={i} className="mt-0 mb-2 text-body-sm whitespace-pre-wrap">
                  {note}
                </p>
              ))
            )}
          </div>
          <Kept items={model.kept} />
        </>
      }
    >
      <div className="flex min-h-0 grow">
        <nav
          aria-label="Slides"
          className="box-border flex w-40 shrink-0 flex-col gap-3 overflow-y-auto border-r border-line bg-surface-alt p-3"
        >
          {model.slides.map((s, i) => (
            <button
              // biome-ignore lint/suspicious/noArrayIndexKey: slides keep their order
              key={i}
              type="button"
              aria-label={`Slide ${i + 1}${s.title ? `: ${s.title}` : ''}`}
              aria-current={i === at ? 'true' : undefined}
              onClick={() => go(i)}
              className={cx(
                'flex flex-col gap-1 border-0 bg-transparent p-0 text-left',
                i === at ? 'text-ink' : 'text-ink-muted hover:text-ink',
              )}
            >
              <span className="flex w-full items-center justify-between font-mono text-spec uppercase">
                <span>{String(i + 1).padStart(2, '0')}</span>
                {s.hidden ? <span>HIDDEN</span> : null}
              </span>
              {drawn ? (
                <span className={cx('pointer-events-none block', i === at ? 'outline-2 outline-signal' : '')}>
                  <SlideCanvas deck={model} slide={s} width={134} edit={null} />
                </span>
              ) : (
                <span className="block truncate text-body-sm">{s.title || 'Untitled'}</span>
              )}
            </button>
          ))}
        </nav>
        <div ref={stageRef} className="flex min-h-0 min-w-0 grow flex-col items-center overflow-auto p-4">
          {drawn ? (
            <SlideCanvas deck={model} slide={slide} width={fit} edit={edit} />
          ) : (
            <Outline slide={slide} number={at + 1} />
          )}
        </div>
      </div>
    </PreviewFrame>
  )
}
