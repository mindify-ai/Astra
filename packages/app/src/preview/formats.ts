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
  vcf: 'variants',
  maf: 'variants',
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
