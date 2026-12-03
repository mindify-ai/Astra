/**
 * Genomic variant files: VCF (Variant Call Format, 4.x) and MAF (Mutation Annotation Format, the GDC/TCGA
 * tab-separated form). One reader turns either into a `VariantFile`: the header, one `VariantRecord` per data
 * line, and the rows that couldn't be read. The edits (`setField`, `deleteRecord`, `duplicateRecord`,
 * `sortRecords`) rewrite only the lines they touch, so everything else in the file stays byte for byte.
 *
 * Pure TypeScript with no DOM, so the tests run it directly.
 */

export type VariantFormat = 'vcf' | 'maf'

/** What a variant changes: one base, several bases, an insertion, a deletion, a mix, or a structural event. */
export type VariantKind = 'snv' | 'mnv' | 'ins' | 'del' | 'complex' | 'sv'

export const KIND_LABEL: Record<VariantKind, string> = {
  snv: 'SNV',
  mnv: 'MNV',
  ins: 'INSERTION',
  del: 'DELETION',
  complex: 'COMPLEX',
  sv: 'STRUCTURAL',
}

/** A genotype call for one sample: homozygous reference, heterozygous, homozygous alternate, or no call. */
export type Genotype = 'ref' | 'het' | 'alt' | 'missing'

/** An INFO, FORMAT or FILTER line of a VCF header. */
export interface HeaderField {
  id: string
  number: string
  type: string
  description: string
}

export interface VariantRecord {
  /** The line of the file this record is on (0-based), which the edits address. */
  line: number
  /** The tab-separated fields, as written. */
  cells: string[]
  chrom: string
  pos: number
  /** The last reference base the variant covers. */
  end: number
  id: string
  ref: string
  alt: string[]
  qual: number | null
  filter: string
  kind: VariantKind
  /** The gene, from MAF's Hugo_Symbol or a VCF annotation (VEP CSQ, SnpEff ANN, GENE, GENEINFO). */
  gene: string | null
  /** MAF's Variant_Classification, or the consequence a VCF annotation gives. */
  consequence: string | null
  /** MAF's protein change (HGVSp_Short). */
  protein: string | null
  /** MAF's Tumor_Sample_Barcode. */
  sample: string | null
  /** Variant allele fraction: MAF t_alt_count / t_depth, or the first value of a VCF's INFO AF. */
  vaf: number | null
  /** VCF genotypes, one per sample column. */
  genotypes: Genotype[]
}

export interface SkippedRow {
  line: number
  reason: string
}

export interface VariantFile {
  format: VariantFormat
  /** `VCFv4.2`, or a MAF's `#version` comment. */
  version: string | null
  /** The column header, in file order. */
  columns: string[]
  /** The line the column header is on. */
  headerLine: number
  /** VCF sample columns; for a MAF, the distinct tumour samples. */
  samples: string[]
  info: Map<string, HeaderField>
  formatFields: Map<string, HeaderField>
  filters: Map<string, string>
  /** VCF ##contig lines, in order, with their length when given. */
  contigs: { id: string; length: number | null }[]
  /** Other header lines as key and value (`reference`, `source`, `fileDate`, …). */
  meta: { key: string; value: string }[]
  records: VariantRecord[]
  skipped: SkippedRow[]
}

/** The fixed columns of a VCF, before FORMAT and the samples. */
export const VCF_FIXED = ['CHROM', 'POS', 'ID', 'REF', 'ALT', 'QUAL', 'FILTER', 'INFO'] as const

/** VCF column positions. */
export const V = { chrom: 0, pos: 1, id: 2, ref: 3, alt: 4, qual: 5, filter: 6, info: 7, format: 8 } as const

/** The MAF columns the preview reads. Only the first three are required. */
export const MAF = {
  gene: 'Hugo_Symbol',
  chrom: 'Chromosome',
  start: 'Start_Position',
  end: 'End_Position',
  classification: 'Variant_Classification',
  type: 'Variant_Type',
  ref: 'Reference_Allele',
  allele1: 'Tumor_Seq_Allele1',
  allele2: 'Tumor_Seq_Allele2',
  sample: 'Tumor_Sample_Barcode',
  protein: 'HGVSp_Short',
  id: 'dbSNP_RS',
  altCount: 't_alt_count',
  refCount: 't_ref_count',
  depth: 't_depth',
  filter: 'FILTER',
} as const

