import { demoSeed, MockClient, memoryFiles } from '@astra/client'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeAll, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'
import { opensAsPreview, previewKind, previewLabel } from '../src/preview/formats'
import { parseAnsi, stripAnsi } from '../src/preview/notebook/ansi'
import { highlightLines } from '../src/preview/notebook/highlight'
import { terminalText } from '../src/preview/notebook/NotebookView'
import {
  type Cell,
  chooseMime,
  clearOutputs,
  deleteCells,
  headings,
  insertCell,
  isEdited,
  moveCell,
  NotebookError,
  notebookStats,
  openNotebook,
  pasteCells,
  setSource,
  setType,
  splitLines,
  viewOf,
  writeNotebook,
} from '../src/preview/notebook/notebook'
import { convergenceNotebook } from '../src/preview/notebook/samples'
import { Preview } from '../src/preview/Preview'

/** A small notebook as Jupyter writes it: sorted keys, one-space indent, a trailing newline. */
const jupyter = (cells: unknown[], minor = 5) =>
  `${JSON.stringify(
    {
      cells,
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python', version: '3.11.2' },
      },
      nbformat: 4,
      nbformat_minor: minor,
    },
    null,
    1,
  )}\n`

const md = (source: string[], id = 'm1') => ({ cell_type: 'markdown', id, metadata: {}, source })
const code = (source: string[], outputs: unknown[] = [], count: number | null = null, id = 'c1') => ({
  cell_type: 'code',
  execution_count: count,
  id,
  metadata: {},
  outputs,
  source,
})

const small = () =>
  jupyter([
    md(['# Title\n', '\n', 'Some *text*.']),
    code(['x = 1.0\n', 'print(x)'], [{ name: 'stdout', output_type: 'stream', text: ['1.0\n'] }], 1),
    code(
      ['x * 2'],
      [{ data: { 'text/plain': ['2.0'] }, execution_count: 2, metadata: {}, output_type: 'execute_result' }],
      2,
      'c2',
    ),
  ])

const keyOf = (nb: ReturnType<typeof openNotebook>, i: number) => (nb.cells[i] as { key: string }).key

