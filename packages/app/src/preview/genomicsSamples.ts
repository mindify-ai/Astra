/**
 * Sample genomics files for the web demo's editor: a small annotated germline VCF (three samples, VEP-style CSQ
 * annotations), a somatic MAF (four tumour samples) and the VCF again compressed as BGZF, the way bgzip and
 * tabix write it. The variants are synthetic, made by a seeded generator: they show the formats, not biology.
 */

import { GRCH38_LENGTHS } from './variants'

/** A small seeded generator (mulberry32), so the samples are the same on every load. */
function random(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** GRCh38 primary assembly lengths, for the ##contig lines. */
const CONTIGS: [string, number][] = Object.entries(GRCH38_LENGTHS)
  .filter(([name]) => name !== 'MT')
  .map(([name, length]) => [`chr${name}`, length])

const GENES = [
  'BRCA1',
  'BRCA2',
  'TP53',
  'APOE',
  'CFTR',
  'MTHFR',
  'LDLR',
  'PCSK9',
  'HFE',
  'MYH7',
  'TTN',
  'SCN5A',
]
const CONSEQUENCES = [
  'missense_variant',
  'synonymous_variant',
  'intron_variant',
  'intron_variant',
  'upstream_gene_variant',
  '3_prime_UTR_variant',
  'frameshift_variant',
  'splice_region_variant',
  'stop_gained',
]
const IMPACT: Record<string, string> = {
  missense_variant: 'MODERATE',
  synonymous_variant: 'LOW',
  intron_variant: 'MODIFIER',
  upstream_gene_variant: 'MODIFIER',
  '3_prime_UTR_variant': 'MODIFIER',
  frameshift_variant: 'HIGH',
  splice_region_variant: 'LOW',
  stop_gained: 'HIGH',
}
const BASES = ['A', 'C', 'G', 'T']
/** Germline SNVs are about twice as often transitions (purine to purine, pyrimidine to pyrimidine). */
const TRANSITION: Record<string, string> = { A: 'G', G: 'A', C: 'T', T: 'C' }
const TRANSVERSIONS: Record<string, string[]> = { A: ['C', 'T'], G: ['C', 'T'], C: ['A', 'G'], T: ['A', 'G'] }

function germlineVcf(): string {
  const rnd = random(20261203)
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T
  const samples = ['NA12878', 'NA12891', 'NA12892']
  const header = [
    '##fileformat=VCFv4.2',
    '##fileDate=20261203',
    '##source=AstraSampleGenerator (synthetic variants)',
    '##reference=GRCh38.fa',
    ...CONTIGS.map(([id, length]) => `##contig=<ID=${id},length=${length},assembly=GRCh38>`),
    '##FILTER=<ID=PASS,Description="All filters passed">',
    '##FILTER=<ID=LowQual,Description="QUAL below 30">',
    '##FILTER=<ID=LowDP,Description="Total depth below 10">',
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Total read depth">',
    '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele frequency in the called samples">',
    '##INFO=<ID=AC,Number=A,Type=Integer,Description="Allele count in genotypes">',
    '##INFO=<ID=AN,Number=1,Type=Integer,Description="Total number of alleles in called genotypes">',
    '##INFO=<ID=DB,Number=0,Type=Flag,Description="In dbSNP">',
    '##INFO=<ID=END,Number=1,Type=Integer,Description="End position of a structural variant">',
    '##INFO=<ID=SVTYPE,Number=1,Type=String,Description="Type of structural variant">',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence annotations from Ensembl VEP. Format: Allele|Consequence|IMPACT|SYMBOL|Gene|Feature_type|BIOTYPE">',
    '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
    '##FORMAT=<ID=GQ,Number=1,Type=Integer,Description="Genotype quality">',
    '##FORMAT=<ID=AD,Number=R,Type=Integer,Description="Allelic depths for the ref and alt alleles">',
    `#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\t${samples.join('\t')}`,
  ]
  const rows: { chrom: number; pos: number; line: string }[] = []
  for (let i = 0; i < 160; i++) {
    const c = Math.min(CONTIGS.length - 1, Math.floor(rnd() ** 1.15 * CONTIGS.length))
    const [chrom, length] = CONTIGS[c] as [string, number]
    const pos = 10000 + Math.floor(rnd() * (length - 20000))
    const ref0 = pick(BASES)
    const roll = rnd()
    let ref = ref0
    let alt: string
    let info = ''
    if (roll < 0.72) alt = rnd() < 0.67 ? (TRANSITION[ref0] as string) : pick(TRANSVERSIONS[ref0] as string[])
    else if (roll < 0.84)
      alt = ref0 + Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(BASES)).join('')
    else if (roll < 0.96) {
      ref = ref0 + Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick(BASES)).join('')
      alt = ref0
    } else {
      alt = '<DEL>'
      info = `SVTYPE=DEL;END=${pos + 500 + Math.floor(rnd() * 20000)};`
    }
    if (roll < 0.72 && rnd() < 0.06) alt = `${alt},${pick(BASES.filter((b) => b !== ref0 && b !== alt))}`
    const qual = Math.round((5 + rnd() * 900) * 10) / 10
    const dp = 6 + Math.floor(rnd() * 70)
    const filter = qual < 30 ? 'LowQual' : dp < 10 ? 'LowDP' : 'PASS'
    const gts: string[] = samples.map(() => {
      const r = rnd()
      return r < 0.3 ? '0/0' : r < 0.75 ? '0/1' : r < 0.97 ? '1/1' : './.'
    })
    if (!gts.some((g) => g === '0/1' || g === '1/1')) gts[0] = '0/1'
    const called = gts.filter((g) => g !== './.')
    const ac = called.reduce((n, g) => n + (g === '1/1' ? 2 : g === '0/1' ? 1 : 0), 0)
    const an = called.length * 2
    const consequence = pick(CONSEQUENCES)
    const gene = pick(GENES)
    const firstAlt = alt.split(',')[0] as string
    const csq = `${firstAlt}|${consequence}|${IMPACT[consequence]}|${gene}|ENSG${String(100000 + Math.floor(rnd() * 900000)).padStart(11, '0')}|Transcript|protein_coding`
    info += `DP=${dp};AF=${(ac / an).toFixed(3)};AC=${ac};AN=${an}${rnd() < 0.5 ? ';DB' : ''};CSQ=${csq}`
    const id = info.includes(';DB') ? `rs${1000000 + Math.floor(rnd() * 90000000)}` : '.'
    const cols = gts.map((g) => {
      const sdp = Math.max(1, Math.round(dp / 3 + rnd() * 8))
      const altReads = g === '1/1' ? sdp : g === '0/1' ? Math.round(sdp * (0.35 + rnd() * 0.3)) : 0
      return g === './.'
        ? './.:.:.:.'
        : `${g}:${sdp}:${10 + Math.floor(rnd() * 89)}:${sdp - altReads},${altReads}`
    })
    rows.push({
      chrom: c,
      pos,
      line: [chrom, pos, id, ref, alt, qual, filter, info, 'GT:DP:GQ:AD', ...cols].join('\t'),
    })
  }
  rows.sort((a, b) => a.chrom - b.chrom || a.pos - b.pos)
  return `${[...header, ...rows.map((r) => r.line)].join('\n')}\n`
}