// ── Reading ────────────────────────────────────────────────────────────────

const lineOf = (raw: string) => (raw.endsWith('\r') ? raw.slice(0, -1) : raw)

/** Which variant format a file is, from its name (`.vcf`, `.maf`, and their `.gz`/`.bgz` forms). */
export function variantFormatOf(path: string): VariantFormat | null {
  const name = (path.split('/').pop() ?? path).toLowerCase().replace(/\.(gz|bgz)$/, '')
  if (name.endsWith('.vcf')) return 'vcf'
  if (name.endsWith('.maf')) return 'maf'
  return null
}

/** Whether a `.maf` file is UCSC's multiple alignment format, which shares the extension. */
export function isAlignmentMaf(text: string): boolean {
  return /^##maf\b/.test(text.trimStart())
}

/** Reads a VCF or a MAF. Throws a readable error when the text is neither. */
export function parseVariants(text: string, format: VariantFormat): VariantFile {
  return format === 'vcf' ? parseVcf(text) : parseMaf(text)
}

/** `ID=x,Number=1,Description="a, b"` → a map; quoted values may hold commas and escaped quotes. */
export function parseStructured(body: string): Map<string, string> {
  const out = new Map<string, string>()
  let i = 0
  while (i < body.length) {
    const eq = body.indexOf('=', i)
    if (eq < 0) break
    const key = body.slice(i, eq).trim()
    let j = eq + 1
    let value = ''
    if (body[j] === '"') {
      j++
      while (j < body.length && body[j] !== '"') {
        if (body[j] === '\\' && j + 1 < body.length) j++
        value += body[j]
        j++
      }
      j++ // the closing quote
      while (j < body.length && body[j] !== ',') j++
    } else {
      const comma = body.indexOf(',', j)
      const stop = comma < 0 ? body.length : comma
      value = body.slice(j, stop)
      j = stop
    }
    out.set(key, value)
    i = j + 1
  }
  return out
}

/** The INFO field as key and value; a flag has the value `true`. */
export function parseInfo(info: string): Map<string, string | true> {
  const out = new Map<string, string | true>()
  if (info === '.' || info === '') return out
  for (const part of info.split(';')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq < 0) out.set(part, true)
    else out.set(part.slice(0, eq), part.slice(eq + 1))
  }
  return out
}

const BASES = /^[ACGTNacgtn]+$/

/** Classifies one alternate allele against the reference. */
export function classify(ref: string, alt: string): VariantKind {
  if (alt.startsWith('<') || alt.includes('[') || alt.includes(']') || alt === '*') return 'sv'
  if (!BASES.test(ref) || !BASES.test(alt)) return 'complex'
  if (ref.length === alt.length) return ref.length === 1 ? 'snv' : 'mnv'
  if (ref.length < alt.length && alt.toUpperCase().startsWith(ref.toUpperCase())) return 'ins'
  if (ref.length > alt.length && ref.toUpperCase().startsWith(alt.toUpperCase())) return 'del'
  return 'complex'
}

function kindOfAlts(ref: string, alts: string[]): VariantKind {
  const kinds = new Set(alts.filter((a) => a !== '.').map((a) => classify(ref, a)))
  if (kinds.size === 0) return 'complex'
  return kinds.size === 1 ? ([...kinds][0] as VariantKind) : 'complex'
}

/** Reads a GT value (`0/1`, `1|1`, `./.`, `0`). */
export function genotypeOf(gt: string | undefined): Genotype {
  if (!gt) return 'missing'
  const alleles = gt.split(/[/|]/)
  if (alleles.some((a) => a === '.' || a === '')) return 'missing'
  const allRef = alleles.every((a) => a === '0')
  if (allRef) return 'ref'
  return alleles.every((a) => a === alleles[0]) ? 'alt' : 'het'
}