describe('notebook files', () => {
  it('are recognised by extension and open drawn', () => {
    expect(previewKind('analysis/Report.ipynb')).toBe('notebook')
    expect(previewLabel('a.ipynb')).toBe('JUPYTER NOTEBOOK')
    expect(opensAsPreview('a.ipynb', '{}')).toBe(true)
  })

  it('reads cells, outputs, the kernel and the language', () => {
    const nb = openNotebook(small())
    expect(nb.nbformat).toBe(4)
    expect(nb.minor).toBe(5)
    expect(nb.ids).toBe(true)
    expect(nb.kernel).toEqual({ name: 'python3', displayName: 'Python 3' })
    expect(nb.language).toEqual({ name: 'python', version: '3.11.2' })
    expect(nb.cells.map((c) => viewOf(c).type)).toEqual(['markdown', 'code', 'code'])
    const second = viewOf(nb.cells[1] as never)
    expect(second.source).toBe('x = 1.0\nprint(x)')
    expect(second.executionCount).toBe(1)
    expect(second.outputs).toEqual([{ type: 'stream', name: 'stdout', text: '1.0\n' }])
  })

  it('says what is wrong with a file it cannot read', () => {
    expect(() => openNotebook('{"cells": [')).toThrow(NotebookError)
    expect(() => openNotebook('[]')).toThrow(/JSON object/)
    expect(() => openNotebook('{"cells": []}')).toThrow(/no nbformat/)
    expect(() => openNotebook('{"nbformat": 3, "worksheets": []}')).toThrow(/version 3 notebook/)
    expect(() => openNotebook('{"nbformat": 4, "metadata": {}}')).toThrow(/no list of cells/)
  })

  it('writes an unchanged notebook back byte for byte, in any layout', () => {
    const cells = JSON.parse(small()).cells
    const layouts = [
      small(),
      `${JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 4 }, null, 2)}`,
      JSON.stringify({ nbformat: 4, nbformat_minor: 2, metadata: { x: 1.5 }, cells }),
      // Python's float formatting and escapes that JSON.stringify would write differently.
      '{\n "cells": [\n  {\n   "cell_type": "code",\n   "execution_count": 1.0,\n   "metadata": {"scrolled": 1e-05},\n   "outputs": [],\n   "source": "caf\\u00e9"\n  }\n ],\n "metadata": {},\n "nbformat": 4,\n "nbformat_minor": 2\n}\n',
      jupyter([]),
      convergenceNotebook(),
    ]
    for (const text of layouts) {
      const nb = openNotebook(text)
      expect(writeNotebook(nb).text).toBe(text)
    }
  })

  it('rewrites only the source of an edited cell, keeping every other byte', () => {
    const text =
      '{\n "cells": [\n  {\n   "cell_type": "code",\n   "execution_count": 3,\n   "id": "c1",\n   "metadata": {"scrolled": 1e-05},\n   "outputs": [{"output_type": "stream", "name": "stdout", "text": "1.0\\n"}],\n   "source": [\n    "x = 1"\n   ]\n  },\n  {\n   "cell_type": "markdown",\n   "id": "m1",\n   "metadata": {},\n   "source": "caf\\u00e9"\n  }\n ],\n "metadata": {},\n "nbformat": 4,\n "nbformat_minor": 5\n}\n'
    const nb = openNotebook(text)
    const edited = setSource(nb, keyOf(nb, 0), 'x = 2\ny = 3\n')
    expect(isEdited(edited.cells[0] as never)).toBe(true)
    expect(isEdited(edited.cells[1] as never)).toBe(false)
    const { text: out, notebook } = writeNotebook(edited)
    expect(out).toBe(
      text.replace('"source": [\n    "x = 1"\n   ]', '"source": [\n    "x = 2\\n",\n    "y = 3\\n"\n   ]'),
    )
    // The cell is clean again, and writing again changes nothing.
    expect(isEdited(notebook.cells[0] as never)).toBe(false)
    expect(writeNotebook(notebook).text).toBe(out)
    // A source written as one string stays one string.
    const md2 = writeNotebook(setSource(notebook, keyOf(notebook, 1), 'thé')).text
    expect(md2).toContain('"source": "thé"')
    expect(JSON.parse(md2).cells[1].source).toBe('thé')
  })

  it('stores source as lines, as nbformat does', () => {
    expect(splitLines('')).toEqual([])
    expect(splitLines('a')).toEqual(['a'])
    expect(splitLines('a\nb\n')).toEqual(['a\n', 'b\n'])
    expect(splitLines('a\n\nb')).toEqual(['a\n', '\n', 'b'])
  })

  it('inserts, moves, retypes, pastes and deletes cells, giving new cells ids', () => {
    let nb = openNotebook(small())
    const inserted = insertCell(nb, 1, 'code', 'y = 2\n')
    nb = inserted.notebook
    expect(nb.cells.map((c) => viewOf(c).type)).toEqual(['markdown', 'code', 'code', 'code'])
    const fresh = viewOf(nb.cells[1] as never)
    expect(fresh.id).toMatch(/^[0-9a-f]{8}$/)
    expect(fresh.executionCount).toBeNull()

    nb = moveCell(nb, inserted.key, -1)
    expect(keyOf(nb, 0)).toBe(inserted.key)
    expect(moveCell(nb, inserted.key, -1)).toBe(nb)

    nb = setType(nb, inserted.key, 'markdown')
    expect((nb.cells[0] as { json: Record<string, unknown> }).json).toEqual({
      cell_type: 'markdown',
      id: fresh.id,
      metadata: {},
      source: ['y = 2\n'],
    })

    const copied = pasteCells(nb, nb.cells.length, [(nb.cells[2] as Cell).json])
    nb = copied.notebook
    const ids = nb.cells.map((c) => viewOf(c).id)
    expect(new Set(ids).size).toBe(ids.length)

    nb = deleteCells(nb, new Set([inserted.key]))
    const written = writeNotebook(nb).text
    const parsed = JSON.parse(written)
    expect(parsed.cells.map((c: { cell_type: string }) => c.cell_type)).toEqual([
      'markdown',
      'code',
      'code',
      'code',
    ])
    // New cells are written with sorted keys, in the file's indentation.
    expect(written).toContain(
      `  {\n   "cell_type": "code",\n   "execution_count": 1,\n   "id": "${ids[4]}",\n   "metadata": {},`,
    )
  })

  it('leaves ids out of notebooks older than nbformat 4.5', () => {
    const nb = openNotebook(jupyter([{ cell_type: 'markdown', metadata: {}, source: [] }], 4))
    expect(nb.ids).toBe(false)
    const { notebook } = insertCell(nb, 0, 'code')
    expect('id' in (notebook.cells[0] as { json: object }).json).toBe(false)
  })

  it('adds the first cell to an empty notebook in its layout', () => {
    for (const text of [jupyter([]), '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}']) {
      const { notebook } = insertCell(openNotebook(text), 0, 'markdown', '# Hi')
      const out = writeNotebook(notebook).text
      expect(JSON.parse(out).cells[0].source).toEqual(['# Hi'])
      if (text.includes('\n')) expect(out).toMatch(/"cells": \[\n {2}\{\n {3}"cell_type": "markdown",/)
      else expect(out).not.toContain('\n')
    }
  })

  it('clears outputs and execution counts', () => {
    const nb = openNotebook(small())
    const cleared = clearOutputs(nb, null)
    expect(cleared.cells.map((c) => viewOf(c).outputs.length)).toEqual([0, 0, 0])
    expect(cleared.cells.map((c) => viewOf(c).executionCount)).toEqual([null, null, null])
    expect(clearOutputs(cleared, null)).toBe(cleared)
    const one = clearOutputs(nb, new Set([keyOf(nb, 2)]))
    expect(viewOf(one.cells[1] as never).outputs).toHaveLength(1)
    const out = writeNotebook(one).text
    expect(out).toContain('"execution_count": null,\n   "id": "c2",\n   "metadata": {},\n   "outputs": [],')
  })

  it('outlines the Markdown headings and counts the cells', () => {
    const nb = openNotebook(convergenceNotebook())
    expect(headings(nb).map((h) => [h.level, h.text])).toEqual([
      [1, 'Gradient descent on a quadratic'],
      [2, 'Setup'],
      [2, 'Results'],
      [2, 'Next'],
    ])
    const fenced = openNotebook(jupyter([md(['```python\n', '# not a heading\n', '```\n', '### Real'])]))
    expect(headings(fenced).map((h) => h.text)).toEqual(['Real'])
    const stats = notebookStats(nb)
    expect(stats).toMatchObject({ code: 7, markdown: 5, raw: 0, run: 6, outOfOrder: false })
    expect(stats.errors).toHaveLength(1)
    const shuffled = openNotebook(jupyter([code([], [], 4), code([], [], 2, 'c2')]))
    expect(notebookStats(shuffled).outOfOrder).toBe(true)
  })

  it('chooses the richest output it can show, and never one that needs a script', () => {
    expect(chooseMime({ 'text/plain': 'x', 'text/html': '<b>x</b>' })?.mime).toBe('text/html')
    expect(chooseMime({ 'text/plain': 'x', 'image/png': 'AAAA' })?.mime).toBe('image/png')
    const plotly = chooseMime({
      'text/html': '<div id="p"></div><script>Plotly.newPlot("p")</script>',
      'image/png': 'AAAA',
    })
    expect(plotly).toMatchObject({ mime: 'image/png', interactive: true })
    expect(
      chooseMime({ 'application/vnd.jupyter.widget-view+json': {}, 'text/plain': 'IntSlider(value=3)' }),
    ).toMatchObject({ mime: 'text/plain', interactive: true })
    expect(chooseMime({})).toBeNull()
  })

  it('colours terminal output and applies carriage returns', () => {
    const runs = parseAnsi(
      '\u001b[0;31mValueError\u001b[0m: bad \u001b[1;32mok\u001b[0m\u001b[38;5;241m=\u001b[39m',
    )
    expect(runs).toEqual([
      { text: 'ValueError', className: 'text-danger' },
      { text: ': bad ', className: '' },
      { text: 'ok', className: 'text-success font-semibold' },
      { text: '=', className: '' },
    ])
    expect(stripAnsi('\u001b[0;31mx\u001b[0m\u001b[2K')).toBe('x')
    expect(terminalText('10%\r50%\r100%\ndone')).toBe('100%\ndone')
    expect(terminalText('abcdef\rXY')).toBe('XYcdef')
  })

  it('highlights code in the kernel language', () => {
    const lines = highlightLines('def f(x):\n    return "a"  # note', 'py')
    expect(lines).toHaveLength(2)
    expect(lines[0]?.find((t) => t.text === 'def')?.className).toBe('text-chart-3')
    expect(lines[1]?.find((t) => t.text === '"a"')?.className).toBe('text-signal')
    expect(lines[1]?.find((t) => t.text.includes('note'))?.className).toContain('italic')
    expect(highlightLines('x <- 1\ny', 'txt')).toEqual([
      [{ text: 'x <- 1', className: '' }],
      [{ text: 'y', className: '' }],
    ])
  })
})

/** The notebook view with its text held like the editor holds it. */
function Harness({ initial, onText }: { initial: string; onText?: (text: string) => void }) {
  const [text, setText] = useState(initial)
  return (
    <div className="flex h-[800px]">
      <Preview
        path="nb/demo.ipynb"
        text={text}
        onChange={(next) => {
          setText(next)
          onText?.(next)
        }}
      />
    </div>
  )
}

// The notebook view is loaded on first use. Load it before the tests, so that no test's wait includes the import.
beforeAll(async () => {
  await import('../src/preview/notebook/NotebookView')
}, 60_000)

const cellsList = () => screen.findByRole('list', { name: 'Cells' })
const scroller = async () => (await cellsList()).parentElement?.parentElement as HTMLElement

describe('notebook view', () => {
  it('draws Markdown, code with its counts, and each kind of output', async () => {
    render(<Preview path="notebooks/convergence.ipynb" text={convergenceNotebook()} />)
    const list = await cellsList()
    // The cells (a Markdown cell's own lists hold list items too).
    expect(list.children).toHaveLength(12)
    expect(screen.getByRole('heading', { name: 'Gradient descent on a quadratic' })).toBeTruthy()
    // Math is typeset by KaTeX.
    expect(list.querySelector('.katex')).not.toBeNull()
    expect(screen.getByText('kappa = 19, rate = 0.900')).toBeTruthy()
    // The DataFrame's HTML, rebuilt as a table, with its style dropped.
    const table = screen.getAllByRole('table').find((t) => t.textContent?.includes('momentum')) as HTMLElement
    expect(table.closest('pre')).toBeNull()
    expect(within(table).getByText('momentum')).toBeTruthy()
    expect(list.querySelector('style')).toBeNull()
    expect(screen.getByAltText('<Figure size 720x420 with 1 Axes>').getAttribute('src')).toMatch(
      /^data:image\/png;base64,iVBOR/,
    )
    expect(screen.getByText(/RuntimeWarning/)).toBeTruthy()
    const error = screen.getByRole('note', { name: 'Error: ValueError' })
    expect(within(error).getAllByText('ValueError')[0]?.className).toContain('text-danger')
    // The side panel: the kernel, the counts and the outline.
    expect(screen.getByText('Python 3 (ipykernel)')).toBeTruthy()
    expect(screen.getByText('1 ERROR')).toBeTruthy()
    expect(
      within(screen.getByRole('navigation', { name: 'Notebook outline' })).getAllByRole('button'),
    ).toHaveLength(4)
    // Read only without onChange.
    expect(screen.getByText('READ ONLY')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add a code cell below' })).toBeNull()
  })

  it('says what is wrong with a notebook it cannot read', async () => {
    render(<Preview path="bad.ipynb" text='{"nbformat": 3}' />)
    expect(await screen.findByText("This notebook couldn't be read.")).toBeTruthy()
    expect(screen.getByText(/version 3 notebook/)).toBeTruthy()
  })

  it('edits with Jupyter’s command keys, writing the file back, and undoes', async () => {
    const texts: string[] = []
    render(<Harness initial={small()} onText={(t) => texts.push(t)} />)
    const pane = await scroller()
    act(() => pane.focus())
    const items = () => [...screen.getByRole('list', { name: 'Cells' }).children]
    expect(items()[0]?.getAttribute('aria-current')).toBe('true')

    // Down to the first code cell, then B adds a code cell below it and starts editing it.
    fireEvent.keyDown(pane, { key: 'ArrowDown' })
    expect(items()[1]?.getAttribute('aria-current')).toBe('true')
    fireEvent.keyDown(pane, { key: 'b' })
    expect(items()).toHaveLength(4)
    expect(await screen.findByLabelText('Cell 3 (Code)')).toBeTruthy()
    expect(JSON.parse(texts.at(-1) as string).cells).toHaveLength(4)

    // ESC leaves the editor; M makes the cell Markdown; D D deletes it.
    const editor = screen.getByLabelText('Cell 3 (Code)')
    fireEvent.keyDown(editor, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByLabelText('Cell 3 (Code)')).toBeNull())
    fireEvent.keyDown(pane, { key: 'm' })
    expect(JSON.parse(texts.at(-1) as string).cells[2].cell_type).toBe('markdown')
    fireEvent.keyDown(pane, { key: 'd' })
    fireEvent.keyDown(pane, { key: 'd' })
    expect(items()).toHaveLength(3)
    // Back where it started, byte for byte.
    expect(texts.at(-1)).toBe(small())

    // Z undoes the delete; ⌘⇧Z redoes it.
    fireEvent.keyDown(pane, { key: 'z' })
    expect(items()).toHaveLength(4)
    fireEvent.keyDown(pane, { key: 'z', metaKey: true, shiftKey: true })
    expect(items()).toHaveLength(3)

    // ⌥↓ moves the selected cell down.
    fireEvent.keyDown(pane, { key: 'ArrowUp' })
    fireEvent.keyDown(pane, { key: 'ArrowDown', altKey: true })
    expect(JSON.parse(texts.at(-1) as string).cells.map((c: { id: string }) => c.id)).toEqual([
      'm1',
      'c2',
      'c1',
    ])
  })

  it('clears outputs from the toolbar and changes a cell’s type from its own toolbar', async () => {
    const user = userEvent.setup()
    const texts: string[] = []
    render(<Harness initial={small()} onText={(t) => texts.push(t)} />)
    await cellsList()
    expect(screen.getByText('1.0', { selector: 'pre' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Clear every output' }))
    expect(screen.queryByText('1.0', { selector: 'pre' })).toBeNull()
    const cleared = JSON.parse(texts.at(-1) as string)
    expect(cleared.cells[1]).toMatchObject({ execution_count: null, outputs: [] })

    await user.selectOptions(screen.getByRole('combobox', { name: 'Cell type' }), 'raw')
    expect(JSON.parse(texts.at(-1) as string).cells[0].cell_type).toBe('raw')
    await user.click(screen.getByRole('button', { name: 'Undo (Z)' }))
    expect(JSON.parse(texts.at(-1) as string).cells[0].cell_type).toBe('markdown')
  })

  it('edits a code cell in place: a click opens the editor, typing writes the source', async () => {
    const user = userEvent.setup()
    const texts: string[] = []
    render(<Harness initial={small()} onText={(t) => texts.push(t)} />)
    const list = await cellsList()
    await user.click(within(list).getByText('print'))
    const content = await screen.findByLabelText('Cell 2 (Code)')
    const { EditorView } = await import('@codemirror/view')
    const view = EditorView.findFromDOM(content)
    if (!view) throw new Error('no cell editor')
    act(() => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: '\nprint(x + 1)' } })
    })
    expect(JSON.parse(texts.at(-1) as string).cells[1].source).toEqual([
      'x = 1.0\n',
      'print(x)\n',
      'print(x + 1)',
    ])
    // Only that cell's source changed in the file.
    expect(texts.at(-1)).toBe(small().replace('"print(x)"\n', '"print(x)\\n",\n    "print(x + 1)"\n'))
  })

  it('shows pictures a Markdown cell embeds and ones from the repository', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const text = jupyter([
      {
        attachments: { 'dot.png': { 'image/png': png } },
        cell_type: 'markdown',
        id: 'm1',
        metadata: {},
        source: ['![embedded](attachment:dot.png) ![local](figures/dot.png)'],
      },
    ])
    const files = memoryFiles({ 'nb/figures/dot.png': Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) })
    render(<Preview path="nb/demo.ipynb" text={text} repository={{ files, root: '/r', epoch: 0 }} />)
    expect((await screen.findByAltText('embedded')).getAttribute('src')).toBe(`data:image/png;base64,${png}`)
    expect((await screen.findByAltText('local')).getAttribute('src')).toMatch(/^data:image\/png/)
  })
})

