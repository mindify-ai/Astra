import {
  demoSeed,
  type FilesHost,
  type LatexBuild,
  type LatexHost,
  MockClient,
  memoryFiles,
  type SeedFile,
} from '@astra/client'
import { CompletionContext } from '@codemirror/autocomplete'
import { EditorView } from '@codemirror/view'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import type { HostCapabilities } from '../src/context'
import { proseKind } from '../src/preview/formats'
import { bibNames, parseBibtex } from '../src/preview/prose/bibtex'
import { latexToHtml } from '../src/preview/prose/exportHtml'
import { type Block, latexDependencies, parseLatex, plainText, texRoot } from '../src/preview/prose/latex'
import { markdownPictures, slug, splitFrontMatter } from '../src/preview/prose/markdown'
import { markdownToHtml } from '../src/preview/prose/markdownHtml'
import { loadMathStyles } from '../src/preview/prose/mathStyles'
import { resolvePath } from '../src/preview/prose/project'
import { proseSampleBinaryFiles, proseSampleFiles } from '../src/preview/prose/samples'
import { createEditorState, languageFor } from '../src/shared/codeEditor'
import { latexCompletions, setLatexHints } from '../src/shared/latexLanguage'

// pdf.js needs a worker and a canvas, which jsdom has neither of: the compiled PDF is stood in for.
vi.mock('../src/preview/prose/CompiledPdf', () => ({
  default: ({ bytes, label }: { bytes: Uint8Array; label: string }) => (
    <div role="document" aria-label={label}>
      PDF of {bytes.length} bytes
    </div>
  ),
}))

const samples = proseSampleFiles()
const paper = samples['writing/paper.tex'] as string
const sources = {
  inputs: { 'sections/method.tex': samples['writing/sections/method.tex'] as string },
  bibs: { 'refs.bib': samples['writing/refs.bib'] as string },
  today: 'December 12, 2026',
}

const flat = (blocks: readonly Block[]): Block[] =>
  blocks.flatMap((b) => ('blocks' in b ? [b, ...flat(b.blocks)] : [b]))

describe('BibTeX', () => {
  it('reads entries, string macros and joined values', () => {
    const entries = parseBibtex(`
      @string{cup = "Cambridge University Press"}
      % a comment
      @book{boyd2004, author = {Boyd, Stephen and Lieven Vandenberghe}, title = "Convex {O}ptimization",
        publisher = cup # ", UK", year = 2004}
      @article{p64, author = {Polyak, Boris T.}, pages = {1--17}, month = jan}
    `)
    expect(entries.map((e) => [e.type, e.key])).toEqual([
      ['book', 'boyd2004'],
      ['article', 'p64'],
    ])
    expect(entries[0]?.fields.publisher).toBe('Cambridge University Press, UK')
    expect(entries[0]?.fields.year).toBe('2004')
    expect(bibNames(entries[0]?.fields.author ?? '')).toEqual([
      { first: 'Stephen', last: 'Boyd' },
      { first: 'Lieven', last: 'Vandenberghe' },
    ])
  })
})