/** Where the gene and consequence sit inside a `|`-separated annotation (VEP CSQ or SnpEff ANN). */
interface AnnotationLayout {
  key: string
  gene: number
  consequence: number
}

function annotationLayout(info: Map<string, HeaderField>): AnnotationLayout | null {
  for (const key of ['CSQ', 'ANN', 'BCSQ']) {
    const field = info.get(key)
    if (!field) continue
    const m = /Format:\s*'?([^']+)'?/i.exec(field.description)
    if (!m?.[1]) continue
    const names = m[1].split('|').map((n) => n.trim().toLowerCase())
    const gene = names.findIndex((n) => n === 'symbol' || n === 'gene_name' || n === 'gene')
    const consequence = names.findIndex((n) => n === 'consequence' || n === 'annotation')
    if (gene >= 0 || consequence >= 0) return { key, gene, consequence }
  }
  return null
}

function annotationOf(
  info: Map<string, string | true>,
  layout: AnnotationLayout | null,
): { gene: string | null; consequence: string | null } {
  let gene: string | null = null
  let consequence: string | null = null
  if (layout) {
    const value = info.get(layout.key)
    if (typeof value === 'string') {
      const first = (value.split(',')[0] ?? '').split('|')
      gene = (layout.gene >= 0 && first[layout.gene]) || null
      consequence = (layout.consequence >= 0 && first[layout.consequence]?.split('&')[0]) || null
    }
  }
  if (!gene) {
    const g = info.get('GENE') ?? info.get('GENEINFO') ?? info.get('Gene.refGene')
    if (typeof g === 'string' && g !== '.') gene = (g.split(/[:|,]/)[0] ?? '') || null
  }
  if (!consequence) {
    const c = info.get('Func.refGene') ?? info.get('EFFECT')
    if (typeof c === 'string' && c !== '.') consequence = c
  }
  return { gene, consequence }
}