describe('notebooks in the editor', () => {
  it('open drawn, switch to their JSON and back, and save', async () => {
    const user = userEvent.setup()
    const files = memoryFiles({ 'analysis.ipynb': small() })
    const client = new MockClient({
      seed: {
        ...demoSeed,
        entities: demoSeed.entities.map((e) =>
          e.kind === 'repository' && e.id === 'r-gateway' ? { ...e, path: '/work/gateway' } : e,
        ),
      },
      latency: 0,
    })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/code' }} host={{ files }} />)
    await user.click(await screen.findByRole('treeitem', { name: /analysis\.ipynb/ }))
    const pane = await scroller()
    expect(screen.getByText('NOTEBOOK · PYTHON')).toBeTruthy()

    act(() => pane.focus())
    fireEvent.keyDown(pane, { key: 'End' })
    fireEvent.keyDown(pane, { key: 'x' })
    expect(await screen.findByText('UNSAVED')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'CODE' }))
    expect(await screen.findByLabelText('Contents of analysis.ipynb')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'PREVIEW' }))
    await cellsList()

    await user.keyboard('{Meta>}s{/Meta}')
    await waitFor(async () =>
      expect(JSON.parse(await files.read('/work/gateway', 'analysis.ipynb')).cells).toHaveLength(2),
    )
  })
})