describe('LaTeX parser', () => {
  const doc = parseLatex(paper, sources)

  it('reads the sample paper with nothing to report', () => {
    expect(doc.standalone).toBe(true)
    expect(doc.diagnostics).toEqual([])
    expect(plainText(doc.title ?? [])).toBe('How Fast Does Gradient Descent Converge on a Quadratic?')
    expect(doc.authors.map((a) => plainText(a))).toEqual(['Ada Byron', 'Leonhard Euler'])
    expect(plainText(doc.date ?? [])).toBe('December 12, 2026')
    expect(doc.macros['\\R']).toBe('\\mathbb{R}')
    expect(doc.images).toEqual(['figures/convergence'])
    expect(doc.citeKeys).toEqual(expect.arrayContaining(['boyd2004', 'nesterov2004', 'polyak1964']))
    expect(doc.labels).toEqual(expect.arrayContaining(['eq:objective', 'thm:rate', 'tab:rates']))
  })

  it('numbers sections, equations, theorems and floats, across an included file', () => {
    expect(doc.outline.map((o) => `${o.number} ${o.title}`)).toEqual([
      '1 Setting',
      '2 Gradient descent',
      '3 Numbers',
      '4 Remarks',
    ])
    const blocks = flat(doc.blocks)
    const theorem = blocks.find((b) => b.type === 'theorem' && !b.proof)
    expect(theorem).toMatchObject({ name: 'Theorem', number: '2.1' })
    const math = blocks.flatMap((b) => (b.type === 'math' ? [b.tex] : []))
    expect(math[0]).toContain('\\tag{1}')
    // The first row of the align says \nonumber; the second is equation (2).
    expect(math[1]).toContain('\\tag{2}')
    expect(math[1]?.match(/\\tag/g)).toHaveLength(1)
    const floats = blocks.flatMap((b) => (b.type === 'float' ? [`${b.kind} ${b.number}`] : []))
    expect(floats).toEqual(['table 1', 'figure 1'])
    // Blocks from the included file point at the line that includes it.
    const included = doc.blocks.find(
      (b) => b.type === 'heading' && plainText(b.children) === 'Gradient descent',
    )
    expect(included?.line).toBe(paper.split('\n').findIndex((l) => l.includes('\\input{')) + 1)
  })

  it('resolves references and citations, and lists the works cited', () => {
    const text = JSON.stringify(doc.blocks)
    expect(text).not.toContain('"missing"')
    const refs = doc.blocks.find((b) => b.type === 'bibliography')
    expect(refs?.type === 'bibliography' && refs.entries.map((e) => e.label)).toEqual(['[1]', '[2]', '[3]'])
    expect(refs?.type === 'bibliography' && plainText(refs.entries[2]?.children ?? [])).toContain(
      'Boris T. Polyak. Some methods of speeding up the convergence of iteration methods.',
    )
    expect(doc.footnotes).toHaveLength(1)
  })

  it('says what is wrong, and where', () => {
    const broken = parseLatex(
      [
        '\\documentclass{article}',
        '\\begin{document}',
        'See \\ref{nope} and \\cite{nobody}.',
        '\\input{missing}',
        '\\begin{itemize}',
        '\\item one',
        '\\end{enumerate}',
        '\\end{document}',
      ].join('\n'),
      { inputs: { 'missing.tex': null } },
    )
    const said = broken.diagnostics.map((d) => `${d.severity} ${d.line}: ${d.message}`)
    expect(said.some((s) => /^warning 3: .*nope/.test(s))).toBe(true)
    expect(said.some((s) => /^warning 3: .*nobody/.test(s))).toBe(true)
    expect(said.some((s) => /^warning 4: missing\.tex wasn't found/.test(s))).toBe(true)
    expect(said.some((s) => /^error 7: .*enumerate/.test(s))).toBe(true)
  })

  it('keeps a part of a document quiet about what its main file defines', () => {
    const part = parseLatex(samples['writing/sections/method.tex'] as string, {})
    expect(part.standalone).toBe(false)
    expect(part.diagnostics.filter((d) => /undefined/.test(d.message))).toEqual([])
    expect(texRoot(samples['writing/sections/method.tex'] as string)).toBe('../paper.tex')
  })

  it('finds what a file draws on', () => {
    expect(latexDependencies(paper)).toEqual({ inputs: ['sections/method.tex'], bibs: ['refs.bib'] })
    expect(latexDependencies('% \\input{no}\n\\include{a}\\addbibresource{b.bib}')).toEqual({
      inputs: ['a.tex'],
      bibs: ['b.bib'],
    })
    expect(resolvePath('writing/sections', '../paper.tex')).toBe('writing/paper.tex')
    expect(resolvePath('writing', '../../etc/passwd')).toBeNull()
    expect(resolvePath('writing', 'https://example.com/a.png')).toBeNull()
  })
})

describe('Markdown helpers', () => {
  it('sets front matter aside without moving the lines after it', () => {
    const { frontMatter, body } = splitFrontMatter('---\ntitle: A\n---\n# Heading\n')
    expect(frontMatter).toBe('title: A')
    expect(body.split('\n').indexOf('# Heading')).toBe(3)
    expect(splitFrontMatter('# No front matter').frontMatter).toBeNull()
  })

  it('lists the repository pictures a file shows, and makes GitHub-style anchors', () => {
    expect(
      markdownPictures('![a](figs/a%20b.png "t") ![r](https://x.test/r.png) ![c][ref]\n\n[ref]: ../c.svg'),
    ).toEqual(['figs/a b.png', '../c.svg'])
    const seen = new Map<string, number>()
    expect([slug('What renders?', seen), slug('What renders', seen)]).toEqual([
      'what-renders',
      'what-renders-1',
    ])
  })
})

describe('export to HTML', () => {
  it('writes a LaTeX document as a page that stands on its own', async () => {
    const doc = parseLatex(
      `${paper.replace('\\end{document}', '\\href{javascript:alert(1)}{bad} \\end{document}')}`,
      sources,
    )
    const html = latexToHtml(doc, {
      title: 'paper',
      pictures: { 'figures/convergence': 'data:image/png;base64,AAAA' },
      math: await loadMathStyles(),
    })
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('<title>How Fast Does Gradient Descent Converge on a Quadratic?</title>')
    expect(html).toContain('<img src="data:image/png;base64,AAAA"')
    expect(html).toContain('class="katex"')
    // The math fonts are inside the file; nothing is fetched.
    expect(html).toMatch(/@font-face\{[^}]*KaTeX_Main[^}]*url\(data:font\/woff2;base64,/)
    expect(html).not.toMatch(/url\((?!data:)/)
    expect(html).not.toContain('<script')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('>bad<')
  })

  it('falls back to MathML when the fonts are not given', () => {
    const html = latexToHtml(parseLatex('$a^2$', {}), { title: 'part' })
    expect(html).toContain('<math')
    expect(html).not.toContain('@font-face')
  })

  it('writes Markdown as a page, without running or loading what the file brings', () => {
    const html = markdownToHtml(
      [
        '---',
        'title: T',
        '---',
        '# Notes & more',
        '',
        '<script>alert(1)</script>',
        '',
        '![local](a.png) ![remote](https://x.test/t.png)',
        '',
        '| a | b |',
        '| - | - |',
        '| 1 | 2 |',
        '',
        '- [x] done',
        '',
        '$x^2$',
        '',
        '```js',
        'const a = 1',
        '```',
      ].join('\n'),
      { title: 'notes', pictures: { 'a.png': 'data:image/png;base64,BBBB' } },
    )
    expect(html).toContain('<title>Notes &amp; more</title>')
    expect(html).toContain('<h1 id="notes--more">')
    expect(html).not.toContain('<script')
    expect(html).toContain('src="data:image/png;base64,BBBB"')
    // A picture from the web is not fetched by the page: it becomes a link.
    expect(html).not.toMatch(/<img[^>]*https:/)
    expect(html).toContain('<a href="https://x.test/t.png">remote</a>')
    expect(html).toContain('<table>')
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('<math')
    expect(html).toContain('hljs-keyword')
    expect(html).toContain('class="frontmatter"')
  })
})

describe('LaTeX in the code editor', () => {
  it('knows LaTeX and Markdown files', () => {
    expect(languageFor('paper.tex').label).toBe('LaTeX')
    expect(languageFor('article.cls').label).toBe('LaTeX')
    expect(languageFor('refs.bib').label).toBe('BibTeX')
    expect(proseKind('docs/paper.tex')).toBe('latex')
    expect(proseKind('README.md')).toBe('markdown')
    expect(proseKind('page.mdx')).toBeNull()
    expect(proseKind('main.ts')).toBeNull()
  })

  const complete = (text: string, path = 'a.tex') => {
    const state = createEditorState(text, path, 'test')
    const result = latexCompletions(path)(new CompletionContext(state, text.length, true))
    return result ? { from: result.from, labels: result.options.map((o) => o.label) } : null
  }

  it('completes commands, environments, labels and citation keys', () => {
    expect(complete('\\sec')?.labels).toContain('\\section')
    expect(complete('\\newcommand{\\norm}[1]{x}\n\\no')?.labels.slice(0, 1)).toEqual(['\\norm'])
    expect(complete('\\newtheorem{claim}{Claim}\n\\begin{cl')?.labels).toEqual(
      expect.arrayContaining(['claim', 'itemize', 'align*']),
    )
    expect(complete('\\label{eq:a}\\label{sec:b} see \\eqref{')?.labels).toEqual(['eq:a', 'sec:b'])
    const second = complete('\\bibitem{knuth84} \\cite{a, kn')
    expect(second).toEqual({ from: '\\bibitem{knuth84} \\cite{a, '.length, labels: ['knuth84'] })
    // What the preview read from included files and .bib files is offered too.
    setLatexHints('b.tex', { labels: ['fig:far'], citeKeys: ['boyd2004'] })
    expect(complete('\\ref{', 'b.tex')?.labels).toEqual(['fig:far'])
    expect(complete('\\citep[p.~3]{', 'b.tex')?.labels).toEqual(['boyd2004'])
    setLatexHints('b.tex', null)
    expect(complete('plain text')).toBeNull()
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
  localStorage.clear()
  const client = new MockClient({ seed, latency: 0 })
  return render(<AstraApp client={client} platform="mac" history={{ memory: '/code' }} host={host} />)
}

function spyFiles(initial: Record<string, string | Uint8Array>) {
  const inner = memoryFiles(initial)
  return {
    list: vi.fn(inner.list),
    read: vi.fn(inner.read),
    readBytes: vi.fn(inner.readBytes as NonNullable<FilesHost['readBytes']>),
    write: vi.fn(inner.write),
    writeBytes: vi.fn(inner.writeBytes as NonNullable<FilesHost['writeBytes']>),
  } satisfies FilesHost
}

async function open(user: ReturnType<typeof userEvent.setup>, ...path: string[]) {
  const tree = await screen.findByRole('tree', { name: 'Files' })
  for (const name of path) await user.click(await within(tree).findByRole('treeitem', { name }))
}

async function editorFor(path: string): Promise<EditorView> {
  const view = EditorView.findFromDOM(await screen.findByLabelText(`Contents of ${path}`))
  if (!view) throw new Error(`no editor for ${path}`)
  return view
}

const edit = (v: EditorView, from: number, to: number, insert: string) =>
  act(() => {
    v.dispatch({ changes: { from, to, insert }, userEvent: 'input' })
  })

const LOAD = { timeout: 15_000 }
const status = () => document.querySelector('section[aria-label="Editor"] footer') as HTMLElement

const writing = () => ({
  'writing/paper.tex': paper,
  'writing/sections/method.tex': samples['writing/sections/method.tex'] as string,
  'writing/refs.bib': samples['writing/refs.bib'] as string,
  'writing/notes.md': samples['writing/notes.md'] as string,
  ...proseSampleBinaryFiles(),
})

describe('live preview beside the editor', () => {
  it('typesets a LaTeX file as it is typed, with its included files and pictures', async () => {
    const files = spyFiles(writing())
    mount({ files })
    const user = userEvent.setup()
    await open(user, 'writing', 'paper.tex')

    const page = await screen.findByRole('document', { name: 'paper.tex, typeset' }, LOAD)
    expect(within(page).getByRole('heading', { level: 1 }).textContent).toBe(
      'How Fast Does Gradient Descent Converge on a Quadratic?',
    )
    // The included section, the bibliography and the figure are read from the repository.
    expect(await within(page).findByText('Gradient descent', { selector: 'h2 *, h2' })).toBeTruthy()
    expect(files.read).toHaveBeenCalledWith('/work/gateway', 'writing/sections/method.tex')
    expect(files.read).toHaveBeenCalledWith('/work/gateway', 'writing/refs.bib')
    expect(await within(page).findByText(/Boris T\. Polyak/)).toBeTruthy()
    await waitFor(() =>
      expect(page.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/),
    )
    expect(files.readBytes).toHaveBeenCalledWith('/work/gateway', 'writing/figures/convergence.png')
    expect(page.querySelector('.katex')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Problems' })).toBeNull()
    // No engine on this host: the preview is all there is, and it says nothing about compiling.
    expect(screen.queryByRole('button', { name: 'COMPILE' })).toBeNull()

    const editor = await editorFor('writing/paper.tex')
    const at = paper.indexOf('How Fast')
    await edit(editor, at, at + 'How Fast'.length, 'How Quickly')
    await waitFor(() =>
      expect(within(page).getByRole('heading', { level: 1 }).textContent).toMatch(/^How Quickly Does/),
    )

    // A mistake shows in the problems list; choosing it puts the cursor on its line.
    const end = editor.state.doc.toString().indexOf('\\bibliographystyle')
    await edit(editor, end, end, 'See \\ref{nope}.\n\n')
    const problems = await screen.findByRole('region', { name: 'Problems' })
    const line = editor.state.doc.lineAt(end).number
    await user.click(within(problems).getByRole('button', { name: /nope.*LINE/ }))
    await waitFor(() => expect(within(status()).getByText(`LN ${line}, COL 1`)).toBeTruthy())
  })

  it('shows the source, the page, or both', async () => {
    mount({ files: spyFiles(writing()) })
    const user = userEvent.setup()
    await open(user, 'writing', 'paper.tex')
    await screen.findByRole('document', { name: 'paper.tex, typeset' }, LOAD)
    expect(within(status()).getByRole('button', { name: 'SPLIT' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(status()).getByText('LaTeX')).toBeTruthy()

    await user.click(within(status()).getByRole('button', { name: 'CODE' }))
    expect(screen.queryByRole('document', { name: 'paper.tex, typeset' })).toBeNull()
    expect(screen.getByLabelText('Contents of writing/paper.tex')).toBeTruthy()

    await user.click(within(status()).getByRole('button', { name: 'PREVIEW' }))
    const page = await screen.findByRole('document', { name: 'paper.tex, typeset' })
    expect(screen.queryByLabelText('Contents of writing/paper.tex')).toBeNull()
    expect(localStorage.getItem('astra.editor.prose')).toBe('preview')

    // Double-clicking a paragraph brings the source back, at that paragraph's line.
    await user.dblClick(within(page).getByText('Remarks', { selector: 'h2 *, h2' }))
    const editor = await editorFor('writing/paper.tex')
    const line = paper.split('\n').findIndex((l) => l.startsWith('\\section{Remarks}')) + 1
    await waitFor(() => expect(editor.state.doc.lineAt(editor.state.selection.main.head).number).toBe(line))
  })

  it('renders Markdown with math, tables and repository pictures, and exports it', async () => {
    const files = spyFiles(writing())
    mount({ files })
    const user = userEvent.setup()
    await open(user, 'writing', 'notes.md')

    const page = await screen.findByRole('document', { name: 'notes.md, rendered' }, LOAD)
    expect(within(page).getByRole('heading', { level: 1 }).textContent).toBe('Writing in Astra')
    expect(within(page).getByRole('table')).toBeTruthy()
    expect(within(page).getAllByRole('checkbox')).toHaveLength(3)
    expect(page.querySelector('.katex-display')).toBeTruthy()
    expect(page.querySelector('pre code .hljs-keyword')).toBeTruthy()
    expect(within(page).getByText(/title: Writing notes/)).toBeTruthy()
    await waitFor(() =>
      expect(
        within(page)
          .getByRole('img', { name: /Error bound/ })
          .getAttribute('src'),
      ).toMatch(/^data:image\/png/),
    )

    const editor = await editorFor('writing/notes.md')
    await edit(
      editor,
      editor.state.doc.length,
      editor.state.doc.length,
      '\n## Added just now\n\n![far](https://x.test/p.png)\n',
    )
    expect(await within(page).findByRole('heading', { name: 'Added just now' })).toBeTruthy()
    // A picture from elsewhere is named, never fetched.
    expect(page.querySelector('img[src^="http"]')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'HTML' }))
    await waitFor(() =>
      expect(files.write).toHaveBeenCalledWith('/work/gateway', 'writing/notes.html', expect.any(String)),
    )
    const written = files.write.mock.calls.at(-1)?.[2] as string
    expect(written).toContain('<h2 id="added-just-now">Added just now</h2>')
    expect(written).toContain('src="data:image/png;base64,')
    expect(await screen.findByText('EXPORTED')).toBeTruthy()
    // The explorer shows the new file, and a second export asks before replacing it.
    expect(await screen.findByRole('treeitem', { name: 'notes.html' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'HTML' }))
    expect(await screen.findByText('ALREADY THERE')).toBeTruthy()
    expect(files.write).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'REPLACE' }))
    await waitFor(() => expect(files.write).toHaveBeenCalledTimes(2))
  })
})

describe('compiling LaTeX with an engine', () => {
  const pdf = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
  const built = (over: Partial<LatexBuild> = {}): LatexBuild => ({
    ok: true,
    engine: 'latexmk',
    program: 'pdflatex',
    durationMs: 1234,
    pdf,
    diagnostics: [],
    log: 'This is pdfTeX',
    timedOut: false,
    ...over,
  })
  const engineHost = (compile: LatexHost['compile']) =>
    ({
      engines: vi.fn(async () => [
        { id: 'latexmk', label: 'Latexmk', version: 'Latexmk 4.83' },
        { id: 'lualatex', label: 'LuaLaTeX', version: null },
      ]),
      compile: vi.fn(compile),
    }) satisfies LatexHost

  it('compiles when the file opens and each time it is saved, and exports the PDF', async () => {
    const files = spyFiles(writing())
    const latex = engineHost(async () => built())
    mount({ files, latex })
    const user = userEvent.setup()
    await open(user, 'writing', 'paper.tex')

    await screen.findByRole('document', { name: 'paper.tex, typeset' }, LOAD)
    await waitFor(() =>
      expect(latex.compile).toHaveBeenCalledWith('/work/gateway', 'writing/paper.tex', null),
    )
    expect(await screen.findByText(/COMPILED · 1\.2 S · PDFLATEX/)).toBeTruthy()

    // Unsaved edits are not compiled; saving is what sends them to the engine.
    const editor = await editorFor('writing/paper.tex')
    await edit(editor, editor.state.doc.length, editor.state.doc.length, '% note\n')
    expect(screen.getByRole('button', { name: 'SAVE & COMPILE' })).toBeTruthy()
    expect(latex.compile).toHaveBeenCalledTimes(1)
    await user.keyboard('{Meta>}s{/Meta}')
    await waitFor(() => expect(latex.compile).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('button', { name: 'COMPILE' })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'PDF', pressed: false }))
    expect((await screen.findByRole('document', { name: 'paper.tex, compiled' })).textContent).toBe(
      `PDF of ${pdf.length} bytes`,
    )

    // The export button (not the view toggle) writes the engine's PDF beside the source.
    const exportGroup = screen.getByRole('group', { name: 'Export' })
    await user.click(within(exportGroup).getByRole('button', { name: 'PDF' }))
    await waitFor(() =>
      expect(files.writeBytes).toHaveBeenCalledWith('/work/gateway', 'writing/paper.pdf', pdf),
    )
    expect(await screen.findByText('EXPORTED')).toBeTruthy()
  })

  it('lists the engine’s errors, keeps the last good PDF, and compiles a part through its main file', async () => {
    const files = spyFiles(writing())
    let fail = false
    const latex = engineHost(async () =>
      fail
        ? built({
            ok: false,
            pdf: null,
            diagnostics: [
              {
                severity: 'error',
                message: 'Undefined control sequence \\oops',
                file: 'writing/sections/method.tex',
                line: 4,
              },
              { severity: 'warning', message: 'Overfull \\hbox', file: null, line: 12 },
            ],
            log: '! Undefined control sequence.',
          })
        : built(),
    )
    mount({ files, latex })
    localStorage.setItem('astra.latex.view', 'pdf')
    const user = userEvent.setup()
    await open(user, 'writing', 'sections', 'method.tex')

    // method.tex names ../paper.tex as its root: that is the file the engine gets.
    await screen.findByRole('document', { name: 'paper.tex, compiled' }, LOAD)
    expect(latex.compile).toHaveBeenCalledWith('/work/gateway', 'writing/paper.tex', null)

    fail = true
    await user.click(screen.getByRole('button', { name: 'COMPILE' }))
    expect(await screen.findByText('COMPILE FAILED')).toBeTruthy()
    expect(screen.getByText('SHOWING THE LAST PDF THAT COMPILED')).toBeTruthy()
    expect(screen.getByRole('document', { name: 'paper.tex, compiled' })).toBeTruthy()
    const problems = screen.getByRole('region', { name: 'Problems' })
    expect(within(problems).getByText('1 ERROR')).toBeTruthy()
    expect(within(problems).getByText('1 WARNING')).toBeTruthy()
    await user.click(within(problems).getByRole('button', { name: 'LOG' }))
    expect(within(problems).getByText('! Undefined control sequence.')).toBeTruthy()
    await user.click(within(problems).getByRole('button', { name: 'LOG' }))

    // An error in this file moves the cursor; one in another file opens it there.
    await user.click(within(problems).getByRole('button', { name: /oops/ }))
    await waitFor(() => expect(within(status()).getByText('LN 4, COL 1')).toBeTruthy())
    await user.click(
      within(screen.getByRole('region', { name: 'Problems' })).getByRole('button', { name: /Overfull/ }),
    )
    expect(await screen.findByRole('tab', { name: 'paper.tex', selected: true })).toBeTruthy()
    await waitFor(() => expect(within(status()).getByText('LN 12, COL 1')).toBeTruthy())
  })

  it('runs LuaLaTeX only when it is chosen', async () => {
    const refusal =
      'This document asks for LuaLaTeX, which lets a document write any file on this machine while it compiles. Choose LuaLaTeX as the engine to compile it anyway.'
    const latex = engineHost(async (_root, _path, engine) =>
      engine === 'lualatex'
        ? built({ engine: 'lualatex', program: 'lualatex' })
        : built({
            ok: false,
            pdf: null,
            program: 'lualatex',
            durationMs: 0,
            diagnostics: [{ severity: 'error', message: refusal, file: null, line: null }],
          }),
    )
    mount({ files: spyFiles(writing()), latex })
    localStorage.setItem('astra.latex.view', 'pdf')
    const user = userEvent.setup()
    await open(user, 'writing', 'paper.tex')

    expect(await screen.findByText(refusal, {}, LOAD)).toBeTruthy()
    expect(screen.getByText('The engine made no PDF.')).toBeTruthy()
    await user.selectOptions(screen.getByRole('combobox', { name: 'TeX engine' }), 'lualatex')
    await waitFor(() =>
      expect(latex.compile).toHaveBeenLastCalledWith('/work/gateway', 'writing/paper.tex', 'lualatex'),
    )
    expect(await screen.findByText(/COMPILED · .* · LUALATEX/)).toBeTruthy()
    expect(localStorage.getItem('astra.latex.engine')).toBe('lualatex')
  })

  it('says so when no engine is installed, and leaves the live preview working', async () => {
    const latex: LatexHost = { engines: vi.fn(async () => []), compile: vi.fn() }
    mount({ files: spyFiles(writing()), latex })
    const user = userEvent.setup()
    await open(user, 'writing', 'paper.tex')
    await screen.findByRole('document', { name: 'paper.tex, typeset' }, LOAD)
    expect(await screen.findByText('NO TEX ENGINE')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'COMPILE' })).toHaveProperty('disabled', true)
    await user.click(screen.getByRole('button', { name: 'PDF', pressed: false }))
    expect(screen.getByText('No TeX engine was found on this machine.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'LOOK AGAIN' }))
    expect(latex.engines).toHaveBeenCalledTimes(2)
    expect(latex.compile).not.toHaveBeenCalled()
  })
})
