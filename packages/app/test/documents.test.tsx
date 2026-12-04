import { readFileSync } from 'node:fs'
import { demoSeed, type FilesHost, MockClient, memoryFiles, type SeedFile } from '@astra/client'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import type { HostCapabilities } from '../src/context'
import { DocumentError } from '../src/preview/docs/bytes'
import { openCsv, saveCsv } from '../src/preview/docs/csv'
import { openDoc } from '../src/preview/docs/doc'
import { openDocument, saveDocument } from '../src/preview/docs/document'
import {
  type DocParagraph,
  joinParagraph,
  openDocx,
  paragraphs,
  runsOf,
  saveDocx,
  setParagraphText,
  splitParagraph,
  type TextDocument,
} from '../src/preview/docs/docx'
import { chapterContent, openEpub } from '../src/preview/docs/epub'
import {
  evaluate,
  FormulaError,
  parseFormula,
  type Scope,
  shiftFormula,
  Unsupported,
} from '../src/preview/docs/formula'
import { type RichNode, richText, sanitizeHtml } from '../src/preview/docs/html'
import { openEml, openMsg, parseAddresses } from '../src/preview/docs/mail'
import { diffText, spliceRuns } from '../src/preview/docs/para'
import { extraction, movePage, openPdf, pageOrder, removePage } from '../src/preview/docs/pdf'
import { openPpt } from '../src/preview/docs/ppt'
import { bodiesOf, openPptx, savePptx, setSlideText } from '../src/preview/docs/pptx'
import { computed, setCell, shown, type Workbook } from '../src/preview/docs/sheet'
import { openXls } from '../src/preview/docs/xls'
import { openXlsx, saveXlsx } from '../src/preview/docs/xlsx'
import { readZip } from '../src/preview/docs/zip'
import { documentKind, documentLabel, previewKind, previewLabel } from '../src/preview/formats'

const here = import.meta.dirname
const sample = (name: string) => new Uint8Array(readFileSync(`${here}/../src/preview/docs/samples/${name}`))
const fixture = (name: string) => new Uint8Array(readFileSync(`${here}/fixtures/${name}`))

const texts = (doc: TextDocument) => paragraphs(doc.blocks).map((p) => p.text)
const find = (doc: TextDocument, part: string): DocParagraph => {
  const p = paragraphs(doc.blocks).find((x) => x.text.includes(part))
  if (!p) throw new Error(`no paragraph with "${part}"`)
  return p
}
const cell = (wb: Workbook, sheet: number, a1: string) => {
  const m = /^([A-Z]+)(\d+)$/.exec(a1)
  if (!m) throw new Error(a1)
  const col = [...(m[1] as string)].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1
  return shown(wb, sheet, Number(m[2]) - 1, col).text
}
/** Every tag in a sanitized tree. */
const tags = (nodes: readonly RichNode[]): string[] =>
  nodes.flatMap((n) => (typeof n === 'string' ? [] : [n.tag, ...tags(n.children)]))

describe('document formats', () => {
  it('maps file names to document kinds and labels', () => {
    expect(documentKind('a/Plan.DOCX')).toBe('docx')
    expect(documentKind('book.xlsm')).toBe('xlsx')
    expect(documentKind('old.xls')).toBe('xls')
    expect(documentKind('deck.ppt')).toBe('ppt')
    expect(documentKind('mail.msg')).toBe('msg')
    expect(documentKind('notes.md')).toBeNull()
    expect(documentLabel('q3/report.xlsm')).toBe('WORKBOOK · XLSM')
    expect(documentLabel('spec.pdf')).toBe('PDF')
    expect(documentLabel('handbook.epub')).toBe('BOOK · EPUB')
    // Delimited text stays a text file with a table preview.
    expect(documentKind('parts.csv')).toBeNull()
    expect(previewKind('parts.csv')).toBe('table')
    expect(previewLabel('parts.tsv')).toBe('TABLE · TSV')
  })

  it('decides what an office file is from its content, not its name', () => {
    const renamed = openDocument('plan.doc', sample('plan.docx'))
    expect(renamed.kind).toBe('docx')
    expect(openDocument('plan.docx', sample('plan.doc')).kind).toBe('doc')
    expect(() => openDocument('plan.docx', new Uint8Array(0))).toThrow('empty')
    expect(() => openDocument('plan.docx', new TextEncoder().encode('{\\rtf1 hello}'))).toThrow('RTF')
    expect(() => openDocument('plan.docx', new TextEncoder().encode('plain words'))).toThrow(DocumentError)
    expect(() => openDocument('spec.pdf', new TextEncoder().encode('not a pdf'))).toThrow('PDF header')
  })
})

