import { demoSeed, MockClient, memoryFiles } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import { mayBeBinary, opensAsPreview, previewKind, previewLabel, readOnlyLabel } from '../src/preview/formats'
import { bgzf } from '../src/preview/genomicsSamples'
import { sampleBinaryFiles, sampleFiles } from '../src/preview/samples'
import {
  classify,
  compareChromosomes,
  deleteRecord,
  duplicateRecord,
  genotypeOf,
  gunzipText,
  gzipMembers,
  isSorted,
  parseMaf,
  parseStructured,
  parseVcf,
  setField,
  sortRecords,
  summarise,
  V,
  validateField,
} from '../src/preview/variants'

const VCF = [
  '##fileformat=VCFv4.2',
  '##reference=GRCh38.fa',
  '##contig=<ID=chr2,length=1000>',
  '##contig=<ID=chr1,length=2000>',
  '##FILTER=<ID=q10,Description="Quality below 10">',
  '##INFO=<ID=DP,Number=1,Type=Integer,Description="Total depth">',
  '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele frequency">',
  '##INFO=<ID=DB,Number=0,Type=Flag,Description="dbSNP membership, build 129">',
  '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence annotations from Ensembl VEP. Format: Allele|Consequence|IMPACT|SYMBOL">',
  '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
  '##FORMAT=<ID=GQ,Number=1,Type=Integer,Description="Genotype quality">',
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\tS2',
  'chr2\t100\trs1\tA\tG\t50\tPASS\tDP=14;AF=0.5;DB;CSQ=G|missense_variant&splice_region_variant|MODERATE|GENE2\tGT:GQ\t0/1:48\t1|1:43',
  'chr2\t300\t.\tC\tT,A\t3\tq10\tDP=4\tGT:GQ\t1/2:3\t./.:.',
  'chr1\t50\t.\tG\tGTT\t60\tPASS\tDP=30\tGT\t0/0\t0/1',
  'chr1\t20\t.\tGAT\tG\t.\tPASS\t.\tGT\t0|1\t0/0',
  'chr1\tabc\t.\tA\tT\t.\tPASS\t.',
  'chr1\t900\t.\tN\t<DEL>\t.\tPASS\tSVTYPE=DEL;END=1200\tGT\t0/1\t0/0',
  '',
].join('\n')

const MAF_TEXT = [
  '#version 2.4',
  [
    'Hugo_Symbol',
    'Chromosome',
    'Start_Position',
    'End_Position',
    'Variant_Classification',
    'Variant_Type',
    'Reference_Allele',
    'Tumor_Seq_Allele1',
    'Tumor_Seq_Allele2',
    'Tumor_Sample_Barcode',
    'HGVSp_Short',
    't_ref_count',
    't_alt_count',
    'dbSNP_RS',
  ].join('\t'),
  'TP53\t17\t7675088\t7675088\tMissense_Mutation\tSNP\tC\tC\tT\tT-01\tp.R175H\t60\t40\t',
  'KRAS\t12\t25245350\t25245350\tMissense_Mutation\tSNP\tC\tC\tA\tT-02\tp.G12V\t75\t25\t',
  'TP53\t17\t7674220\t7674221\tFrame_Shift_Del\tDEL\tAG\tAG\t-\tT-02\tp.E285fs\t10\t10\t',
  'PTEN\t10\t87933147\t87933148\tFrame_Shift_Ins\tINS\t-\t-\tA\tT-01\tp.K6fs\t\t\t',
].join('\r\n')

