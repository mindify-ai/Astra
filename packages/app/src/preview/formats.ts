import { isAlignmentMaf, variantFormatOf } from './variants'

/** What the editor can draw a file as, besides code. */
export type PreviewKind =
  | 'mesh'
  | 'drawing'
  | 'pcb'
  | 'schematic'
  | 'gerber'
  | 'spice'
  | 'edif'
  | 'xml'
  | 'variants'
  | 'table'
  | 'notebook'

const byExtension: Record<string, PreviewKind> = {
  stl: 'mesh',
  obj: 'mesh',
  dxf: 'drawing',
  kicad_pcb: 'pcb',
  kicad_sch: 'schematic',
  gbr: 'gerber',
  ger: 'gerber',
  gtl: 'gerber',
  gbl: 'gerber',
  gto: 'gerber',
  gbo: 'gerber',
  gts: 'gerber',
  gbs: 'gerber',
  gtp: 'gerber',
  gbp: 'gerber',
  gko: 'gerber',
  gm1: 'gerber',
  cir: 'spice',
  sp: 'spice',
  spi: 'spice',
  spice: 'spice',
  ckt: 'spice',
  edf: 'edif',
  edif: 'edif',
  edn: 'edif',
  xml: 'xml',
  csv: 'table',
  tsv: 'table',
  tab: 'table',
  vcf: 'variants',
  maf: 'variants',
  ipynb: 'notebook',
}

/** Whether the file is a gzip-compressed variant file (`.vcf.gz`, `.vcf.bgz`, `.maf.gz`). */
export function isCompressedVariants(path: string): boolean {
  const ext = extensionOf(path)
  return (ext === 'gz' || ext === 'bgz') && variantFormatOf(path) !== null
}

/** The file's extension, lower case, without the dot ('' when it has none). */
export function extensionOf(path: string): string {
  const name = path.split('/').pop() ?? path
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** How the file previews, or null when it is only code. */
export function previewKind(path: string): PreviewKind | null {
  return byExtension[extensionOf(path)] ?? (isCompressedVariants(path) ? 'variants' : null)
}

/** The label the editor shows for a preview: the domain, then the format. */
export function previewLabel(path: string): string {
  const kind = previewKind(path)
  const ext = extensionOf(path).toUpperCase()
  switch (kind) {
    case 'mesh':
      return `CAD · ${ext}`
    case 'pcb':
      return 'EDA · KICAD PCB'
    case 'schematic':
      return 'EDA · KICAD SCHEMATIC'
    case 'gerber':
      return `EDA · GERBER ${ext}`
    case 'spice':
      return 'EDA · SPICE NETLIST'
    case 'drawing':
      return 'CAD · DXF'
    case 'edif':
      return 'EDA · EDIF NETLIST'
    case 'xml':
      return 'XML'
    case 'variants':
      return `GENOMICS · ${variantFormatOf(path)?.toUpperCase()}${isCompressedVariants(path) ? ' · GZIP' : ''}`
    case 'table':
      return `TABLE · ${ext}`
    case 'notebook':
      return 'JUPYTER NOTEBOOK'
    default:
      return ext
  }
}

/**
 * Files the editor opens from their bytes rather than as text: office documents, books, mail and pictures.
 * The kind names the family a file's name puts it in; what it really is gets decided from its content.
 */
export type DocumentKind =
  | 'docx'
  | 'doc'
  | 'xlsx'
  | 'xls'
  | 'pptx'
  | 'ppt'
  | 'pdf'
  | 'epub'
  | 'msg'
  | 'eml'
  | 'image'

const documents: Record<string, DocumentKind> = {
  docx: 'docx',
  docm: 'docx',
  dotx: 'docx',
  dotm: 'docx',
  doc: 'doc',
  dot: 'doc',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
  xltx: 'xlsx',
  xltm: 'xlsx',
  xls: 'xls',
  xlt: 'xls',
  pptx: 'pptx',
  pptm: 'pptx',
  ppsx: 'pptx',
  ppsm: 'pptx',
  potx: 'pptx',
  potm: 'pptx',
  ppt: 'ppt',
  pps: 'ppt',
  pot: 'ppt',
  pdf: 'pdf',
  epub: 'epub',
  msg: 'msg',
  eml: 'eml',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  bmp: 'image',
  avif: 'image',
  ico: 'image',
}

/** The document family the file's name puts it in, or null when it opens as text. */
export function documentKind(path: string): DocumentKind | null {
  return documents[extensionOf(path)] ?? null
}

/** The label the editor shows for a document: what it is, then the format. */
export function documentLabel(path: string): string {
  const ext = extensionOf(path).toUpperCase()
  switch (documentKind(path)) {
    case 'docx':
    case 'doc':
      return `DOCUMENT · ${ext}`
    case 'xlsx':
    case 'xls':
      return `WORKBOOK · ${ext}`
    case 'pptx':
    case 'ppt':
      return `SLIDES · ${ext}`
    case 'pdf':
      return 'PDF'
    case 'epub':
      return 'BOOK · EPUB'
    case 'msg':
    case 'eml':
      return `MAIL · ${ext}`
    case 'image':
      return `PICTURE · ${ext}`
    default:
      return ext
  }
}

/** Whether XML text looks like a netlist the preview can draw (checked on the head of the file only). */
export function looksLikeNetlistXml(source: string): boolean {
  return /<export[\s>]/.test(source.slice(0, 4096))
}

/**
 * Whether a previewable file opens as its drawing rather than as code. Hardware formats do. XML is mostly
 * configuration that people open to edit, so only a netlist export opens drawn; the rest opens as code with
 * the structure view one click away.
 */
export function opensAsPreview(path: string, text: string): boolean {
  const kind = previewKind(path)
  if (kind === null) return false
  if (kind === 'xml') return looksLikeNetlistXml(text)
  // UCSC's multiple alignment format shares the .maf extension: it opens as code.
  if (kind === 'variants' && variantFormatOf(path) === 'maf') return !isAlignmentMaf(text)
  return true
}

/** Extensions whose files may be binary and still preview (STL comes in ASCII and binary forms). */
const maybeBinary = new Set(['stl'])

/**
 * Whether to open the file from its bytes: its format has a binary form the preview can draw, or (variant
 * files) one too large to edit as text can still be shown read only.
 */
export function mayBeBinary(path: string): boolean {
  return maybeBinary.has(extensionOf(path)) || previewKind(path) === 'variants'
}

/** What the status bar says about a file opened from its bytes, which is shown but never saved. */
export function readOnlyLabel(path: string): string {
  return previewKind(path) === 'variants' && !isCompressedVariants(path)
    ? 'TOO LARGE TO EDIT · READ ONLY'
    : 'BINARY · READ ONLY'
}

/** The bytes as text when they are valid UTF-8, or null for a binary file. */
export function utf8Text(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** Files that are written to be read: the editor shows them rendered, live, beside their source. */
export type ProseKind = 'markdown' | 'latex'

export function proseKind(path: string): ProseKind | null {
  const ext = extensionOf(path)
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'tex' || ext === 'ltx' || ext === 'latex') return 'latex'
  return null
}
