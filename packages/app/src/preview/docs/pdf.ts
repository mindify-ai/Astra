import { DocumentError } from './bytes'

/**
 * A PDF and how its pages are arranged. The file's bytes are never changed in place: `order` lists the
 * source pages to keep, in the order to show them, and saving writes a new file with just those pages.
 */
export interface PdfFile {
  kind: 'pdf'
  readOnly: false
  bytes: Uint8Array
  /** Source page indices (from 0) in reading order; null while the pages are as the file has them. */
  order: number[] | null
}

export function openPdf(bytes: Uint8Array): PdfFile {
  // The header may sit a little way in: some writers put a few bytes before it.
  const head = String.fromCharCode(...bytes.subarray(0, 1024))
  if (!head.includes('%PDF-')) throw new DocumentError("This file isn't a PDF: it has no PDF header.")
  return { kind: 'pdf', readOnly: false, bytes, order: null }
}

/** The pages in reading order, given how many the file has. */
export const pageOrder = (file: PdfFile, count: number): number[] =>
  file.order ?? Array.from({ length: count }, (_v, i) => i)

/** `order` with no entry when it is just the file's own order. */
function normalise(order: number[], count: number): number[] | null {
  return order.length === count && order.every((page, i) => page === i) ? null : order
}

/** Moves the page at `from` to position `to`. */
export function movePage(file: PdfFile, count: number, from: number, to: number): PdfFile {
  const order = [...pageOrder(file, count)]
  if (from < 0 || from >= order.length || to < 0 || to >= order.length || from === to) return file
  const [page] = order.splice(from, 1)
  order.splice(to, 0, page as number)
  return { ...file, order: normalise(order, count) }
}

/** Removes the page at `position`. A PDF keeps at least one page. */
export function removePage(file: PdfFile, count: number, position: number): PdfFile {
  const order = [...pageOrder(file, count)]
  if (order.length <= 1 || position < 0 || position >= order.length) return file
  order.splice(position, 1)
  return { ...file, order: normalise(order, count) }
}

/**
 * How to ask pdf.js for the arrangement: the pages to keep, in source order, and where each one lands.
 * (pdf.js takes it that way round.)
 */
export function extraction(order: number[]): { includePages: number[]; pageIndices: number[] } {
  const includePages = [...order].sort((a, b) => a - b)
  return { includePages, pageIndices: includePages.map((page) => order.indexOf(page)) }
}
