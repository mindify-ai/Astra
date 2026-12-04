import { type DocumentKind, documentKind } from '../formats'
import { DocumentError, dataUrl, imageMime } from './bytes'
import { isCfb, readCfb } from './cfb'
import { openDoc } from './doc'
import { openDocx, saveDocx, type TextDocument } from './docx'
import { type Book, openEpub } from './epub'
import { type Mail, openEml, openMsg } from './mail'
import { openPdf, type PdfFile } from './pdf'
import { openPpt } from './ppt'
import { type Deck, openPptx, savePptx } from './pptx'
import type { Workbook } from './sheet'
import { openXls } from './xls'
import { openXlsx, saveXlsx } from './xlsx'

/** A picture, shown as it is. */
export interface ImageFile {
  kind: 'image'
  readOnly: true
  url: string
  type: string
  size: number
}

/** What a document file opens as: plain data a view draws, and for the editable kinds, changes to save. */
export type DocModel = TextDocument | Workbook | Deck | Book | Mail | PdfFile | ImageFile

const isZip = (bytes: Uint8Array) => bytes[0] === 0x50 && bytes[1] === 0x4b

/**
 * Office files are told apart by content, not by name: a ".doc" is often a renamed .docx, and a
 * password-protected .docx is an encrypted package inside an old-style container.
 */
function office<T>(
  bytes: Uint8Array,
  what: string,
  modern: (bytes: Uint8Array) => T,
  legacy: (bytes: Uint8Array) => T,
): T {
  if (isZip(bytes)) return modern(bytes)
  if (isCfb(bytes)) {
    if (readCfb(bytes, what).read('EncryptedPackage')) {
      throw new DocumentError(`This ${what} is protected with a password, so it can’t be opened here.`)
    }
    return legacy(bytes)
  }
  const head = String.fromCharCode(...bytes.subarray(0, 64)).trimStart()
  if (head.startsWith('{\\rtf')) {
    throw new DocumentError(`This file is rich text (RTF) saved under another name; Astra doesn’t read RTF.`)
  }
  if (/^(<\?xml|<html|<!doctype)/i.test(head)) {
    throw new DocumentError(`This file is a web page or XML saved under another name, not a ${what}.`)
  }
  throw new DocumentError(`This file isn’t a ${what} Astra can read.`)
}

/** Opens a document from its bytes. Throws a `DocumentError` with a message fit to show as it is. */
export function openDocument(path: string, bytes: Uint8Array): DocModel {
  if (bytes.length === 0) throw new DocumentError('This file is empty.')
  const kind: DocumentKind | null = documentKind(path)
  switch (kind) {
    case 'docx':
    case 'doc':
      return office(bytes, 'Word document', openDocx, openDoc)
    case 'xlsx':
    case 'xls':
      return office(bytes, 'workbook', openXlsx, openXls)
    case 'pptx':
    case 'ppt':
      return office(bytes, 'presentation', openPptx, openPpt)
    case 'pdf':
      return openPdf(bytes)
    case 'epub':
      return openEpub(bytes)
    case 'msg':
      return openMsg(bytes)
    case 'eml':
      return openEml(bytes)
    case 'image': {
      const type = imageMime(path)
      if (!type) throw new DocumentError('Astra doesn’t show this kind of picture.')
      return { kind: 'image', readOnly: true, url: dataUrl(bytes, type), type, size: bytes.length }
    }
    default:
      throw new DocumentError('Astra doesn’t open this kind of file as a document.')
  }
}

/**
 * The file to write for a model, and the model to carry on with. Word, Excel and PowerPoint files are
 * patched: only the parts that changed are rewritten, and everything Astra doesn't understand is kept.
 */
export async function saveDocument(model: DocModel): Promise<{ bytes: Uint8Array; model: DocModel }> {
  if (model.readOnly) throw new DocumentError('This kind of file is read-only in Astra.')
  switch (model.kind) {
    case 'docx':
      return { bytes: saveDocx(model as TextDocument), model }
    case 'xlsx':
      return { bytes: saveXlsx(model as Workbook), model }
    case 'pptx':
      return { bytes: savePptx(model as Deck), model }
    case 'pdf': {
      // Loaded only here and in the PDF view, so the other formats don't carry pdf.js.
      const { writePdf } = await import('./pdfjs')
      const bytes = await writePdf(model)
      return { bytes, model: { ...model, bytes, order: null } }
    }
    default:
      throw new DocumentError('This kind of file is read-only in Astra.')
  }
}
