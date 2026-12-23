// A PDF kept in a note, drawn with the app's own PDF reader (pdf.js, bundled): pages appear as they scroll into
// view, nothing in the file runs, and it reads offline.

import { fromBase64 } from '@astra/client'
import { useEffect, useRef, useState } from 'react'
import { PdfPage } from '../preview/docs/PdfView'
import { loadPdf, type PDFDocumentProxy } from '../preview/docs/pdfjs'
import { downloadFile } from '../preview/prose/download'

interface Opened {
  doc: PDFDocumentProxy
  /** The first page's size in points; the rest are assumed alike until they are read. */
  base: { w: number; h: number }
}

export function PdfEmbed({ src, name }: { src: string; name: string }) {
  const [opened, setOpened] = useState<Opened | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [width, setWidth] = useState(0)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let stopped = false
    let doc: PDFDocumentProxy | null = null
    ;(async () => {
      try {
        doc = await loadPdf(fromBase64(src.slice(src.indexOf(',') + 1)))
        const first = (await doc.getPage(1)).getViewport({ scale: 1 })
        if (stopped) return void doc.loadingTask.destroy()
        setOpened({ doc, base: { w: first.width, h: first.height } })
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : 'This PDF could not be opened.')
      }
    })()
    return () => {
      stopped = true
      void doc?.loadingTask.destroy()
    }
  }, [src])

  useEffect(() => {
    const el = box.current
    if (!el) return
    setWidth(el.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setWidth(el.clientWidth))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const pages = opened?.doc.numPages ?? 0
  // Pages fill the block's width, less a margin.
  const scale = opened && width > 48 ? (width - 32) / opened.base.w : 0
  return (
    <>
      <div className="flex min-h-9 items-center gap-3 border-b border-line px-3" data-drag-handle>
        <span className="font-mono text-spec text-ink-muted uppercase">PDF</span>
        <span className="min-w-0 grow truncate text-[13px] text-ink-muted">
          {name}
          {pages ? ` · ${pages} ${pages === 1 ? 'page' : 'pages'}` : ''}
        </span>
        <button
          type="button"
          className="border-0 bg-transparent p-0 text-[13px] text-ink-muted underline hover:text-ink"
          onClick={() =>
            downloadFile(
              /\.pdf$/i.test(name) ? name : `${name}.pdf`,
              fromBase64(src.slice(src.indexOf(',') + 1)),
              'application/pdf',
            )
          }
        >
          Save
        </button>
      </div>
      <div
        ref={box}
        className="flex max-h-[560px] flex-col items-center gap-3 overflow-y-auto bg-surface-sunken p-4"
      >
        {error ? <p className="m-0 text-[13px] text-ink-muted">{error}</p> : null}
        {opened && scale
          ? Array.from({ length: pages }, (_, i) => (
              <PdfPage
                // biome-ignore lint/suspicious/noArrayIndexKey: a PDF's pages are their indexes
                key={i}
                doc={opened.doc}
                source={i}
                scale={scale}
                base={opened.base}
                text={false}
                query=""
                currentHit={-1}
                label={`Page ${i + 1}`}
              />
            ))
          : null}
      </div>
    </>
  )
}
