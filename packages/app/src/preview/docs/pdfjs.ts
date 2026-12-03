import type { PDFDocumentProxy } from 'pdfjs-dist'
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { DocumentError } from './bytes'
import { extraction, type PdfFile } from './pdf'

/**
 * pdf.js, set up to work with no network: its worker, character maps, standard fonts and image decoders are
 * built into the app rather than fetched from a CDN. This module is heavy and only loads when a PDF opens.
 */

const byName = (found: Record<string, string>) =>
  new Map(Object.entries(found).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1), url]))

const bundled: Record<string, Map<string, string>> = {
  cMapUrl: byName(
    import.meta.glob<string>('../../../node_modules/pdfjs-dist/cmaps/*.bcmap', {
      query: '?url',
      import: 'default',
      eager: true,
    }),
  ),
  standardFontDataUrl: byName(
    import.meta.glob<string>('../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}', {
      query: '?url',
      import: 'default',
      eager: true,
    }),
  ),
  wasmUrl: byName(
    import.meta.glob<string>('../../../node_modules/pdfjs-dist/wasm/{jbig2,openjpeg,qcms_bg}.wasm', {
      query: '?url',
      import: 'default',
      eager: true,
    }),
  ),
}

/** Hands pdf.js the data files it asks for by name, from the app's own assets. */
class BundledData {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const url = bundled[kind]?.get(filename)
    if (!url) throw new Error(`${filename} isn't part of this build.`)
    // Small files are inlined by the bundler; read those without a request.
    const inline = /^data:[^,]*;base64,(.*)$/s.exec(url)
    if (inline) return Uint8Array.from(atob(inline[1] as string), (c) => c.charCodeAt(0))
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${filename} couldn't be loaded (${response.status}).`)
    return new Uint8Array(await response.arrayBuffer())
  }
}

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

/** The file needs a password; `wrong` when one was given and didn't open it. */
export class PdfPasswordError extends DocumentError {
  constructor(readonly wrong: boolean) {
    super(wrong ? 'That password didn’t open this PDF.' : 'This PDF is protected with a password.')
  }
}

export type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
export const { TextLayer } = pdfjs

export async function loadPdf(bytes: Uint8Array, password?: string): Promise<PDFDocumentProxy> {
  try {
    return await pdfjs.getDocument({
      // pdf.js hands its copy to the worker, so it must not be the editor's own.
      data: bytes.slice(),
      password,
      BinaryDataFactory: BundledData,
      useWorkerFetch: false,
      cMapUrl: 'bundled/',
      cMapPacked: true,
      standardFontDataUrl: 'bundled/',
      wasmUrl: 'bundled/',
      // Scripts and forms in a PDF are never run.
      enableXfa: false,
    }).promise
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    if (name === 'PasswordException') throw new PdfPasswordError(password !== undefined)
    if (name === 'InvalidPDFException') throw new DocumentError('This PDF is damaged and can’t be read.')
    throw new DocumentError(
      `This PDF couldn’t be opened: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Writes the PDF with its pages arranged as `file.order` says. Unchanged files come back as they are. */
export async function writePdf(file: PdfFile): Promise<Uint8Array> {
  if (!file.order) return file.bytes
  const doc = await loadPdf(file.bytes)
  try {
    return await doc.extractPages([{ document: null, ...extraction(file.order) }])
  } finally {
    await doc.loadingTask.destroy()
  }
}
