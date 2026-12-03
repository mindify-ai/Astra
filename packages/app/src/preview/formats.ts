/** What the editor can draw a file as, besides code. */
export type PreviewKind = 'mesh' | 'pcb' | 'schematic' | 'gerber' | 'spice' | 'table'

const byExtension: Record<string, PreviewKind> = {
  stl: 'mesh',
  obj: 'mesh',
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
  csv: 'table',
  tsv: 'table',
  tab: 'table',
}

/** The file's extension, lower case, without the dot ('' when it has none). */
export function extensionOf(path: string): string {
  const name = path.split('/').pop() ?? path
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** How the file previews, or null when it is only code. */
export function previewKind(path: string): PreviewKind | null {
  return byExtension[extensionOf(path)] ?? null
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
    case 'table':
      return `TABLE · ${ext}`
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