describe('paragraph editing', () => {
  it('finds each changed stretch on its own', () => {
    expect(diffText('abc', 'abXc')).toEqual([{ start: 2, end: 2, text: 'X' }])
    expect(diffText('same', 'same')).toEqual([])
    // Two separate edits leave the words between them out of every hunk.
    const prev = 'in three stages with token buckets'
    const hunks = diffText(prev, 'in four stages with leaky buckets')
    const middle = prev.indexOf(' stages with ')
    expect(hunks.some((h) => h.end <= middle)).toBe(true)
    expect(hunks.some((h) => h.start >= middle + ' stages with '.length)).toBe(true)
    expect(hunks.every((h) => h.end <= middle || h.start >= middle + ' stages with '.length)).toBe(true)
  })

  it('rebuilds any edit from its hunks', () => {
    let seed = 7
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const word = () => ['token', 'bucket', 'stage', 'α', '你好', ' ', '\n', 'x'][random(8)] as string
    for (let i = 0; i < 400; i++) {
      const prev = Array.from({ length: random(8) }, word).join('')
      const next = Array.from({ length: random(8) }, word).join('')
      let out = ''
      let at = 0
      for (const h of diffText(prev, next)) {
        out += prev.slice(at, h.start) + h.text
        at = h.end
      }
      expect(out + prev.slice(at)).toBe(next)
    }
  })

  it('keeps formatting on the text an edit leaves alone', () => {
    const runs = [
      { text: 'The gateway moves to ' },
      { text: 'token buckets', bold: true },
      { text: ' in three stages' },
    ]
    const after = spliceRuns(runs, 'The gateway moves to leaky buckets in four stages')
    expect(after.map((r) => r.text).join('')).toBe('The gateway moves to leaky buckets in four stages')
    expect(after.find((r) => r.text.includes('buckets'))?.bold).toBe(true)
    expect(after.find((r) => r.text.includes('stages'))?.bold).toBeFalsy()
  })
})