describe('genomics formats', () => {
  it('recognises VCF and MAF files, plain and compressed', () => {
    expect(previewKind('calls/sample.vcf')).toBe('variants')
    expect(previewKind('calls/SAMPLE.VCF')).toBe('variants')
    expect(previewKind('cohort.maf')).toBe('variants')
    expect(previewKind('calls/sample.vcf.gz')).toBe('variants')
    expect(previewKind('calls/sample.vcf.bgz')).toBe('variants')
    expect(previewKind('archive.tar.gz')).toBeNull()
    expect(previewLabel('a.vcf')).toBe('GENOMICS · VCF')
    expect(previewLabel('a.maf')).toBe('GENOMICS · MAF')
    expect(previewLabel('a.vcf.gz')).toBe('GENOMICS · VCF · GZIP')
    expect(mayBeBinary('a.vcf.gz')).toBe(true)
    // A plain variant file opens from its bytes too, so one too large to edit can still be shown.
    expect(mayBeBinary('a.vcf')).toBe(true)
    expect(readOnlyLabel('a.vcf')).toBe('TOO LARGE TO EDIT · READ ONLY')
    expect(readOnlyLabel('a.vcf.gz')).toBe('BINARY · READ ONLY')
    expect(mayBeBinary('a.tar.gz')).toBe(false)
  })

  it('opens variant files as a table, except a UCSC alignment that shares the .maf extension', () => {
    expect(opensAsPreview('a.vcf', VCF)).toBe(true)
    expect(opensAsPreview('a.maf', MAF_TEXT)).toBe(true)
    expect(opensAsPreview('chr22.maf', '##maf version=1 scoring=tba.v8\n\na score=23262.0\n')).toBe(false)
  })
})