const toNumber = (s: string | undefined): number | null => {
  if (s === undefined || s === '' || s === '.' || s === 'NA') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

const isInteger = (s: string) => /^\d+$/.test(s)

export function parseVcf(text: string): VariantFile {
  const raw = text.split('\n')
  const info = new Map<string, HeaderField>()
  const formatFields = new Map<string, HeaderField>()
  const filters = new Map<string, string>()
  const contigs: { id: string; length: number | null }[] = []
  const meta: { key: string; value: string }[] = []
  let version: string | null = null
  let headerLine = -1
  let columns: string[] = []

  for (let i = 0; i < raw.length; i++) {
    const line = lineOf(raw[i] as string)
    if (line.startsWith('##')) {
      const eq = line.indexOf('=')
      if (eq < 0) continue
      const key = line.slice(2, eq)
      const value = line.slice(eq + 1)
      if (key === 'fileformat') version = value
      else if (value.startsWith('<') && value.endsWith('>')) {
        const fields = parseStructured(value.slice(1, -1))
        const id = fields.get('ID') ?? ''
        const field: HeaderField = {
          id,
          number: fields.get('Number') ?? '',
          type: fields.get('Type') ?? '',
          description: fields.get('Description') ?? '',
        }
        if (key === 'INFO') info.set(id, field)
        else if (key === 'FORMAT') formatFields.set(id, field)
        else if (key === 'FILTER') filters.set(id, field.description)
        else if (key === 'contig') {
          const length = fields.get('length')
          contigs.push({ id, length: length && isInteger(length) ? Number(length) : null })
        } else meta.push({ key, value })
      } else meta.push({ key, value })
      continue
    }
    if (line.startsWith('#CHROM') || line.startsWith('#chrom')) {
      headerLine = i
      columns = line.slice(1).split('\t')
      break
    }
    if (line.trim() === '') continue
    break
  }
  if (headerLine < 0) {
    throw new Error(
      version
        ? 'This VCF has no #CHROM column header, so its records can’t be read.'
        : 'This isn’t a VCF: it has neither a ##fileformat line nor a #CHROM column header.',
    )
  }
  if (columns.length < 8)
    throw new Error('The #CHROM header needs the eight fixed VCF columns, tab-separated.')

  const samples = columns.slice(9)
  const layout = annotationLayout(info)
  const records: VariantRecord[] = []
  const skipped: SkippedRow[] = []
  for (let i = headerLine + 1; i < raw.length; i++) {
    const line = lineOf(raw[i] as string)
    if (line.trim() === '' || line.startsWith('#')) continue
    const cells = line.split('\t')
    if (cells.length < 8) {
      skipped.push({ line: i, reason: `${cells.length} of the 8 fixed columns` })
      continue
    }
    const [chrom, posText, id, ref, altText, qualText, filter, infoText] = cells as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ]
    if (!isInteger(posText)) {
      skipped.push({ line: i, reason: `POS “${posText}” isn’t a whole number` })
      continue
    }
    const pos = Number(posText)
    const alt = altText.split(',')
    const parsedInfo = parseInfo(infoText)
    const endInfo = parsedInfo.get('END')
    const end =
      typeof endInfo === 'string' && isInteger(endInfo) ? Number(endInfo) : pos + Math.max(ref.length, 1) - 1
    const { gene, consequence } = annotationOf(parsedInfo, layout)
    const af = parsedInfo.get('AF')
    const keys = (cells[V.format] ?? '').split(':')
    const gtAt = keys.indexOf('GT')
    const genotypes = samples.map((_, s) => {
      const value = cells[9 + s]
      return gtAt < 0 || value === undefined ? 'missing' : genotypeOf(value.split(':')[gtAt])
    })
    records.push({
      line: i,
      cells,
      chrom,
      pos,
      end,
      id,
      ref,
      alt,
      qual: toNumber(qualText),
      filter,
      kind: kindOfAlts(ref, alt),
      gene,
      consequence,
      protein: null,
      sample: null,
      vaf: typeof af === 'string' ? toNumber(af.split(',')[0]) : null,
      genotypes,
    })
  }
  return {
    format: 'vcf',
    version,
    columns,
    headerLine,
    samples,
    info,
    formatFields,
    filters,
    contigs,
    meta,
    records,
    skipped,
  }
}

const MAF_TYPE: Record<string, VariantKind> = {
  SNP: 'snv',
  DNP: 'mnv',
  TNP: 'mnv',
  ONP: 'mnv',
  INS: 'ins',
  DEL: 'del',
}