describe('Word documents', () => {
  it('reads headings, formatting, lists and tables from a .docx', () => {
    const doc = openDocx(sample('plan.docx'))
    expect(doc.readOnly).toBe(false)
    expect(find(doc, 'Gateway rollout plan').level).toBe(1)
    const intro = find(doc, 'token buckets')
    expect(runsOf(intro).find((r) => r.text === 'token buckets')?.bold).toBe(true)
    expect(runsOf(intro).find((r) => r.text === 'can be rolled back')?.italic).toBe(true)
    expect(find(doc, 'Shadow traffic').list).toMatchObject({ ordered: false })
    expect(find(doc, 'Verify').list).toMatchObject({ ordered: true })
    const table = doc.blocks.find((b) => b.kind === 'table')
    expect(table?.kind === 'table' && table.rows.length).toBe(3)
    expect(texts(doc)).toContain('Café déjà vu — 你好')
  })

  it('saves edits, new and joined paragraphs, and leaves the rest of the file alone', () => {
    const original = sample('plan.docx')
    let doc = openDocx(original)
    doc = setParagraphText(
      doc,
      find(doc, 'token buckets').id,
      'The gateway moves to leaky buckets in four stages.',
    )
    const split = splitParagraph(doc, find(doc, 'Ten percent').id, 'Ten percent'.length)
    doc = setParagraphText(split.doc, split.id, 'Then half of them')
    const joined = joinParagraph(doc, find(doc, 'Verify').id)
    expect(joined?.caret).toBe('Steps'.length)
    doc = joined?.doc ?? doc

    const saved = saveDocx(doc)
    const again = openDocx(saved)
    expect(texts(again)).toContain('The gateway moves to leaky buckets in four stages.')
    expect(texts(again)).toContain('Ten percent')
    expect(texts(again)).toContain('Then half of them')
    expect(texts(again)).toContain('StepsVerify')
    // The bold run survived an edit that changed one of its words.
    expect(runsOf(find(again, 'leaky buckets')).find((r) => r.text.includes('buckets'))?.bold).toBe(true)
    // The new paragraph is a list item like the one it was split from.
    expect(find(again, 'Then half of them').list).toMatchObject({ ordered: false })

    // Only the main part was rewritten.
    const before = readZip(original, 'document')
    const after = readZip(saved, 'document')
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [name, bytes] of before) {
      if (name === 'word/document.xml') continue
      expect(after.get(name), name).toEqual(bytes)
    }
  })

  it('writes an unedited document back with the same text', () => {
    const doc = openDocx(sample('plan.docx'))
    expect(texts(openDocx(saveDocx(doc)))).toEqual(texts(doc))
  })

  it('reads a Word 97–2003 file read-only', () => {
    const doc = openDoc(sample('plan.doc'))
    expect(doc.readOnly).toBe(true)
    expect(find(doc, 'Gateway rollout plan').level).toBe(1)
    expect(find(doc, 'Shadow traffic').list).toMatchObject({ ordered: false })
    expect(doc.blocks.some((b) => b.kind === 'table')).toBe(true)
    expect(texts(doc)).toContain('Café déjà vu — 你好')
  })
})

describe('formulas', () => {
  const grid: Record<string, number | string> = { '0,0': 2, '1,0': 3, '2,0': 'x', '0,1': 10 }
  const scope: Scope = {
    cell: (_sheet, row, col) => grid[`${row},${col}`] ?? null,
    extent: () => ({ rows: 3, cols: 2 }),
  }
  const run = (source: string) => evaluate(parseFormula(source), scope)

  it('computes arithmetic, ranges and the common functions', () => {
    expect(run('A1+A2*2')).toBe(8)
    expect(run('SUM(A1:A3)')).toBe(5)
    expect(run('AVERAGE(A1:A2)')).toBe(2.5)
    expect(run('IF(A1>1,"big","small")')).toBe('big')
    expect(run('ROUND(2.345,2)')).toBe(2.35)
    expect(run('ROUNDUP(3,0)')).toBe(3)
    expect(run('CONCATENATE("a",A1,"b")')).toBe('a2b')
    expect(run('COUNTIF(A1:A3,">2")')).toBe(1)
    expect(run('VLOOKUP(2,A1:B2,2,FALSE)')).toBe(10)
    expect(run('-A1^2')).toBe(4)
    expect(run('"a"&"b"')).toBe('ab')
  })

  it('reports errors as values and refuses what it does not know', () => {
    expect(run('1/0')).toEqual(new FormulaError('#DIV/0!'))
    expect(run('A3+1')).toEqual(new FormulaError('#VALUE!'))
    expect(() => run('XLOOKUP(1,A1:A2,B1:B2)')).toThrow(Unsupported)
  })

  it('moves the references of a shared formula', () => {
    expect(shiftFormula('B2*C2', 1, 0)).toBe('B3*C3')
    expect(shiftFormula('$B$2*C2+SUM(A:A)', 2, 1)).toBe('$B$2*D4+SUM(B:B)')
    expect(shiftFormula('SUM($A:B)+SUM(1:$2)&"A1"&Sheet2!C3', 1, 1)).toBe(
      'SUM($A:C)+SUM(2:$2)&"A1"&Sheet2!D4',
    )
    expect(shiftFormula('A1', -1, 0)).toBe('#REF!')
  })
})