describe('VCF', () => {
  const file = parseVcf(VCF)

  it('reads the header: version, contigs, filters, INFO and FORMAT definitions, samples', () => {
    expect(file.version).toBe('VCFv4.2')
    expect(file.contigs).toEqual([
      { id: 'chr2', length: 1000 },
      { id: 'chr1', length: 2000 },
    ])
    expect(file.filters.get('q10')).toBe('Quality below 10')
    expect(file.info.get('DB')).toEqual({
      id: 'DB',
      number: '0',
      type: 'Flag',
      description: 'dbSNP membership, build 129',
    })
    expect(file.formatFields.has('GQ')).toBe(true)
    expect(file.samples).toEqual(['S1', 'S2'])
    expect(file.meta).toContainEqual({ key: 'reference', value: 'GRCh38.fa' })
  })

  it('reads records with their kind, annotation and genotypes, and reports rows it cannot read', () => {
    expect(file.records.map((r) => r.kind)).toEqual(['snv', 'snv', 'ins', 'del', 'sv'])
    const [first, second, , , sv] = file.records
    expect(first).toMatchObject({
      line: 12,
      chrom: 'chr2',
      pos: 100,
      id: 'rs1',
      qual: 50,
      gene: 'GENE2',
      consequence: 'missense_variant',
      vaf: 0.5,
      genotypes: ['het', 'alt'],
    })
    expect(second?.alt).toEqual(['T', 'A'])
    expect(second?.genotypes).toEqual(['het', 'missing'])
    expect(sv?.end).toBe(1200)
    expect(file.skipped).toEqual([{ line: 16, reason: 'POS “abc” isn’t a whole number' }])
  })

  it('summarises types, Ti/Tv, filters and calls per sample', () => {
    const s = summarise(file)
    expect(s.kinds).toEqual({ snv: 2, mnv: 0, ins: 1, del: 1, complex: 0, sv: 1 })
    // A>G is a transition; C>T a transition; C>A a transversion.
    expect(s.titv).toBe(2)
    expect(s.passing).toBe(4)
    expect(s.multiallelic).toBe(1)
    expect(s.filters).toEqual([
      { id: 'PASS', count: 4, key: 'PASS' },
      { id: 'q10', count: 1, key: 'q10' },
    ])
    expect(s.perSample).toEqual([
      { sample: 'S1', count: 4 },
      { sample: 'S2', count: 2 },
    ])
    // The header's contig order comes first.
    expect(s.chromosomes).toEqual(['chr2', 'chr1'])
  })

  it('refuses text that is not a VCF', () => {
    expect(() => parseVcf('hello\nworld')).toThrow(/isn’t a VCF/)
    expect(() => parseVcf('##fileformat=VCFv4.2\n')).toThrow(/no #CHROM/)
  })
})

describe('MAF', () => {
  const file = parseMaf(MAF_TEXT)

  it('reads a MAF with CRLF line ends: genes, samples, classifications and allele fractions', () => {
    expect(file.version).toBe('2.4')
    expect(file.records).toHaveLength(4)
    expect(file.samples).toEqual(['T-01', 'T-02'])
    expect(file.records.map((r) => r.kind)).toEqual(['snv', 'snv', 'del', 'ins'])
    expect(file.records[0]).toMatchObject({
      gene: 'TP53',
      chrom: '17',
      pos: 7675088,
      ref: 'C',
      alt: ['T'],
      protein: 'p.R175H',
      consequence: 'Missense_Mutation',
      sample: 'T-01',
      vaf: 0.4,
    })
    expect(file.records[3]?.vaf).toBeNull()
  })

  it('ranks the most mutated genes with how many samples carry them', () => {
    const s = summarise(file)
    expect(s.genes[0]).toEqual({ gene: 'TP53', count: 2, samples: 2, key: 'TP53' })
    expect(s.consequences[0]).toEqual({ name: 'Missense_Mutation', count: 2, key: 'Missense_Mutation' })
    expect(s.chromosomes).toEqual(['10', '12', '17'])
  })

  it('refuses a MAF without its required columns, and explains a UCSC alignment', () => {
    expect(() => parseMaf('Gene\tChrom\nA\t1')).toThrow(/Hugo_Symbol, Chromosome and Start_Position/)
    expect(() => parseMaf('##maf version=1\na score=1\n')).toThrow(/multiple sequence alignment/)
  })
})

describe('variant helpers', () => {
  it('classifies alleles and genotypes', () => {
    expect(classify('A', 'T')).toBe('snv')
    expect(classify('AC', 'GT')).toBe('mnv')
    expect(classify('A', 'ACG')).toBe('ins')
    expect(classify('ACG', 'A')).toBe('del')
    expect(classify('AC', 'T')).toBe('complex')
    expect(classify('A', '<DUP>')).toBe('sv')
    expect(classify('A', 'A]chr2:300]')).toBe('sv')
    expect(genotypeOf('0/0')).toBe('ref')
    expect(genotypeOf('0|1')).toBe('het')
    expect(genotypeOf('2/2')).toBe('alt')
    expect(genotypeOf('1/2')).toBe('het')
    expect(genotypeOf('./.')).toBe('missing')
    expect(genotypeOf('1')).toBe('alt')
  })

  it('parses header fields with quoted commas and escaped quotes', () => {
    const m = parseStructured('ID=X,Number=1,Description="a, \\"b\\" c",Source=vep')
    expect(m.get('Description')).toBe('a, "b" c')
    expect(m.get('Source')).toBe('vep')
  })

  it('orders chromosomes naturally', () => {
    expect(['chrX', 'chr10', 'chr2', 'chrM', 'chr1', 'chrUn_x', 'chrY'].sort(compareChromosomes)).toEqual([
      'chr1',
      'chr2',
      'chr10',
      'chrX',
      'chrY',
      'chrM',
      'chrUn_x',
    ])
  })
})

describe('editing variant files', () => {
  it('changes one field and leaves every other byte alone, CRLF included', () => {
    const next = setField(MAF_TEXT, 3, 0, 'TP53_EDITED')
    const before = MAF_TEXT.split('\r\n')
    const after = next.split('\r\n')
    expect(after[3]?.split('\t')[0]).toBe('TP53_EDITED')
    expect(after.filter((_, i) => i !== 3)).toEqual(before.filter((_, i) => i !== 3))
    expect(next.length).toBe(MAF_TEXT.length + '_EDITED'.length)
    expect(() => setField(MAF_TEXT, 3, 0, 'a\tb')).toThrow(/tabs or line breaks/)
  })

  it('validates values by column', () => {
    const vcf = parseVcf(VCF)
    expect(validateField(vcf, V.pos, '12x')).toMatch(/whole number/)
    expect(validateField(vcf, V.ref, 'AXT')).toMatch(/bases/)
    expect(validateField(vcf, V.alt, 'T,<DEL>,*')).toBeNull()
    expect(validateField(vcf, V.alt, 'T,hello')).toMatch(/ALT/)
    expect(validateField(vcf, V.qual, 'high')).toMatch(/QUAL/)
    expect(validateField(vcf, V.id, '')).toMatch(/Write \./)
    expect(validateField(vcf, V.info, 'DP=3;AF=0.1')).toBeNull()
    const maf = parseMaf(MAF_TEXT)
    expect(validateField(maf, 2, '-5')).toMatch(/Start_Position is a whole number/)
    expect(validateField(maf, 12, '7.5')).toMatch(/t_alt_count is a whole number/)
    expect(validateField(maf, 13, '')).toBeNull()
  })

  it('deletes and duplicates records', () => {
    const vcf = parseVcf(VCF)
    const fewer = parseVcf(deleteRecord(VCF, vcf.records[1]?.line as number))
    expect(fewer.records.map((r) => r.pos)).toEqual([100, 50, 20, 900])
    const more = parseVcf(duplicateRecord(VCF, vcf.records[0]?.line as number))
    expect(more.records.map((r) => r.pos)).toEqual([100, 100, 300, 50, 20, 900])
  })

  it('sorts records into genome order, keeping the header and unread rows in place', () => {
    const vcf = parseVcf(VCF)
    expect(isSorted(vcf)).toBe(false)
    const sorted = sortRecords(VCF, vcf)
    const again = parseVcf(sorted)
    expect(isSorted(again)).toBe(true)
    expect(again.records.map((r) => `${r.chrom}:${r.pos}`)).toEqual([
      'chr2:100',
      'chr2:300',
      'chr1:20',
      'chr1:50',
      'chr1:900',
    ])
    const lines = sorted.split('\n')
    expect(lines.slice(0, 12)).toEqual(VCF.split('\n').slice(0, 12))
    expect(lines[16]).toBe('chr1\tabc\t.\tA\tT\t.\tPASS\t.')
  })
})

describe('compressed VCF', () => {
  it('reads BGZF blocks and decompresses them to the original text', async () => {
    const text = sampleFiles()['genomics/germline.vcf'] as string
    const bytes = bgzf(new TextEncoder().encode(text), 4096)
    const members = gzipMembers(bytes)
    expect(members.length).toBe(Math.ceil(new TextEncoder().encode(text).length / 4096) + 1)
    expect(await gunzipText(bytes)).toEqual({ text, truncated: false })
  })

  it('stops at the limit on a line end and says so', async () => {
    const text = 'a\tb\n'.repeat(5000)
    const { text: head, truncated } = await gunzipText(bgzf(new TextEncoder().encode(text), 1000), 3000)
    expect(truncated).toBe(true)
    expect(head.endsWith('\n')).toBe(true)
    expect(head.length).toBeLessThanOrEqual(3000)
  })

  it('refuses bytes that are not gzip', async () => {
    await expect(gunzipText(new Uint8Array([1, 2, 3]))).rejects.toThrow(/isn’t gzip/)
  })
})

describe('the sample variant files', () => {
  it('read without unread rows', () => {
    const vcf = parseVcf(sampleFiles()['genomics/germline.vcf'] as string)
    expect(vcf.records.length).toBe(160)
    expect(vcf.skipped).toEqual([])
    expect(isSorted(vcf)).toBe(true)
    expect(vcf.records.every((r) => r.gene)).toBe(true)
    const maf = parseMaf(sampleFiles()['genomics/somatic.maf'] as string)
    expect(maf.records.length).toBe(48)
    expect(maf.skipped).toEqual([])
    expect(maf.samples).toHaveLength(4)
  })
})

// ── In the editor ──────────────────────────────────────────────────────────

const seedWithFolder = {
  ...demoSeed,
  entities: demoSeed.entities.map((e) =>
    e.kind === 'repository' && e.id === 'r-gateway' ? { ...e, path: '/work/gateway' } : e,
  ),
}

async function open(user: ReturnType<typeof userEvent.setup>, ...path: string[]) {
  const tree = await screen.findByRole('tree', { name: 'Files' })
  for (const name of path) await user.click(await within(tree).findByText(name))
}

describe('variant files in the editor', () => {
  it('shows a VCF as a table with its summary, and filters and sorts it', async () => {
    render(
      <AstraApp
        client={new MockClient({ seed: demoSeed, latency: 0 })}
        platform="mac"
        history={{ memory: '/code' }}
      />,
    )
    const user = userEvent.setup()
    await open(user, 'genomics', 'germline.vcf')

    const preview = await screen.findByRole('region', { name: 'Preview: GENOMICS · VCF' })
    expect(within(preview).getByRole('img', { name: 'Variants along the genome' })).toBeTruthy()
    expect(within(preview).getByText('160 VARIANTS')).toBeTruthy()
    expect(within(preview).getByText('VCFv4.2')).toBeTruthy()
    const table = within(preview).getByRole('table', { name: 'Variants' })
    expect(within(table).getAllByRole('row')).toHaveLength(161)

    await user.selectOptions(within(preview).getByRole('combobox', { name: 'Chromosome' }), 'chr1')
    const shown = within(table).getAllByRole('row').slice(1)
    expect(shown.length).toBeGreaterThan(0)
    expect(shown.every((r) => r.textContent?.startsWith('chr1'))).toBe(true)
    expect(within(preview).getByText(/^\d+ OF 160 VARIANTS$/)).toBeTruthy()

    await user.click(within(table).getByRole('button', { name: 'QUAL' }))
    await user.click(within(table).getByRole('button', { name: 'QUAL ↑' }))
    expect(within(table).getByRole('columnheader', { name: 'QUAL ↓' }).getAttribute('aria-sort')).toBe(
      'descending',
    )
    const quals = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) => Number(r.children[5]?.textContent))
    expect(quals).toEqual([...quals].sort((a, b) => b - a))
  })

  it('edits a field of a MAF record, marks the file unsaved, and saves it', async () => {
    const maf = sampleFiles()['genomics/somatic.maf'] as string
    const memory = memoryFiles({ 'somatic.maf': maf })
    const write = vi.fn(memory.write)
    render(
      <AstraApp
        client={new MockClient({ seed: seedWithFolder, latency: 0 })}
        platform="mac"
        history={{ memory: '/code' }}
        host={{ files: { ...memory, write } }}
      />,
    )
    const user = userEvent.setup()
    await open(user, 'somatic.maf')
    const preview = await screen.findByRole('region', { name: 'Preview: GENOMICS · MAF' })
    expect(within(preview).getByText('MOST MUTATED GENES')).toBeTruthy()

    const first = parseMaf(maf).records[0]
    const table = within(preview).getByRole('table', { name: 'Variants' })
    await user.click(within(table).getAllByRole('button', { name: /^Select / })[0] as HTMLElement)
    const panel = within(preview).getByRole('complementary', { name: 'Measurements' })
    const gene = within(panel).getByLabelText('Hugo_Symbol') as HTMLInputElement
    expect(gene.value).toBe(first?.gene)

    // A bad value is refused with the reason, and the file is unchanged.
    const start = within(panel).getByLabelText('Start_Position')
    await user.clear(start)
    await user.type(start, 'twelve{Enter}')
    expect(within(panel).getByRole('alert').textContent).toMatch(/whole number/)
    expect(screen.getByText('SAVED')).toBeTruthy()
    await user.keyboard('{Escape}')

    await user.clear(gene)
    await user.type(gene, 'MYGENE{Enter}')
    expect(await screen.findByText('UNSAVED')).toBeTruthy()
    expect(within(table).getAllByText('MYGENE').length).toBeGreaterThan(0)

    await user.keyboard('{Control>}s{/Control}')
    expect(write).toHaveBeenCalledTimes(1)
    const saved = write.mock.calls[0]?.[2] as string
    expect(saved.split('\n')[first?.line as number]?.split('\t')[0]).toBe('MYGENE')
    // Only that one field changed.
    expect(saved.replace('MYGENE', first?.gene as string)).toBe(maf)

    // The edit shows in CODE too.
    await user.click(screen.getByRole('button', { name: 'CODE' }))
    expect(await screen.findByLabelText('Contents of somatic.maf')).toBeTruthy()
  })

  it('deletes a record after a confirmation, and sorts an unsorted VCF', async () => {
    const memory = memoryFiles({ 'calls.vcf': VCF })
    render(
      <AstraApp
        client={new MockClient({ seed: seedWithFolder, latency: 0 })}
        platform="mac"
        history={{ memory: '/code' }}
        host={{ files: memory }}
      />,
    )
    const user = userEvent.setup()
    await open(user, 'calls.vcf')
    const preview = await screen.findByRole('region', { name: 'Preview: GENOMICS · VCF' })
    expect(within(preview).getByText('UNREAD ROWS · 1')).toBeTruthy()
    expect(within(preview).getByText('Line 17: POS “abc” isn’t a whole number.')).toBeTruthy()

    await user.click(within(preview).getByRole('button', { name: 'Select GENE2 chr2:100' }))
    const panel = within(preview).getByRole('complementary', { name: 'Measurements' })
    expect(within(panel).getByText('HET')).toBeTruthy()
    expect(within(panel).getByText('HOM ALT')).toBeTruthy()
    await user.click(within(panel).getByRole('button', { name: 'DELETE' }))
    await user.click(within(panel).getByRole('button', { name: 'CONFIRM DELETE' }))
    expect(within(preview).getByText('4 VARIANTS')).toBeTruthy()

    await user.click(within(preview).getByRole('button', { name: 'SORT FILE' }))
    expect(within(preview).queryByRole('button', { name: 'SORT FILE' })).toBeNull()
    expect(screen.getByText('UNSAVED')).toBeTruthy()
  })

  it('shows a VCF too large to edit, read only, and never saves it', async () => {
    const row = 'chr1\t100\t.\tA\tG\t50\tPASS\tDP=10;AF=0.5\n'
    const head = '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n'
    const big = head + row.repeat(Math.ceil((2.2 * 1024 * 1024) / row.length))
    const memory = memoryFiles({ 'big.vcf': big })
    const write = vi.fn(memory.write)
    render(
      <AstraApp
        client={new MockClient({ seed: seedWithFolder, latency: 0 })}
        platform="mac"
        history={{ memory: '/code' }}
        host={{ files: { ...memory, write } }}
      />,
    )
    const user = userEvent.setup()
    await open(user, 'big.vcf')
    const preview = await screen.findByRole('region', { name: 'Preview: GENOMICS · VCF' })
    expect(within(preview).getByText('2.2 MB · READ ONLY')).toBeTruthy()
    expect(within(preview).getByText(/^\d{2},\d{3} VARIANTS$/)).toBeTruthy()
    expect(within(preview).getByRole('button', { name: 'NEXT' })).toBeTruthy()
    expect(screen.getByText('TOO LARGE TO EDIT · READ ONLY')).toBeTruthy()
    await user.keyboard('{Control>}s{/Control}')
    expect(write).not.toHaveBeenCalled()
  })

  it('shows a compressed VCF read only', async () => {
    render(
      <AstraApp
        client={new MockClient({ seed: demoSeed, latency: 0 })}
        platform="mac"
        history={{ memory: '/code' }}
      />,
    )
    const user = userEvent.setup()
    await open(user, 'genomics', 'germline.vcf.gz')
    const preview = await screen.findByRole('region', { name: 'Preview: GENOMICS · VCF' })
    expect(await within(preview).findByText('COMPRESSED · READ ONLY')).toBeTruthy()
    expect(within(preview).getByText('160 VARIANTS')).toBeTruthy()
    await user.click(within(preview).getAllByRole('button', { name: /^Select / })[0] as HTMLElement)
    expect(within(preview).queryByRole('button', { name: 'DELETE' })).toBeNull()
    expect(within(preview).queryByRole('textbox', { name: 'REF' })).toBeNull()
    expect(screen.getByText('BINARY · READ ONLY')).toBeTruthy()
    expect(sampleBinaryFiles()['genomics/germline.vcf.gz']).toBeInstanceOf(Uint8Array)
  })
})
