import { cx } from '@astra/ui'
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { type Run, singleLine } from './para'

/** Which paragraph is being typed in, and where its caret goes when the field appears. */
export interface Editing {
  id: string
  caret: number
}

/**
 * The paragraph being edited. A field that loses focus only ends the edit if it is still the one being
 * edited: when Enter moves the caret to a new paragraph, the old field's blur must not undo that.
 */
export function useEditing(): [Editing | null, (next: Editing | null, from?: string) => void] {
  const [editing, setEditing] = useState<Editing | null>(null)
  const set = useCallback((next: Editing | null, from?: string) => {
    setEditing((current) => (next === null && from !== undefined && current?.id !== from ? current : next))
  }, [])
  return [editing, set]
}

/** A paragraph's runs, drawn with the formatting the file gives them. */
export function Runs({ runs, colors }: { runs: readonly Run[]; colors?: boolean }) {
  return (
    <>
      {runs.map((run, i) => {
        // Runs have no identity of their own and never reorder.
        const key = i
        if (run.image) {
          return run.image.src ? (
            <img
              key={key}
              src={run.image.src}
              alt={run.image.alt}
              width={run.image.width || undefined}
              height={run.image.height || undefined}
              className="inline-block h-auto max-w-full align-bottom"
            />
          ) : (
            <span
              key={key}
              className="inline-block border border-line px-2 font-mono text-spec uppercase text-ink-muted"
            >
              {run.image.alt ? `PICTURE · ${run.image.alt}` : 'PICTURE'}
            </span>
          )
        }
        const style: CSSProperties = {}
        if (colors && run.size) style.fontSize = `${run.size}pt`
        if (colors && run.color) style.color = run.color
        const className = cx(
          run.bold && 'font-semibold',
          run.italic && 'italic',
          run.underline && !run.strike && 'underline',
          run.strike && !run.underline && 'line-through',
          run.underline && run.strike && '[text-decoration-line:underline_line-through]',
          run.script === 'super' && 'align-super text-[0.7em]',
          run.script === 'sub' && 'align-sub text-[0.7em]',
        )
        let content: ReactNode = run.text
        if (run.link) {
          content = (
            <a
              href={run.link}
              target="_blank"
              rel="noopener noreferrer"
              className="text-inherit underline underline-offset-2"
            >
              {run.text}
            </a>
          )
        }
        return (
          <span key={key} className={className || undefined} style={style}>
            {content}
          </span>
        )
      })}
    </>
  )
}

/** The caret's offset in the paragraph's text when it was clicked, from the browser's selection. */
function clickOffset(el: HTMLElement, fallback: number): number {
  const selection = el.ownerDocument.getSelection?.()
  if (
    !selection ||
    selection.rangeCount === 0 ||
    !selection.anchorNode ||
    !el.contains(selection.anchorNode)
  ) {
    return fallback
  }
  try {
    const range = el.ownerDocument.createRange()
    range.setStart(el, 0)
    range.setEnd(selection.anchorNode, selection.anchorOffset)
    return Math.min(fallback, range.toString().length)
  } catch {
    return fallback
  }
}

/**
 * One paragraph of a document or a slide. It reads as formatted text; clicking it (or focusing it and
 * pressing Enter) swaps in a plain field with the same words, and the formatting comes back, kept wherever
 * the text wasn't touched, when the field loses focus.
 */
