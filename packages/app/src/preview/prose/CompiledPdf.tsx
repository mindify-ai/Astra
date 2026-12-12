import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { PdfPage, PX, TEXT_LAYER_CSS } from '../docs/PdfView'
import { loadPdf, type PDFDocumentProxy } from '../docs/pdfjs'
import { PreviewError, ToolButton } from '../frame'

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3]

/**
 * The PDF a TeX engine made, page under page. A new build replaces the pages in place: the build before it
 * stays up until the new one has opened, and the view keeps its place and zoom, so compiling while writing
 * doesn't throw the reader back to page one.
 */
export default function CompiledPdf({
  bytes,
  label,
  slot,
}: {
  bytes: Uint8Array
  label: string
  /** Where the zoom buttons go: a place in the pane's toolbar. */
  slot: HTMLElement | null
}) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [base, setBase] = useState({ w: 612, h: 792 })
  const [error, setError] = useState<string | null>(null)
  const [zoom, setZoom] = useState<number | 'fit'>('fit')
  const [width, setWidth] = useState(800)
  const scroller = useRef<HTMLDivElement | null>(null)
  const shown = useRef<PDFDocumentProxy | null>(null)

  useEffect(() => {
    let stopped = false
    loadPdf(bytes)
      .then(async (next) => {
        if (stopped) return void next.loadingTask.destroy()
        const viewport = (await next.getPage(1)).getViewport({ scale: 1 })
        if (stopped) return void next.loadingTask.destroy()
        const before = shown.current
        shown.current = next
        setBase({ w: viewport.width, h: viewport.height })
        setError(null)
        setDoc(next)
        // The pages let go of the old file as they redraw from the new one.
        if (before) setTimeout(() => void before.loadingTask.destroy(), 2000)
      })
      .catch((err: unknown) => {
        if (!stopped) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      stopped = true
    }
  }, [bytes])

  useEffect(
    () => () => {
      void shown.current?.loadingTask.destroy()
    },
    [],
  )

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
  }, [])

  const fit = Math.max(0.2, (width - 34) / (base.w * PX))
  const factor = zoom === 'fit' ? fit : zoom
  const step = (direction: 1 | -1) => {
    const next =
      direction > 0
        ? ZOOMS.find((z) => z > factor + 0.01)
        : [...ZOOMS].reverse().find((z) => z < factor - 0.01)
    if (next) setZoom(next)
  }

  return (
    <>
      {slot
        ? createPortal(
            <span className="flex items-center">
              <ToolButton label="Zoom out" onClick={() => step(-1)}>
                −
              </ToolButton>
              <ToolButton label="Zoom in" onClick={() => step(1)}>
                +
              </ToolButton>
              <ToolButton onClick={() => setZoom('fit')}>FIT</ToolButton>
            </span>,
            slot,
          )
        : null}
      <style>{TEXT_LAYER_CSS}</style>
      {error && !doc ? (
        <PreviewError title="The compiled PDF couldn’t be shown.">{error}</PreviewError>
      ) : (
        <div
          ref={scroller}
          role="document"
          aria-label={label}
          aria-busy={doc === null}
          className="flex min-h-0 grow flex-col items-center gap-4 overflow-auto bg-surface-sunken p-4"
        >
          {doc
            ? Array.from({ length: doc.numPages }, (_, i) => (
                <PdfPage
                  // biome-ignore lint/suspicious/noArrayIndexKey: a page is its place in the file
                  key={i}
                  doc={doc}
                  source={i}
                  scale={factor * PX}
                  base={base}
                  text
                  query=""
                  currentHit={-1}
                  label={`Page ${i + 1} of ${doc.numPages}`}
                />
              ))
            : null}
        </div>
      )}
    </>
  )
}