describe('workbooks', () => {
  it('reads values, formats, formulas and merged cells from an .xlsx', () => {
    const wb = openXlsx(sample('budget.xlsx'))
    expect(wb.sheets.map((s) => s.name)).toEqual(['Budget', 'Notes'])
    expect(cell(wb, 0, 'A2')).toBe('Runner nodes')
    expect(cell(wb, 0, 'D2')).toBe('482')
    expect(cell(wb, 0, 'D5')).toBe('891')
    expect(cell(wb, 0, 'F1')).toBe('2026-03-14')
    expect(cell(wb, 0, 'F2')).toBe('12.5%')
    expect(cell(wb, 0, 'F3')).toBe('TRUE')
    expect(computed(wb, 0, 1, 3).formula).toBe('B2*C2')
    expect(wb.sheets[0]?.merges).toEqual([{ r1: 6, c1: 0, r2: 6, c2: 2 }])
    expect(cell(wb, 1, 'B1')).toBe('891')
  })

  it('recomputes what depends on an edited cell, across sheets, and saves it', () => {
    const wb = setCell(openXlsx(sample('budget.xlsx')), 0, 1, 1, '10')
    expect(cell(wb, 0, 'D2')).toBe('1205')
    expect(cell(wb, 0, 'D5')).toBe('1614')
    expect(cell(wb, 1, 'B1')).toBe('1614')
    const again = openXlsx(saveXlsx(setCell(wb, 0, 5, 0, '=AVERAGE(D2:D4)')))
    expect(cell(again, 0, 'B2')).toBe('10')
    expect(cell(again, 0, 'D5')).toBe('1614')
    expect(cell(again, 0, 'A6')).toBe('538')
    expect(computed(again, 0, 5, 0).formula).toBe('AVERAGE(D2:D4)')
    expect(cell(again, 1, 'B1')).toBe('1614')
  })

  it('computes a workbook that was saved without results', () => {
    // Written by a library that stores formulas only; Excel would compute them on opening.
    const wb = openXlsx(fixture('budget-plain.xlsx'))
    expect(computed(wb, 0, 4, 3).formula).toBe('SUM(D2:D4)')
    expect(cell(setCell(wb, 0, 1, 1, '4'), 0, 'D5')).toBe('891')
  })

  it('rewrites only the sheets whose cells or results changed when saving', () => {
    const original = sample('budget.xlsx')
    const saved = saveXlsx(setCell(openXlsx(original), 0, 1, 1, '10'))
    const before = readZip(original, 'workbook')
    const after = readZip(saved, 'workbook')
    for (const [name, bytes] of before) {
      // Sheet 2 reads the edited total, so its saved result is refreshed too.
      if (/sheet[12]\.xml$|workbook\.xml$|calcChain|Content_Types|workbook\.xml\.rels$/.test(name)) continue
      expect(after.get(name), name).toEqual(bytes)
    }
  })

  it('reads an Excel 97–2003 workbook read-only, with the same values', () => {
    const wb = openXls(sample('budget.xls'))
    expect(wb.readOnly).toBe(true)
    expect(wb.sheets.map((s) => s.name)).toEqual(['Budget', 'Notes'])
    expect(cell(wb, 0, 'A2')).toBe('Runner nodes')
    expect(cell(wb, 0, 'D5')).toBe('891')
    expect(cell(wb, 0, 'F2')).toBe('12.5%')
  })

  it('round-trips delimited text exactly and rewrites only edited lines', () => {
    const text = 'part,qty\r\n"U1, SOIC-8",25\r\n"say ""hi""",3\r\nlast,1'
    const wb = openCsv(text, 'parts.csv')
    expect(cell(wb, 0, 'A2')).toBe('U1, SOIC-8')
    expect(cell(wb, 0, 'A3')).toBe('say "hi"')
    expect(saveCsv(wb)).toBe(text)
    expect(saveCsv(setCell(wb, 0, 3, 1, '2'))).toBe('part,qty\r\n"U1, SOIC-8",25\r\n"say ""hi""",3\r\nlast,2')
    const tabs = openCsv('a\tb\n1\t2\n', 'x.tsv')
    expect(cell(tabs, 0, 'B2')).toBe('2')
    expect(saveCsv(setCell(tabs, 0, 2, 0, 'new, row'))).toBe('a\tb\n1\t2\nnew, row\n')
  })
})