const MAF_COLUMNS = [
  'Hugo_Symbol',
  'Entrez_Gene_Id',
  'Center',
  'NCBI_Build',
  'Chromosome',
  'Start_Position',
  'End_Position',
  'Strand',
  'Variant_Classification',
  'Variant_Type',
  'Reference_Allele',
  'Tumor_Seq_Allele1',
  'Tumor_Seq_Allele2',
  'dbSNP_RS',
  'Tumor_Sample_Barcode',
  'Matched_Norm_Sample_Barcode',
  'HGVSc',
  'HGVSp_Short',
  't_depth',
  't_ref_count',
  't_alt_count',
  'n_depth',
  'FILTER',
]

/** Genes with a chromosome and a coding-region window (GRCh38) to place synthetic mutations in. */
const DRIVERS: [string, string, number, number, number][] = [
  ['TP53', 'chr17', 7668402, 7687550, 7157],
  ['KRAS', 'chr12', 25205246, 25250929, 3845],
  ['PIK3CA', 'chr3', 179148114, 179240093, 5290],
  ['BRAF', 'chr7', 140719327, 140924929, 673],
  ['EGFR', 'chr7', 55019017, 55211628, 1956],
  ['APC', 'chr5', 112707498, 112846239, 324],
  ['PTEN', 'chr10', 87863113, 87971930, 5728],
  ['ARID1A', 'chr1', 26693236, 26782104, 8289],
  ['KMT2D', 'chr12', 49018975, 49060794, 8085],
  ['SMAD4', 'chr18', 51028394, 51085045, 4089],
  ['NOTCH1', 'chr9', 136494433, 136546048, 4851],
  ['FBXW7', 'chr4', 152320544, 152536873, 55294],
]
const AMINO = [
  'A',
  'R',
  'N',
  'D',
  'C',
  'Q',
  'E',
  'G',
  'H',
  'I',
  'L',
  'K',
  'M',
  'F',
  'P',
  'S',
  'T',
  'W',
  'Y',
  'V',
]

