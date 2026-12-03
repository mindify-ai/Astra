/** What the editor can draw a file as, besides code. */
export type PreviewKind = 'mesh' | 'pcb' | 'schematic' | 'gerber' | 'spice'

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
    default:
      return ext
  }
}