export function parseMaf(text: string): VariantFile {
  if (isAlignmentMaf(text)) {
    throw new Error(
      'This .maf is a multiple sequence alignment (UCSC MAF), not a mutation annotation file. Switch to CODE to read it.',
    )
  }
  const raw = text.split('\n')
  let version: string | null = null
  const meta: { key: string; value: string }[] = []
  let headerLine = -1
  let columns: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const line = lineOf(raw[i] as string)
    if (line.startsWith('#')) {
      const m = /^#\s*(\S+)\s+(.*)$/.exec(line)
      if (m?.[1] === 'version') version = m[2]?.trim() ?? null
      else if (m) meta.push({ key: m[1] as string, value: (m[2] as string).trim() })
      continue
    }
    if (line.trim() === '') continue
    headerLine = i
    columns = line.split('\t')
    break
  }
  const at = (name: string) => columns.findIndex((c) => c.toLowerCase() === name.toLowerCase())
  if (headerLine < 0 || at(MAF.gene) < 0 || at(MAF.chrom) < 0 || at(MAF.start) < 0) {
    throw new Error(
      'This isn’t a MAF: its header row needs Hugo_Symbol, Chromosome and Start_Position, tab-separated.',
    )
  }
  const col = {
    gene: at(MAF.gene),
    chrom: at(MAF.chrom),
    start: at(MAF.start),
    end: at(MAF.end),
    classification: at(MAF.classification),
    type: at(MAF.type),
    ref: at(MAF.ref),
    allele1: at(MAF.allele1),
    allele2: at(MAF.allele2),
    sample: at(MAF.sample),
    protein: at(MAF.protein),
    id: at(MAF.id),
    altCount: at(MAF.altCount),
    refCount: at(MAF.refCount),
    depth: at(MAF.depth),
    filter: at(MAF.filter),
  }
  const get = (cells: string[], i: number) => (i >= 0 ? (cells[i] ?? '') : '')
  const records: VariantRecord[] = []
  const skipped: SkippedRow[] = []
  const samples = new Set<string>()
  for (let i = headerLine + 1; i < raw.length; i++) {
    const line = lineOf(raw[i] as string)
    if (line.trim() === '' || line.startsWith('#')) continue
    const cells = line.split('\t')
    const startText = get(cells, col.start)
    if (!isInteger(startText)) {
      skipped.push({ line: i, reason: `Start_Position “${startText}” isn’t a whole number` })
      continue
    }
    const pos = Number(startText)
    const endText = get(cells, col.end)
    const ref = get(cells, col.ref)
    const a2 = get(cells, col.allele2)
    const a1 = get(cells, col.allele1)
    const altAllele = a2 && a2 !== ref ? a2 : a1 && a1 !== ref ? a1 : a2 || a1
    const type = get(cells, col.type).toUpperCase()
    const altCount = toNumber(get(cells, col.altCount))
    const refCount = toNumber(get(cells, col.refCount))
    const depth =
      toNumber(get(cells, col.depth)) ?? (altCount !== null && refCount !== null ? altCount + refCount : null)
    const sample = get(cells, col.sample) || null
    if (sample) samples.add(sample)
    records.push({
      line: i,
      cells,
      chrom: get(cells, col.chrom),
      pos,
      end: isInteger(endText) ? Number(endText) : pos + Math.max(ref.length, 1) - 1,
      id: get(cells, col.id) || '.',
      ref,
      alt: altAllele ? [altAllele] : [],
      qual: null,
      filter: get(cells, col.filter) || '.',
      kind: MAF_TYPE[type] ?? (ref && altAllele ? classifyMaf(ref, altAllele) : 'complex'),
      gene: get(cells, col.gene) || null,
      consequence: get(cells, col.classification) || null,
      protein: get(cells, col.protein) || null,
      sample,
      vaf: altCount !== null && depth ? altCount / depth : null,
      genotypes: [],
    })
  }
  return {
    format: 'maf',
    version,
    columns,
    headerLine,
    samples: [...samples],
    info: new Map(),
    formatFields: new Map(),
    filters: new Map(),
    contigs: [],
    meta,
    records,
    skipped,
  }
}

/** MAF writes indels with a `-` for the empty side. */
function classifyMaf(ref: string, alt: string): VariantKind {
  if (ref === '-') return 'ins'
  if (alt === '-') return 'del'
  return classify(ref, alt)
}

// ── Summary ────────────────────────────────────────────────────────────────

const TRANSITIONS = new Set(['AG', 'GA', 'CT', 'TC'])

export interface VariantSummary {
  records: number
  kinds: Record<VariantKind, number>
  /** Transitions over transversions among single-base substitutions; null when there are no transversions. */
  titv: number | null
  /** Records whose FILTER is PASS (VCF) or that have no filter (MAF). */
  passing: number
  multiallelic: number
  filters: { id: string; count: number }[]
  genes: { gene: string; count: number; samples: number }[]
  consequences: { name: string; count: number }[]
  /** Variants per sample: for a VCF, its non-reference calls. */
  perSample: { sample: string; count: number }[]
  chromosomes: string[]
}