describe('presentations', () => {
  it('reads slides, their text, tables and notes from a .pptx', () => {
    const deck = openPptx(sample('review.pptx'))
    expect(deck.slides.map((s) => s.title)).toEqual(['Astra review', 'What shipped', 'Numbers'])
    expect(deck.width).toBe(960)
    const bullets = bodiesOf(deck.slides[1] as never).flatMap((b) => b.paragraphs.map((p) => p.text))
    expect(bullets).toEqual(expect.arrayContaining(['Mission racing', 'Reviewer picks', 'Remote runners']))
    expect(deck.slides[1]?.notes).toEqual(['Mention the relay limits.'])
    expect(deck.slides[2]?.shapes.some((s) => s.kind === 'table')).toBe(true)
  })

  it('saves edited slide text and leaves other slides alone', () => {
    const original = sample('review.pptx')
    const deck = openPptx(original)
    const target = bodiesOf(deck.slides[1] as never)
      .flatMap((b) => b.paragraphs)
      .find((p) => p.text === 'Mission racing')
    const saved = savePptx(setSlideText(deck, target?.id ?? '', 'Mission racing (GA)'))
    const again = openPptx(saved)
    expect(bodiesOf(again.slides[1] as never).flatMap((b) => b.paragraphs.map((p) => p.text))).toContain(
      'Mission racing (GA)',
    )
    const before = readZip(original, 'presentation')
    const after = readZip(saved, 'presentation')
    for (const [name, bytes] of before) {
      if (name === 'ppt/slides/slide2.xml') continue
      expect(after.get(name), name).toEqual(bytes)
    }
  })

  it('reads a PowerPoint 97–2003 file as an outline', () => {
    const deck = openPpt(sample('review.ppt'))
    expect(deck.readOnly).toBe(true)
    expect(deck.slides.map((s) => s.title)).toEqual(['Astra review', 'What shipped', 'Numbers'])
    expect(deck.slides[1]?.notes).toEqual(['Mention the relay limits.'])
  })
})