function somaticMaf(): string {
  const rnd = random(41)
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T
  const samples = ['COHORT-001-T', 'COHORT-002-T', 'COHORT-003-T', 'COHORT-004-T']
  const lines = ['#version 2.4', '#source AstraSampleGenerator (synthetic mutations)', MAF_COLUMNS.join('\t')]
  const rows: string[][] = []
  for (let i = 0; i < 48; i++) {
    // Earlier genes in the list are mutated more often, as drivers are.
    const [gene, chrom, from, to, entrez] = DRIVERS[
      Math.floor(rnd() ** 1.6 * DRIVERS.length)
    ] as (typeof DRIVERS)[0]
    const start = from + Math.floor(rnd() * (to - from))
    const roll = rnd()
    const codon = 10 + Math.floor(rnd() * 600)
    const aa = pick(AMINO)
    let classification: string
    let type: string
    let ref: string
    let alt: string
    let end = start
    let protein: string
    if (roll < 0.62) {
      type = 'SNP'
      ref = pick(BASES)
      alt = pick(BASES.filter((b) => b !== ref))
      const r = rnd()
      classification =
        r < 0.7 ? 'Missense_Mutation' : r < 0.85 ? 'Nonsense_Mutation' : r < 0.93 ? 'Silent' : 'Splice_Site'
      protein =
        classification === 'Missense_Mutation'
          ? `p.${aa}${codon}${pick(AMINO.filter((x) => x !== aa))}`
          : classification === 'Nonsense_Mutation'
            ? `p.${aa}${codon}*`
            : classification === 'Silent'
              ? `p.${aa}${codon}=`
              : `p.X${codon}_splice`
    } else if (roll < 0.82) {
      type = 'DEL'
      const n = 1 + Math.floor(rnd() * 3)
      ref = Array.from({ length: n }, () => pick(BASES)).join('')
      alt = '-'
      end = start + n - 1
      classification = n === 3 ? 'In_Frame_Del' : 'Frame_Shift_Del'
      protein = n === 3 ? `p.${aa}${codon}del` : `p.${aa}${codon}fs`
    } else if (roll < 0.94) {
      type = 'INS'
      ref = '-'
      alt = Array.from({ length: 1 + Math.floor(rnd() * 2) }, () => pick(BASES)).join('')
      end = start + 1
      classification = 'Frame_Shift_Ins'
      protein = `p.${aa}${codon}fs`
    } else {
      type = 'DNP'
      ref = pick(BASES) + pick(BASES)
      alt = pick(BASES) + pick(BASES)
      end = start + 1
      classification = 'Missense_Mutation'
      protein = `p.${aa}${codon}${pick(AMINO)}`
    }
    const depth = 40 + Math.floor(rnd() * 260)
    const altCount = Math.max(3, Math.round(depth * (0.05 + rnd() * 0.5)))
    const sample = pick(samples)
    rows.push([
      gene,
      String(entrez),
      'astra.sample',
      'GRCh38',
      chrom,
      String(start),
      String(end),
      '+',
      classification,
      type,
      ref,
      ref,
      alt,
      rnd() < 0.15 ? `rs${1000000 + Math.floor(rnd() * 90000000)}` : '',
      sample,
      sample.replace(/-T$/, '-N'),
      type === 'SNP' ? `c.${codon * 3}${ref}>${alt}` : '',
      protein,
      String(depth),
      String(depth - altCount),
      String(altCount),
      String(30 + Math.floor(rnd() * 120)),
      altCount < 8 ? 'low_alt_count' : 'PASS',
    ])
  }
  return `${[...lines, ...rows.map((r) => r.join('\t'))].join('\n')}\n`
}

// ── BGZF ───────────────────────────────────────────────────────────────────

let crcTable: Uint32Array | null = null

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const b of bytes) crc = (crcTable[(crc ^ b) & 0xff] as number) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Compresses bytes as BGZF: gzip members of at most 64 KiB, each saying its size in a "BC" extra field, and
 * the empty end-of-file block. The deflate data is stored (not compressed), which is valid and keeps this small.
 */
export function bgzf(data: Uint8Array, blockSize = 0xff00): Uint8Array {
  const blocks: Uint8Array[] = []
  const push = (chunk: Uint8Array) => {
    const total = 18 + 5 + chunk.length + 8
    const block = new Uint8Array(total)
    const view = new DataView(block.buffer)
    block.set([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 0xff, 6, 0, 66, 67, 2, 0], 0)
    view.setUint16(16, total - 1, true)
    block[18] = 1 // the final deflate block, stored
    view.setUint16(19, chunk.length, true)
    view.setUint16(21, ~chunk.length & 0xffff, true)
    block.set(chunk, 23)
    view.setUint32(23 + chunk.length, crc32(chunk), true)
    view.setUint32(27 + chunk.length, chunk.length, true)
    blocks.push(block)
  }
  for (let at = 0; at < data.length; at += blockSize) push(data.subarray(at, at + blockSize))
  push(new Uint8Array(0)) // the end-of-file marker
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0))
  let o = 0
  for (const b of blocks) {
    out.set(b, o)
    o += b.length
  }
  return out
}

let textCache: Record<string, string> | null = null

export function genomicsSampleFiles(): Record<string, string> {
  textCache ??= {
    'genomics/README.md':
      '# Genomics\n\nSample variant files. They open as a table: see where the variants fall along the genome, filter and sort them, and select one to read every field. Edits in the panel change the file; **⌘S** saves it. **CODE** in the status bar shows the text. The `.vcf.gz` opens read only. The variants are synthetic.\n',
    'genomics/germline.vcf': germlineVcf(),
    'genomics/somatic.maf': somaticMaf(),
  }
  return textCache
}

let binaryCache: Record<string, Uint8Array> | null = null

export function genomicsSampleBinaryFiles(): Record<string, Uint8Array> {
  binaryCache ??= {
    'genomics/germline.vcf.gz': bgzf(
      new TextEncoder().encode(genomicsSampleFiles()['genomics/germline.vcf']),
    ),
  }
  return binaryCache
}
