import { buttonClass, cx, Data, KVList, Spec, TextInput } from '@astra/ui'
import { type CSSProperties, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PreviewError, PreviewFrame, Toggle, ToolButton } from '../frame'
import { formatBytes } from './bytes'
import { movePage, type PdfFile, pageOrder, removePage } from './pdf'
import { loadPdf, type PDFDocumentProxy, PdfPasswordError, TextLayer } from './pdfjs'
import type { ViewProps } from './viewProps'

/** CSS pixels per PDF point at 100%. */
export const PX = 96 / 72
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]

/**
 * pdf.js draws the page's text as invisible, selectable spans over the canvas and positions them through
 * these rules, which mirror its own stylesheet. Colours come from the app's tokens.
 */
export const TEXT_LAYER_CSS = `
.astra-pdf-text{position:absolute;inset:0;overflow:clip;line-height:1;text-align:initial;letter-spacing:normal;word-spacing:normal;text-size-adjust:none;forced-color-adjust:none;transform-origin:0 0;--min-font-size:1;--text-scale-factor:calc(var(--total-scale-factor)*var(--min-font-size));--min-font-size-inv:calc(1/var(--min-font-size))}
.astra-pdf-text :is(span,br){color:transparent;position:absolute;white-space:pre;cursor:text;transform-origin:0% 0%;user-select:text}
.astra-pdf-text>:not(.markedContent),.astra-pdf-text .markedContent span:not(.markedContent){z-index:1;--font-height:0;font-size:calc(var(--text-scale-factor)*var(--font-height));--scale-x:1;--rotate:0deg;transform:rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv))}
.astra-pdf-text .markedContent{display:contents}
.astra-pdf-text ::selection{background:color-mix(in srgb,var(--signal) 35%,transparent)}
.astra-pdf-text mark{color:transparent;background:color-mix(in srgb,var(--warning) 45%,transparent)}
.astra-pdf-text mark.current{background:color-mix(in srgb,var(--signal) 60%,transparent)}
`

interface PageText {
  /** The page's text in lower case, with a space where a line ends. */
  joined: string
  /** Where each piece starts in `joined`, and the piece as the page has it. */
  starts: number[]
  pieces: string[]
}

/** A page's text as one searchable string, remembering where each piece of it starts. */
function pageText(items: readonly unknown[]): PageText {
  let joined = ''
  const starts: number[] = []
  const pieces: string[] = []
  for (const item of items) {
    const { str, hasEOL } = item as { str?: string; hasEOL?: boolean }
    if (str === undefined) continue
    starts.push(joined.length)
    pieces.push(str)
    // Lower-casing must not change a piece's length, or the marks would land beside the match.
    const lower = str.toLowerCase()
    joined += (lower.length === str.length ? lower : str) + (hasEOL ? ' ' : '')
  }
  return { joined, starts, pieces }
}

function findAll(text: string, query: string): number[] {
  const out: number[] = []
  if (query === '') return out
  for (
    let at = text.indexOf(query);
    at >= 0 && out.length < 5000;
    at = text.indexOf(query, at + query.length)
  ) {
    out.push(at)
  }
  return out
}

interface Size {
  w: number
  h: number
}

/**
 * One page: a box of the right size straight away, drawn once it scrolls near the view and redrawn when the
 * zoom changes. The previous drawing stays up, stretched, until the new one is ready.
 */