export function summarise(file: VariantFile): VariantSummary {
  const kinds: Record<VariantKind, number> = { snv: 0, mnv: 0, ins: 0, del: 0, complex: 0, sv: 0 }
  let ti = 0
  let tv = 0
  let passing = 0
  let multiallelic = 0
  const filters = new Map<string, number>()
  const genes = new Map<string, { count: number; samples: Set<string> }>()
  const consequences = new Map<string, number>()
  const perSample = new Map<string, number>(file.samples.map((s) => [s, 0]))
  const chroms = new Set<string>()
  for (const r of file.records) {
    kinds[r.kind]++
    chroms.add(r.chrom)
    if (r.kind === 'snv') {
      for (const a of r.alt) {
        if (a.length !== 1 || !BASES.test(a)) continue
        if (TRANSITIONS.has(`${r.ref.toUpperCase()}${a.toUpperCase()}`)) ti++
        else tv++
      }
    }
    if (r.alt.length > 1) multiallelic++
    const pass = r.filter === 'PASS' || (file.format === 'maf' && (r.filter === '.' || r.filter === ''))
    if (pass) passing++
    for (const f of r.filter.split(';')) if (f && f !== '.') filters.set(f, (filters.get(f) ?? 0) + 1)
    if (r.gene && r.gene !== 'Unknown') {
      const g = genes.get(r.gene) ?? { count: 0, samples: new Set<string>() }
      g.count++
      if (r.sample) g.samples.add(r.sample)
      genes.set(r.gene, g)
    }
    if (r.consequence) consequences.set(r.consequence, (consequences.get(r.consequence) ?? 0) + 1)
    if (file.format === 'maf') {
      if (r.sample) perSample.set(r.sample, (perSample.get(r.sample) ?? 0) + 1)
    } else {
      r.genotypes.forEach((g, i) => {
        const s = file.samples[i] as string
        if (g === 'het' || g === 'alt') perSample.set(s, (perSample.get(s) ?? 0) + 1)
      })
    }
  }
  const byCount = <T extends { count: number }>(a: T & { key: string }, b: T & { key: string }) =>
    b.count - a.count || a.key.localeCompare(b.key)
  return {
    records: file.records.length,
    kinds,
    titv: tv > 0 ? ti / tv : null,
    passing,
    multiallelic,
    filters: [...filters].map(([id, count]) => ({ id, count, key: id })).sort(byCount),
    genes: [...genes]
      .map(([gene, g]) => ({ gene, count: g.count, samples: g.samples.size, key: gene }))
      .sort(byCount),
    consequences: [...consequences].map(([name, count]) => ({ name, count, key: name })).sort(byCount),
    perSample: [...perSample].map(([sample, count]) => ({ sample, count })),
    chromosomes: chromosomeOrder(file, chroms),
  }
}

// ── Chromosomes ────────────────────────────────────────────────────────────

/** Human chromosome lengths (GRCh38), for drawing files that don't declare their contigs, such as MAFs. */
export const GRCH38_LENGTHS: Record<string, number> = {
  '1': 248956422,
  '2': 242193529,
  '3': 198295559,
  '4': 190214555,
  '5': 181538259,
  '6': 170805979,
  '7': 159345973,
  '8': 145138636,
  '9': 138394717,
  '10': 133797422,
  '11': 135086622,
  '12': 133275309,
  '13': 114364328,
  '14': 107043718,
  '15': 101991189,
  '16': 90338345,
  '17': 83257441,
  '18': 80373285,
  '19': 58617616,
  '20': 64444167,
  '21': 46709983,
  '22': 50818468,
  X: 156040895,
  Y: 57227415,
  MT: 16569,
}

/**
 * How long a chromosome is drawn: its ##contig length, else the human length for a human chromosome name
 * (`7`, `chr7`, `chrM`), else as far as its last variant reaches.
 */
export function chromosomeLength(file: VariantFile, name: string): number {
  const declared = file.contigs.find((c) => c.id === name)?.length
  if (declared) return declared
  let last = 1
  for (const r of file.records) if (r.chrom === name && r.end > last) last = r.end
  const bare = name.replace(/^chr/i, '').toUpperCase()
  const human = GRCH38_LENGTHS[bare === 'M' ? 'MT' : bare]
  return human && human >= last ? human : last
}

/** A sort key for a chromosome name: 1–22 by number, then X, Y and the mitochondrion, then the rest. */
function chromKey(name: string): [number, number, string] {
  const bare = name.replace(/^chr/i, '')
  if (/^\d+$/.test(bare)) return [0, Number(bare), '']
  const upper = bare.toUpperCase()
  if (upper === 'X') return [1, 0, '']
  if (upper === 'Y') return [1, 1, '']
  if (upper === 'M' || upper === 'MT') return [1, 2, '']
  return [2, 0, bare]
}