export function ParagraphText({
  id,
  text,
  runs,
  label,
  readOnly,
  editing,
  onEditing,
  onText,
  onSplit,
  onJoin,
  onLeave,
  colors,
  className,
  style,
  placeholder,
}: {
  id: string
  text: string
  runs: readonly Run[]
  label: string
  readOnly: boolean
  editing: Editing | null
  onEditing: (editing: Editing | null, from?: string) => void
  onText: (text: string) => void
  /** Enter: split the paragraph at the caret. */
  onSplit?: (at: number) => void
  /** Backspace at the start: join onto the paragraph before. */
  onJoin?: () => void
  /** Arrow up at the start (-1) or down at the end (1): move to the neighbouring paragraph. */
  onLeave?: (direction: -1 | 1) => void
  /** Draw the runs' own sizes and colours (slides); documents read in the app's own type. */
  colors?: boolean
  className?: string
  style?: CSSProperties
  placeholder?: string
}) {
  const field = useRef<HTMLTextAreaElement | null>(null)
  const active = editing?.id === id
  const caret = active ? editing.caret : null

  // Place the caret when the field appears, and again when a split or join moves it.
  useEffect(() => {
    const el = field.current
    if (caret === null || !el) return
    el.focus({ preventScroll: false })
    el.setSelectionRange(caret, caret)
  }, [caret])

  // After a paste the field's text is replaced from outside, which would throw the caret to the end.
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (pendingCaret.current === null || !field.current) return
    field.current.setSelectionRange(pendingCaret.current, pendingCaret.current)
    pendingCaret.current = null
  })

  if (readOnly) {
    return (
      <div className={cx('whitespace-pre-wrap break-words', className)} style={style}>
        {text === '' ? '​' : <Runs runs={runs} colors={colors} />}
      </div>
    )
  }

  if (!active) {
    return (
      // biome-ignore lint/a11y/useSemanticElements: a paragraph that turns into a field; a real input can't draw runs
      <div
        role="textbox"
        aria-label={label}
        aria-multiline="false"
        tabIndex={0}
        onClick={(e) => {
          // Following a link in the text shouldn't start an edit.
          if ((e.target as HTMLElement).closest('a')) return
          onEditing({ id, caret: clickOffset(e.currentTarget, text.length) })
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === 'F2') {
            e.preventDefault()
            onEditing({ id, caret: text.length })
          }
        }}
        className={cx('cursor-text whitespace-pre-wrap break-words hover:bg-surface-raised', className)}
        style={style}
      >
        {text === '' ? (
          <span className="text-ink-muted">{placeholder ?? '​'}</span>
        ) : (
          <Runs runs={runs} colors={colors} />
        )}
      </div>
    )
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter') {
      // A paragraph ends at Enter; line breaks inside one are kept but not typed here.
      e.preventDefault()
      if (!e.shiftKey && onSplit) {
        if (el.selectionStart !== el.selectionEnd) {
          onText(text.slice(0, el.selectionStart) + text.slice(el.selectionEnd))
        }
        onSplit(el.selectionStart)
      }
    } else if (e.key === 'Backspace' && el.selectionStart === 0 && el.selectionEnd === 0 && onJoin) {
      e.preventDefault()
      onJoin()
    } else if (e.key === 'ArrowUp' && el.selectionEnd === 0 && onLeave) {
      e.preventDefault()
      onLeave(-1)
    } else if (e.key === 'ArrowDown' && el.selectionStart === text.length && onLeave) {
      e.preventDefault()
      onLeave(1)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      el.blur()
    }
  }

  return (
    // The hidden copy gives the box its height, so the field grows with the text without being measured.
    <div className={cx('grid', className)} style={style}>
      <div aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-pre-wrap break-words">
        {`${text}​`}
      </div>
      <textarea
        ref={field}
        aria-label={label}
        value={text}
        rows={1}
        spellCheck
        onChange={(e) => onText(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => onEditing(null, id)}
        onDrop={(e) => e.preventDefault()}
        onPaste={(e) => {
          e.preventDefault()
          const el = e.currentTarget
          const pasted = singleLine(e.clipboardData.getData('text/plain'))
          pendingCaret.current = el.selectionStart + pasted.length
          onText(text.slice(0, el.selectionStart) + pasted + text.slice(el.selectionEnd))
        }}
        className="col-start-1 row-start-1 m-0 block w-full resize-none overflow-hidden whitespace-pre-wrap break-words border-0 bg-surface-raised p-0 text-inherit [font:inherit] [letter-spacing:inherit] [text-align:inherit] outline-none"
      />
    </div>
  )
}