describe('books and mail', () => {
  it('reads an EPUB: contents, chapters, pictures and links between chapters', () => {
    const book = openEpub(sample('handbook.epub'))
    expect(book.title).toBe('The Runner’s Handbook')
    expect(book.author).toBe('Astra Docs')
    expect(book.toc.map((t) => t.title)).toEqual(['Starting out', 'Racing agents', 'Merging'])
    const first = chapterContent(book, 1)
    expect(richText(first)).toContain('keeps the keys')
    const image = JSON.stringify(first).match(/"src":"(data:image\/png;base64,[^"]+)"/)
    expect(image).not.toBeNull()
    expect(JSON.stringify(chapterContent(book, 2))).toContain('"to":"1#starting-out"')
  })

  it('reads an Outlook message without running or loading anything from it', () => {
    const mail = openMsg(sample('rollout.msg'))
    expect(mail.subject).toBe('Limiter rollout — go / no-go 你好')
    expect(mail.from).toEqual({ name: 'Rin Tanaka', address: 'rin@example.com' })
    expect(mail.to).toEqual([{ name: 'Sam Okafor', address: 'sam@example.com' }])
    expect(mail.cc).toEqual([{ name: 'Mei Lin', address: 'mei@example.com' }])
    expect(mail.date?.toISOString()).toBe('2026-03-14T09:30:00.000Z')
    expect(mail.attachments).toEqual([{ name: 'notes.txt', type: null, size: 33, inline: false }])
    // The body carries a script, a click handler and a tracking pixel; none of them survive.
    const html = JSON.stringify(mail.html)
    expect(html).not.toMatch(/script|onclick|alert|tracker|http:/i)
    expect(html).toContain('"href":"https://example.com/plan"')
    expect(mail.remote).toBe(1)
  })

  it('reads an internet message: encoded headers, parts and attachments', () => {
    const raw = [
      'From: =?UTF-8?B?QW5hIFDDqXJleg==?= <ana@example.com>',
      'To: "Lee, Sam" <sam@example.com>, kim@example.com',
      'Subject: =?utf-8?Q?Caf=C3=A9_plan?=',
      ' and more',
      'Date: Sat, 14 Mar 2026 09:30:00 +0000',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: multipart/alternative; boundary="b2"',
      '',
      '--b2',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Hello caf=C3=A9 =',
      'world',
      '--b2',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p onclick="x()">Hi <b>there</b><script>alert(1)</script><img src="cid:logo1"></p>',
      '--b2--',
      '--b1',
      'Content-Type: image/png; name="logo.png"',
      'Content-ID: <logo1>',
      'Content-Disposition: inline; filename="logo.png"',
      'Content-Transfer-Encoding: base64',
      '',
      'iVBORw0KGgo=',
      '--b1',
      'Content-Type: application/pdf',
      "Content-Disposition: attachment; filename*=utf-8''r%C3%A9sum%C3%A9.pdf",
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERi0xLjQ=',
      '--b1--',
      '',
    ].join('\r\n')
    const mail = openEml(new TextEncoder().encode(raw))
    expect(mail.subject).toBe('Café plan and more')
    expect(mail.from).toEqual({ name: 'Ana Pérez', address: 'ana@example.com' })
    expect(mail.to).toEqual([
      { name: 'Lee, Sam', address: 'sam@example.com' },
      { name: '', address: 'kim@example.com' },
    ])
    expect(mail.text).toBe('Hello café world')
    expect(JSON.stringify(mail.html)).toContain('"src":"data:image/png;base64,iVBORw0KGgo="')
    expect(JSON.stringify(mail.html)).not.toMatch(/script|onclick/)
    expect(mail.attachments.map((a) => [a.name, a.inline])).toEqual([
      ['logo.png', true],
      ['résumé.pdf', false],
    ])
    expect(parseAddresses('a@x.io, "B, C" <b@x.io>')).toEqual([
      { name: '', address: 'a@x.io' },
      { name: 'B, C', address: 'b@x.io' },
    ])
    expect(() => openEml(new TextEncoder().encode('just some words'))).toThrow('mail message')
  })

  it('sanitizes HTML to an allowlist', () => {
    const nodes = sanitizeHtml(
      '<div style="position:fixed"><a href="javascript:alert(1)">x</a><a href="https://ok.example/">y</a>' +
        '<iframe src="https://evil.example"></iframe><form><input name="p"></form>' +
        '<img src="https://evil.example/p.gif" onerror="x()"><svg><script>1</script></svg><font color=red>z</font></div>',
      { image: () => null, link: (href) => (href.startsWith('https://') ? { href } : null) },
    )
    expect([...new Set(tags(nodes))].sort()).toEqual(['a', 'div', 'img'])
    const json = JSON.stringify(nodes)
    expect(json).not.toMatch(/javascript|evil|onerror|style|iframe|form|input/)
    expect(json).toContain('"href":"https://ok.example/"')
    expect(richText(nodes)).toContain('z')
  })
})

describe('PDF pages', () => {
  it('rearranges pages without touching the file', () => {
    const file = openPdf(sample('spec.pdf'))
    expect(file.order).toBeNull()
    expect(pageOrder(file, 3)).toEqual([0, 1, 2])
    const moved = movePage(file, 3, 2, 0)
    expect(moved.order).toEqual([2, 0, 1])
    expect(moved.bytes).toBe(file.bytes)
    expect(removePage(moved, 3, 2).order).toEqual([2, 0])
    // Back in the file's own order is the same as never having moved.
    expect(movePage(moved, 3, 0, 2).order).toBeNull()
    // A PDF keeps at least one page.
    const one = removePage(removePage(file, 3, 0), 3, 0)
    expect(removePage(one, 3, 0)).toBe(one)
    expect(extraction([2, 0])).toEqual({ includePages: [0, 2], pageIndices: [1, 0] })
  })
})