export function compareChromosomes(a: string, b: string): number {
  const [ga, na, sa] = chromKey(a)
  const [gb, nb, sb] = chromKey(b)
  return ga - gb || na - nb || sa.localeCompare(sb)
}

/** The chromosomes in genome order: the header's ##contig order where it has one, else natural order. */
export function chromosomeOrder(file: VariantFile, used?: Iterable<string>): string[] {
  const seen = new Set(used ?? file.records.map((r) => r.chrom))
  const declared = file.contigs.map((c) => c.id).filter((id) => seen.has(id))
  const rest = [...seen].filter((c) => !declared.includes(c)).sort(compareChromosomes)
  return [...declared, ...rest]
}

/** Compares two records by genome position, in the file's chromosome order. */
export function recordComparator(file: VariantFile): (a: VariantRecord, b: VariantRecord) => number {
  const rank = new Map(chromosomeOrder(file).map((c, i) => [c, i]))
  return (a, b) =>
    (rank.get(a.chrom) ?? 0) - (rank.get(b.chrom) ?? 0) || a.pos - b.pos || a.end - b.end || a.line - b.line
}

/** Whether the records are already in genome order (indexers such as tabix need that). */
export function isSorted(file: VariantFile): boolean {
  const cmp = recordComparator(file)
  for (let i = 1; i < file.records.length; i++) {
    if (cmp(file.records[i - 1] as VariantRecord, file.records[i] as VariantRecord) > 0) return false
  }
  return true
}

// ── Editing ────────────────────────────────────────────────────────────────

/** Why a value can't go in a column, or null when it can. */
export function validateField(file: VariantFile, col: number, value: string): string | null {
  if (/[\t\r\n]/.test(value)) return 'A field can’t contain tabs or line breaks.'
  const name = file.columns[col] ?? ''
  if (file.format === 'vcf') {
    if (value === '') return 'Write . for a missing value.'
    switch (col) {
      case V.chrom:
        return /[\s:]/.test(value) ? 'CHROM can’t contain spaces or colons.' : null
      case V.pos:
        return isInteger(value) ? null : 'POS is a whole number.'
      case V.ref:
        return BASES.test(value) ? null : 'REF is bases: A, C, G, T or N.'
      case V.alt:
        return value
          .split(',')
          .every((a) => a === '.' || a === '*' || BASES.test(a) || /^<[^<>]+>$/.test(a) || /[[\]].*:/.test(a))
          ? null
          : 'ALT is bases, <SYMBOLIC> alleles or breakends, separated by commas.'
      case V.qual:
        return value === '.' || toNumber(value) !== null ? null : 'QUAL is a number, or . when unknown.'
      case V.info:
        return /\s/.test(value) ? 'INFO can’t contain spaces.' : null
      default:
        return null
    }
  }
  const lower = name.toLowerCase()
  if (lower === MAF.start.toLowerCase() || lower === MAF.end.toLowerCase()) {
    return isInteger(value) ? null : `${name} is a whole number.`
  }
  if (/_count$|_depth$/i.test(name) && value !== '' && value !== '.' && value !== 'NA') {
    return isInteger(value) ? null : `${name} is a whole number.`
  }
  return null
}

function splitLines(text: string) {
  return text.split('\n')
}

/** Replaces one field of one line. Throws when the line isn't a data line of the file. */
export function setField(text: string, line: number, col: number, value: string): string {
  if (/[\t\r\n]/.test(value)) throw new Error('A field can’t contain tabs or line breaks.')
  const lines = splitLines(text)
  const raw = lines[line]
  if (raw === undefined) throw new Error(`The file has no line ${line + 1}.`)
  const cr = raw.endsWith('\r')
  const cells = (cr ? raw.slice(0, -1) : raw).split('\t')
  while (cells.length <= col) cells.push('')
  cells[col] = value
  lines[line] = cells.join('\t') + (cr ? '\r' : '')
  return lines.join('\n')
}