export function PdfPage({
  doc,
  source,
  scale,
  base,
  text,
  query,
  currentHit,
  label,
}: {
  doc: PDFDocumentProxy
  /** The page's index in the file. */
  source: number
  /** CSS pixels per PDF point. */
  scale: number
  /** The size to assume until the page itself has been read, in points. */
  base: Size
  /** Lay the page's text over it, for selecting and finding. */
  text: boolean
  query: string
  /** Which of this page's matches is the current one, or -1. */
  currentHit: number
  label: string
}) {
  const box = useRef<HTMLDivElement | null>(null)
  const canvasHolder = useRef<HTMLDivElement | null>(null)
  const textHolder = useRef<HTMLDivElement | null>(null)
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined')
  const [size, setSize] = useState<Size | null>(null)
  const [error, setError] = useState<string | null>(null)
  const layer = useRef<{ divs: HTMLElement[]; text: PageText } | null>(null)
  const [drawn, setDrawn] = useState(0)

  useEffect(() => {
    const el = box.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => setNear(entries.some((e) => e.isIntersecting)), {
      rootMargin: '600px 0px',
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!near) return
    let stopped = false
    let task: { cancel(): void; promise: Promise<unknown> } | null = null
    let textLayer: InstanceType<typeof TextLayer> | null = null
    ;(async () => {
      const page = await doc.getPage(source + 1)
      if (stopped) return
      const viewport = page.getViewport({ scale })
      setSize({ w: viewport.width / scale, h: viewport.height / scale })
      // Sharp on dense screens, but never a canvas so large the browser refuses it.
      const ratio = Math.min(
        window.devicePixelRatio || 1,
        Math.sqrt(16_000_000 / Math.max(1, viewport.width * viewport.height)),
      )
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio))
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio))
      canvas.className = 'block size-full'
      task = page.render({
        canvas,
        viewport,
        transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
      })
      await task.promise
      if (stopped) return
      canvasHolder.current?.replaceChildren(canvas)
      const holder = textHolder.current
      if (text && holder) {
        const content = await page.getTextContent()
        if (stopped) return
        holder.replaceChildren()
        textLayer = new TextLayer({ textContentSource: content, container: holder, viewport })
        await textLayer.render()
        if (stopped) return
        layer.current = { divs: textLayer.textDivs, text: pageText(content.items) }
        setDrawn((n) => n + 1)
      }
    })().catch((err: unknown) => {
      if (stopped || (err instanceof Error && err.name === 'RenderingCancelledException')) return
      setError(err instanceof Error ? err.message : String(err))
    })
    return () => {
      stopped = true
      task?.cancel()
      textLayer?.cancel()
    }
  }, [doc, source, scale, near, text])

  // Mark each match inside the text laid over the page. A match can run through several pieces of text.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `drawn` says the text layer was rebuilt
  useEffect(() => {
    const l = layer.current
    if (!l) return
    l.divs.forEach((div, i) => {
      if (div.querySelector('mark')) div.textContent = l.text.pieces[i] ?? ''
    })
    const needle = query.toLowerCase()
    const marks = new Map<number, { from: number; to: number; hit: number }[]>()
    findAll(l.text.joined, needle).forEach((start, hit) => {
      const end = start + needle.length
      l.text.starts.forEach((s, i) => {
        const length = (l.text.pieces[i] as string).length
        if (s >= end || s + length <= start) return
        const list = marks.get(i) ?? []
        list.push({ from: Math.max(start, s) - s, to: Math.min(end, s + length) - s, hit })
        marks.set(i, list)
      })
    })
    let current: HTMLElement | null = null
    for (const [i, list] of marks) {
      const div = l.divs[i]
      const piece = l.text.pieces[i] as string
      if (!div) continue
      const nodes: (string | HTMLElement)[] = []
      let at = 0
      for (const m of list) {
        if (m.from > at) nodes.push(piece.slice(at, m.from))
        const mark = document.createElement('mark')
        mark.textContent = piece.slice(m.from, m.to)
        if (m.hit === currentHit) {
          mark.className = 'current'
          current ??= mark
        }
        nodes.push(mark)
        at = m.to
      }
      if (at < piece.length) nodes.push(piece.slice(at))
      div.replaceChildren(...nodes)
    }
    current?.scrollIntoView?.({ block: 'center' })
  }, [query, currentHit, drawn])

  const w = (size ?? base).w * scale
  const h = (size ?? base).h * scale
  return (
    <div
      ref={box}
      role="img"
      aria-label={label}
      className="relative shrink-0 border border-line bg-surface-raised"
      style={
        {
          width: w,
          height: h,
          '--total-scale-factor': scale,
          '--scale-round-x': '1px',
          '--scale-round-y': '1px',
        } as CSSProperties
      }
    >
      <div ref={canvasHolder} className="absolute inset-0" />
      {text ? <div ref={textHolder} className="astra-pdf-text" /> : null}
      {error ? (
        <p role="alert" className="absolute inset-0 m-0 p-4 text-body-sm text-danger">
          This page couldn’t be drawn: {error}
        </p>
      ) : null}
    </div>
  )
}