// ── In the editor ──────────────────────────────────────────────────────────

const seed: SeedFile = {
  ...demoSeed,
  entities: demoSeed.entities.map((e) =>
    e.kind === 'repository' && e.id === 'r-gateway' ? { ...e, path: '/work/gateway' } : e,
  ),
}
function mount(host: HostCapabilities) {
  const client = new MockClient({ seed, latency: 0 })
  return render(<AstraApp client={client} platform="mac" history={{ memory: '/code' }} host={host} />)
}
const openFile = async (name: string) => {
  const tree = await screen.findByRole('tree', { name: 'Files' })
  fireEvent.click(await within(tree).findByRole('treeitem', { name }))
}
const save = () => fireEvent.keyDown(window, { key: 's', metaKey: true })

describe('documents in the editor', () => {
  it('opens a .docx, edits a paragraph in place, and saves the file', async () => {
    const files = memoryFiles({ 'plan.docx': sample('plan.docx') })
    mount({ files })
    const user = userEvent.setup()
    await openFile('plan.docx')

    const view = await screen.findByRole('region', { name: 'Preview: DOCUMENT · DOCX' }, { timeout: 5000 })
    const paragraph = within(view)
      .getAllByRole('textbox', { name: 'Paragraph' })
      .find((el) => el.textContent?.includes('token buckets'))
    await user.click(paragraph as HTMLElement)
    const field = view.querySelector('textarea') as HTMLTextAreaElement
    expect(field.value).toContain('token buckets')
    await user.type(field, ' Reviewed.')
    expect(await screen.findByText('UNSAVED')).toBeTruthy()

    // Undo takes the typing back as one step; redo returns it.
    await user.click(within(view).getByRole('button', { name: 'UNDO' }))
    expect(within(view).queryByDisplayValue(/Reviewed\./)).toBeNull()
    await user.click(within(view).getByRole('button', { name: 'REDO' }))

    save()
    await waitFor(() => expect(screen.queryByText('UNSAVED')).toBeNull())
    const written = await (files as Required<FilesHost>).readBytes('/work/gateway', 'plan.docx')
    const saved = openDocx(written)
    expect(texts(saved).some((t) => t.endsWith('rolled back. Reviewed.'))).toBe(true)
    expect(runsOf(find(saved, 'token buckets')).find((r) => r.text === 'token buckets')?.bold).toBe(true)
  })

  it('opens a workbook, recomputes on edit, and saves it', async () => {
    const files = memoryFiles({ 'budget.xlsx': sample('budget.xlsx') })
    mount({ files })
    const user = userEvent.setup()
    await openFile('budget.xlsx')

    const grid = await screen.findByRole('grid', { name: 'Sheet Budget' }, { timeout: 5000 })
    expect(within(grid).getByRole('gridcell', { name: 'D5 891' })).toBeTruthy()
    fireEvent.mouseDown(within(grid).getByRole('gridcell', { name: 'B2 4' }))
    grid.focus()
    await user.keyboard('10{Enter}')
    expect(await within(grid).findByRole('gridcell', { name: 'D5 1614' })).toBeTruthy()
    expect((screen.getByLabelText('Cell contents') as HTMLInputElement).value).toBe('1')

    save()
    await waitFor(() => expect(screen.queryByText('UNSAVED')).toBeNull())
    const saved = openXlsx(await (files as Required<FilesHost>).readBytes('/work/gateway', 'budget.xlsx'))
    expect(cell(saved, 0, 'D5')).toBe('1614')

    await user.click(screen.getByRole('tab', { name: 'Notes' }))
    expect(await screen.findByRole('gridcell', { name: 'B1 1614' })).toBeTruthy()
  })

  it('shows slides, a book and a message, and marks read-only formats', async () => {
    const files = memoryFiles({
      'review.pptx': sample('review.pptx'),
      'review.ppt': sample('review.ppt'),
      'handbook.epub': sample('handbook.epub'),
      'rollout.msg': sample('rollout.msg'),
    })
    mount({ files })
    const user = userEvent.setup()

    await openFile('review.pptx')
    const slides = await screen.findByRole('navigation', { name: 'Slides' }, { timeout: 5000 })
    expect(within(slides).getAllByRole('button').length).toBe(3)
    await user.click(within(slides).getByRole('button', { name: 'Slide 2: What shipped' }))
    expect(screen.getByText('Mention the relay limits.')).toBeTruthy()
    expect(screen.getByText('SAVED')).toBeTruthy()

    await openFile('review.ppt')
    expect(await screen.findByRole('article', { name: 'Slide 1' })).toBeTruthy()
    expect(screen.getByText('READ ONLY')).toBeTruthy()

    await openFile('handbook.epub')
    const contents = await screen.findByRole('navigation', { name: 'Contents' })
    await user.click(within(contents).getByRole('button', { name: 'Racing agents' }))
    expect(await screen.findByText('One worktree per agent')).toBeTruthy()
    // A link to another chapter turns the page.
    await user.click(screen.getByRole('link', { name: 'Starting out' }))
    expect(await screen.findByText(/keeps the keys/)).toBeTruthy()

    await openFile('rollout.msg')
    expect(await screen.findByRole('heading', { name: 'Limiter rollout — go / no-go 你好' })).toBeTruthy()
    expect(screen.getByText('1 REMOTE PICTURE NOT LOADED')).toBeTruthy()
    expect(screen.getByText('notes.txt')).toBeTruthy()
    expect(document.querySelector('script[src], [onclick]')).toBeNull()
  })

  it('edits delimited text through its table preview', async () => {
    const files = memoryFiles({ 'parts.csv': 'part,qty\nR1,200\n"U1, SOIC-8",25\n' })
    mount({ files })
    const user = userEvent.setup()
    await openFile('parts.csv')
    const grid = await screen.findByRole('grid', { name: /Sheet/ }, { timeout: 5000 })
    fireEvent.mouseDown(within(grid).getByRole('gridcell', { name: 'B2 200' }))
    grid.focus()
    await user.keyboard('250{Enter}')
    expect(await screen.findByText('UNSAVED')).toBeTruthy()
    save()
    await waitFor(async () =>
      expect(await files.read('/work/gateway', 'parts.csv')).toBe('part,qty\nR1,250\n"U1, SOIC-8",25\n'),
    )
  })

  it('says so when a file is damaged', async () => {
    mount({ files: memoryFiles({ 'broken.docx': new TextEncoder().encode('not a document') }) })
    await openFile('broken.docx')
    expect((await screen.findByRole('alert')).textContent).toBe(
      "broken.docx can't be opened: This file isn’t a Word document Astra can read.",
    )
  })

  it('says so when the host cannot read documents', async () => {
    const inner = memoryFiles({ 'plan.docx': sample('plan.docx') })
    const textOnly: FilesHost = { list: inner.list, read: inner.read, write: inner.write }
    mount({ files: textOnly })
    await openFile('plan.docx')
    expect((await screen.findByRole('alert')).textContent).toContain('can only open text files')
  })

  it('saves through the document dispatcher and refuses read-only kinds', async () => {
    const model = openDocument('spec.pdf', sample('spec.pdf'))
    expect(model.kind).toBe('pdf')
    const docx = openDocument('plan.docx', sample('plan.docx'))
    const written = await saveDocument(docx)
    expect(written.model).toBe(docx)
    expect(openDocx(written.bytes).blocks.length).toBe((docx as TextDocument).blocks.length)
    await expect(saveDocument(openDocument('plan.doc', sample('plan.doc')))).rejects.toThrow('read-only')
  })
})