/** Removes a record's line. */
export function deleteRecord(text: string, line: number): string {
  const lines = splitLines(text)
  if (line < 0 || line >= lines.length) throw new Error(`The file has no line ${line + 1}.`)
  lines.splice(line, 1)
  return lines.join('\n')
}

/** Copies a record's line to just below it, for adding a variant like an existing one. */
export function duplicateRecord(text: string, line: number): string {
  const lines = splitLines(text)
  const raw = lines[line]
  if (raw === undefined) throw new Error(`The file has no line ${line + 1}.`)
  lines.splice(line + 1, 0, raw)
  return lines.join('\n')
}

/**
 * Puts the records in genome order. Records move between the lines records were on; the header, comments,
 * blank lines and rows that couldn't be read stay where they are.
 */
export function sortRecords(text: string, file: VariantFile): string {
  const lines = splitLines(text)
  const slots = file.records.map((r) => r.line)
  const sorted = [...file.records].sort(recordComparator(file))
  const content = sorted.map((r) => lines[r.line] as string)
  slots.forEach((slot, i) => {
    lines[slot] = content[i] as string
  })
  return lines.join('\n')
}

// ── Compressed files ───────────────────────────────────────────────────────

/** The most text a compressed file opens to: past this the preview shows the start of the file. */
export const MAX_INFLATED_BYTES = 64 * 1024 * 1024

const isGzip = (b: Uint8Array, at: number) => b[at] === 0x1f && b[at + 1] === 0x8b && b[at + 2] === 8

/**
 * The gzip members of a BGZF file (the blocked gzip that bgzip and tabix write), found from each block's BSIZE;
 * a plain gzip file is one member.
 */
export function gzipMembers(bytes: Uint8Array): Uint8Array[] {
  if (!isGzip(bytes, 0)) throw new Error('This file isn’t gzip-compressed.')
  const members: Uint8Array[] = []
  let at = 0
  while (at < bytes.length) {
    if (!isGzip(bytes, at)) break
    const flags = bytes[at + 3] ?? 0
    let size = -1
    if (flags & 4) {
      // FEXTRA: look for the BGZF "BC" subfield, which holds the block's size minus one.
      const xlen = (bytes[at + 10] ?? 0) | ((bytes[at + 11] ?? 0) << 8)
      let p = at + 12
      const stop = p + xlen
      while (p + 4 <= stop) {
        const slen = (bytes[p + 2] ?? 0) | ((bytes[p + 3] ?? 0) << 8)
        if (bytes[p] === 66 && bytes[p + 1] === 67 && slen === 2) {
          size = ((bytes[p + 4] ?? 0) | ((bytes[p + 5] ?? 0) << 8)) + 1
          break
        }
        p += 4 + slen
      }
    }
    if (size <= 0) {
      members.push(bytes.subarray(at))
      break
    }
    members.push(bytes.subarray(at, at + size))
    at += size
  }
  return members
}

async function inflate(member: Uint8Array): Promise<Uint8Array> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(member)
      controller.close()
    },
  }).pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>)
  const reader = stream.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.byteLength
  }
  return out
}

/**
 * Decompresses a `.vcf.gz` (BGZF or plain gzip) to text. Stops at `limit` bytes, at the end of a line, and
 * says so with `truncated`.
 */
export async function gunzipText(
  bytes: Uint8Array,
  limit = MAX_INFLATED_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser can’t decompress gzip files. Decompress it with bgzip -d to edit it.')
  }
  const decoder = new TextDecoder('utf-8')
  let text = ''
  let size = 0
  for (const member of gzipMembers(bytes)) {
    const chunk = await inflate(member)
    size += chunk.byteLength
    text += decoder.decode(chunk, { stream: true })
    if (size > limit) {
      const cut = text.lastIndexOf('\n', limit)
      return { text: text.slice(0, cut < 0 ? limit : cut + 1), truncated: true }
    }
  }
  return { text: text + decoder.decode(), truncated: false }
}