interface OutlineEntry {
  title: string
  depth: number
  dest: unknown
}

/**
 * A PDF: its pages in a column, with zoom, find, and the document's own outline. ORGANISE lays the pages
 * out as a grid to reorder or remove them; saving then writes a PDF with just those pages.
 */
export default function PdfView({ label, model, onChange, tools }: ViewProps<PdfFile>) {
  const [password, setPassword] = useState<string | undefined>(undefined)
  const [typed, setTyped] = useState('')
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; doc: PDFDocumentProxy }
    | { status: 'locked'; wrong: boolean }
    | { status: 'error'; error: string }
  >({ status: 'loading' })
  const [base, setBase] = useState<Size>({ w: 612, h: 792 })
  const [info, setInfo] = useState<Record<string, string>>({})
  const [outline, setOutline] = useState<OutlineEntry[]>([])
  const [zoom, setZoom] = useState<number | 'fit'>('fit')
  const [width, setWidth] = useState(900)
  const [organise, setOrganise] = useState(false)
  const [current, setCurrent] = useState(0)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<{ position: number; hit: number }[] | null>(null)
  const [hit, setHit] = useState(0)
  const scroller = useRef<HTMLDivElement | null>(null)
  const pages = useRef(new Map<number, HTMLDivElement>())
  const findField = useRef<HTMLInputElement | null>(null)
  const texts = useRef(new Map<number, PageText>())
  const { bytes } = model

  useEffect(() => {
    let stopped = false
    let opened: PDFDocumentProxy | null = null
    texts.current = new Map()
    setState({ status: 'loading' })
    loadPdf(bytes, password)
      .then(async (doc) => {
        opened = doc
        if (stopped) return void doc.loadingTask.destroy()
        const first = await doc.getPage(1)
        const viewport = first.getViewport({ scale: 1 })
        const meta = await doc.getMetadata().catch(() => null)
        const tree = await doc.getOutline().catch(() => null)
        if (stopped) return
        setBase({ w: viewport.width, h: viewport.height })
        const details = (meta?.info ?? {}) as Record<string, unknown>
        const picked: Record<string, string> = {}
        for (const key of ['Title', 'Author', 'Subject', 'Producer', 'PDFFormatVersion']) {
          if (typeof details[key] === 'string' && details[key].trim() !== '') picked[key] = details[key]
        }
        setInfo(picked)
        const flat: OutlineEntry[] = []
        const walk = (items: { title: string; dest: unknown; items?: unknown[] }[], depth: number) => {
          for (const item of items) {
            if (flat.length >= 500) return
            flat.push({ title: item.title, depth, dest: item.dest })
            if (item.items) walk(item.items as typeof items, depth + 1)
          }
        }
        if (tree) walk(tree as never, 0)
        setOutline(flat)
        setState({ status: 'ready', doc })
      })
      .catch((err: unknown) => {
        if (stopped) return
        if (err instanceof PdfPasswordError) setState({ status: 'locked', wrong: err.wrong })
        else setState({ status: 'error', error: err instanceof Error ? err.message : String(err) })
      })
    return () => {
      stopped = true
      void opened?.loadingTask.destroy()
    }
  }, [bytes, password])

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const measure = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  })

  // ⌘F / Ctrl+F finds in the PDF.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === 'f' &&
        findField.current
      ) {
        e.preventDefault()
        findField.current.focus()
        findField.current.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const doc = state.status === 'ready' ? state.doc : null
  const count = doc?.numPages ?? 0
  const order = useMemo(() => pageOrder(model, count), [model, count])
  const needle = query.trim().toLowerCase()

  // Search every page in reading order. Pages are read once and remembered.
  useEffect(() => {
    if (!doc || needle === '') {
      setHits(null)
      return
    }
    let stopped = false
    const timer = setTimeout(async () => {
      const found: { position: number; hit: number }[] = []
      for (let position = 0; position < order.length && !stopped; position++) {
        const source = order[position] as number
        let text = texts.current.get(source)
        if (!text) {
          try {
            text = pageText((await (await doc.getPage(source + 1)).getTextContent()).items)
          } catch {
            text = { joined: '', starts: [], pieces: [] }
          }
          texts.current.set(source, text)
        }
        const matches = findAll(text.joined, needle).length
        for (let n = 0; n < matches; n++) found.push({ position, hit: n })
      }
      if (stopped) return
      setHits(found)
      setHit(0)
    }, 200)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [doc, needle, order])

  const goTo = useCallback((position: number) => {
    pages.current.get(position)?.scrollIntoView?.({ block: 'start' })
    setCurrent(position)
  }, [])
  const currentHit = hits?.[hit] ?? null
  // biome-ignore lint/correctness/useExhaustiveDependencies: move only when the match changes
  useEffect(() => {
    if (currentHit) goTo(currentHit.position)
  }, [currentHit?.position, currentHit?.hit, goTo])

  if (state.status === 'locked') {
    const submit = (e: FormEvent) => {
      e.preventDefault()
      setPassword(typed)
    }
    return (
      <PreviewFrame label={label}>
        <form onSubmit={submit} className="flex max-w-[420px] flex-col gap-3 p-6">
          <p role={state.wrong ? 'alert' : undefined} className={cx('m-0', state.wrong ? 'text-danger' : '')}>
            {state.wrong ? 'That password didn’t open this PDF.' : 'This PDF is protected with a password.'}
          </p>
          <label htmlFor="pdf-password" className="flex flex-col gap-2">
            <Spec>PASSWORD</Spec>
            <TextInput
              id="pdf-password"
              type="password"
              autoComplete="off"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </label>
          <button
            type="submit"
            disabled={typed === ''}
            className={buttonClass('primary', 'md', 'self-start')}
          >
            OPEN
          </button>
          <p className="m-0 text-body-sm text-ink-muted">
            The password is used to read the file here and isn’t stored or sent anywhere.
          </p>
        </form>
      </PreviewFrame>
    )
  }
  if (state.status === 'error') {
    return (
      <PreviewFrame label={label}>
        <PreviewError title="This PDF couldn't be shown.">{state.error}</PreviewError>
      </PreviewFrame>
    )
  }

  const fitScale = Math.max(0.2, (width - 48) / base.w)
  const scale = zoom === 'fit' ? Math.min(fitScale, 2.5 * PX) : zoom * PX
  const percent = Math.round((scale / PX) * 100)
  const step = (direction: 1 | -1) => {
    const now = scale / PX
    const next =
      direction > 0 ? ZOOMS.find((z) => z > now + 0.01) : [...ZOOMS].reverse().find((z) => z < now - 0.01)
    if (next) setZoom(next)
  }
  const rearranged = model.order !== null
  const protectedFile = password !== undefined

  const onScroll = () => {
    const el = scroller.current
    if (!el || organise) return
    const top = el.scrollTop + el.clientHeight / 3
    let best = 0
    for (const [position, page] of pages.current) {
      if (page.offsetTop <= top && position >= best) best = position
    }
    setCurrent(best)
  }

  const jump = async (dest: unknown) => {
    if (!doc) return
    try {
      const target = typeof dest === 'string' ? await doc.getDestination(dest) : dest
      const ref = Array.isArray(target) ? target[0] : null
      const source = typeof ref === 'number' ? ref : ref ? await doc.getPageIndex(ref as never) : -1
      const position = order.indexOf(source)
      if (position >= 0) {
        setOrganise(false)
        // The reading view may have only just come back; wait for its pages to be in place.
        requestAnimationFrame(() => goTo(position))
      }
    } catch {
      // A broken outline entry points nowhere; leave the view where it is.
    }
  }

  const thumb = 168 / base.w
  return (
    <PreviewFrame
      label={label}
      asideLabel="PDF details"
      toolbar={
        <>
          {tools}
          <Toggle
            pressed={organise}
            onChange={setOrganise}
            disabled={!doc || protectedFile}
            title={
              protectedFile ? 'A password-protected PDF can’t be rearranged here.' : 'Reorder or remove pages'
            }
          >
            ORGANISE
          </Toggle>
          {organise ? null : (
            <>
              <span className="flex items-center gap-1">
                <input
                  ref={findField}
                  type="search"
                  aria-label="Find in this PDF"
                  placeholder="FIND"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && hits && hits.length > 0) {
                      e.preventDefault()
                      setHit((n) => (n + (e.shiftKey ? hits.length - 1 : 1)) % hits.length)
                    }
                  }}
                  className="h-6 w-36 rounded-sm border border-line-strong bg-surface-raised px-2 font-mono text-data text-ink placeholder:text-ink-muted"
                />
                {needle !== '' ? (
                  <Spec aria-live="polite">
                    {hits === null
                      ? 'SEARCHING'
                      : hits.length === 0
                        ? 'NO MATCHES'
                        : `${hit + 1} / ${hits.length}`}
                  </Spec>
                ) : null}
                {hits && hits.length > 1 ? (
                  <>
                    <ToolButton
                      label="Previous match"
                      onClick={() => setHit((n) => (n + hits.length - 1) % hits.length)}
                    >
                      ‹
                    </ToolButton>
                    <ToolButton label="Next match" onClick={() => setHit((n) => (n + 1) % hits.length)}>
                      ›
                    </ToolButton>
                  </>
                ) : null}
              </span>
              <span className="flex items-center gap-1">
                <ToolButton label="Previous page" disabled={current <= 0} onClick={() => goTo(current - 1)}>
                  ‹
                </ToolButton>
                <Spec>
                  PAGE {order.length === 0 ? 0 : current + 1} / {order.length}
                </Spec>
                <ToolButton
                  label="Next page"
                  disabled={current >= order.length - 1}
                  onClick={() => goTo(current + 1)}
                >
                  ›
                </ToolButton>
              </span>
              <span className="flex items-center">
                <ToolButton label="Zoom out" onClick={() => step(-1)}>
                  −
                </ToolButton>
                <Spec className="w-10 text-center">{percent}%</Spec>
                <ToolButton label="Zoom in" onClick={() => step(1)}>
                  +
                </ToolButton>
                <Toggle pressed={zoom === 'fit'} onChange={() => setZoom('fit')}>
                  FIT
                </Toggle>
              </span>
            </>
          )}
        </>
      }
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              PDF
            </Spec>
            <KVList
              dense
              items={[
                ...(info.Title
                  ? [{ k: 'Title', v: <span className="text-body-sm">{info.Title}</span> }]
                  : []),
                ...(info.Author
                  ? [{ k: 'Author', v: <span className="text-body-sm">{info.Author}</span> }]
                  : []),
                { k: 'Pages', v: <Data>{rearranged ? `${order.length} of ${count}` : count || '—'}</Data> },
                { k: 'Page size', v: <Data>{`${Math.round(base.w)} × ${Math.round(base.h)} pt`}</Data> },
                { k: 'File size', v: <Data>{formatBytes(bytes.length)}</Data> },
                ...(info.PDFFormatVersion ? [{ k: 'Version', v: <Data>{info.PDFFormatVersion}</Data> }] : []),
                ...(info.Producer
                  ? [{ k: 'Made with', v: <span className="text-body-sm">{info.Producer}</span> }]
                  : []),
              ]}
            />
          </div>
          <p className="m-0 text-body-sm text-ink-muted">
            {rearranged
              ? 'The pages have been rearranged. Saving writes a PDF with these pages in this order; the removed ones are gone from the saved file.'
              : 'Text can be selected and searched. ORGANISE reorders or removes pages. Scripts and forms in a PDF are never run.'}
          </p>
          {outline.length > 0 ? (
            <nav aria-label="Outline">
              <Spec as="h4" className="m-0 mb-2">
                OUTLINE
              </Spec>
              <ul className="m-0 flex list-none flex-col p-0">
                {outline.map((entry, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: an outline keeps its order
                  <li key={i}>
                    <button
                      type="button"
                      onClick={() => void jump(entry.dest)}
                      style={{ paddingLeft: `${entry.depth * 12}px` }}
                      className="block w-full truncate border-0 bg-transparent py-1 pr-0 text-left text-body-sm text-ink-muted hover:text-ink"
                    >
                      {entry.title}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
        </>
      }
    >
      <style>{TEXT_LAYER_CSS}</style>
      <div ref={scroller} onScroll={onScroll} className="relative min-h-0 grow overflow-auto">
        {!doc ? (
          <p className="m-0 p-6 text-ink-muted">Opening the PDF…</p>
        ) : organise ? (
          <div className="flex flex-col gap-4 p-6">
            <div className="flex flex-wrap items-center gap-4">
              <span className="text-body-sm text-ink-muted">
                Move pages earlier or later, or remove them. Nothing changes in the file until you save.
              </span>
              <ToolButton disabled={!rearranged} onClick={() => onChange({ ...model, order: null })}>
                RESTORE ALL PAGES
              </ToolButton>
            </div>
            <ol className="m-0 flex list-none flex-wrap gap-4 p-0">
              {order.map((source, position) => (
                <li key={source} className="flex w-[170px] flex-col gap-1">
                  <PdfPage
                    doc={doc}
                    source={source}
                    scale={thumb}
                    base={base}
                    text={false}
                    query=""
                    currentHit={-1}
                    label={`Page ${position + 1}`}
                  />
                  <Spec>
                    PAGE {position + 1}
                    {source !== position ? ` · WAS ${source + 1}` : ''}
                  </Spec>
                  <span className="flex items-center">
                    <ToolButton
                      label={`Move page ${position + 1} earlier`}
                      disabled={position === 0}
                      onClick={() => onChange(movePage(model, count, position, position - 1))}
                    >
                      ‹
                    </ToolButton>
                    <ToolButton
                      label={`Move page ${position + 1} later`}
                      disabled={position === order.length - 1}
                      onClick={() => onChange(movePage(model, count, position, position + 1))}
                    >
                      ›
                    </ToolButton>
                    <ToolButton
                      label={`Remove page ${position + 1}`}
                      disabled={order.length <= 1}
                      onClick={() => onChange(removePage(model, count, position))}
                    >
                      REMOVE
                    </ToolButton>
                  </span>
                </li>
              ))}
            </ol>
          </div>
        ) : (
          <div className="flex min-w-fit flex-col items-center gap-4 p-6">
            {order.map((source, position) => (
              <div
                key={source}
                ref={(el) => {
                  if (el) pages.current.set(position, el)
                  else pages.current.delete(position)
                }}
              >
                <PdfPage
                  doc={doc}
                  source={source}
                  scale={scale}
                  base={base}
                  text
                  query={needle}
                  currentHit={currentHit?.position === position ? currentHit.hit : -1}
                  label={`Page ${position + 1}`}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </PreviewFrame>
  )
}
