import {
  demoSeed,
  type FilesHost,
  type FoldersHost,
  MockClient,
  memoryFiles,
  type OpenFolder,
  type RememberedFolder,
  type SeedFile,
} from '@astra/client'
import { EditorView, runScopeHandlers } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import type { HostCapabilities } from '../src/context'
import { demoFiles, editedFolders } from '../src/screens/Editor'

/** The demo workspace, with its first repository (gateway) checked out at `path`. */
const seedWith = (path: string | null): SeedFile => ({
  ...demoSeed,
  entities: demoSeed.entities.map((e) =>
    e.kind === 'repository' && e.id === 'r-gateway' ? { ...e, path } : e,
  ),
})

function mount(host: HostCapabilities, path: string | null = '/work/gateway') {
  const client = new MockClient({ seed: seedWith(path), latency: 0 })
  return render(<AstraApp client={client} platform="mac" history={{ memory: '/code' }} host={host} />)
}

/** The CodeMirror view showing `path`. */
async function editorFor(path: string): Promise<EditorView> {
  const content = await screen.findByLabelText(`Contents of ${path}`)
  const view = EditorView.findFromDOM(content)
  if (!view) throw new Error(`no editor for ${path}`)
  return view
}
const textOf = (v: EditorView) => v.state.doc.toString()
/** Types at the end of the file, as a person would (one transaction, caret after the text). */
const typeAtEnd = (v: EditorView, text: string) =>
  act(() => {
    const end = v.state.doc.length
    v.dispatch({
      changes: { from: end, insert: text },
      selection: { anchor: end + text.length },
      userEvent: 'input',
    })
  })

/** A memory tree whose calls are recorded. */
function spyFiles(initial: Record<string, string>) {
  const inner = memoryFiles(initial)
  const files: FilesHost = {
    list: vi.fn(inner.list),
    read: vi.fn(inner.read),
    write: vi.fn(inner.write),
  }
  return files
}

describe('code editor', () => {
  it('lists the root, opens a file, and saves edits with Cmd+S', async () => {
    const files = spyFiles({ 'README.md': '# Gateway', 'src/main.ts': 'const a = 1', 'src/util.ts': '' })
    mount({ files })
    const user = userEvent.setup()

    const tree = await screen.findByRole('tree', { name: 'Files' })
    expect(
      within(tree)
        .getAllByRole('treeitem')
        .map((i) => i.textContent),
    ).toEqual(['src', 'README.md'])
    expect(files.list).toHaveBeenCalledWith('/work/gateway', '')
    // Folders load when they are opened.
    expect(files.list).toHaveBeenCalledTimes(1)
    const src = within(tree).getByRole('treeitem', { name: 'src' })
    expect(src.getAttribute('aria-expanded')).toBe('false')
    await user.click(src)
    expect(src.getAttribute('aria-expanded')).toBe('true')
    await user.click(await within(tree).findByRole('treeitem', { name: 'main.ts' }))
    expect(files.read).toHaveBeenCalledWith('/work/gateway', 'src/main.ts')

    const editor = await editorFor('src/main.ts')
    expect(textOf(editor)).toBe('const a = 1')
    expect(screen.getByRole('tab', { name: 'main.ts', selected: true })).toBeTruthy()
    const status = document.querySelector('section[aria-label="Editor"] footer') as HTMLElement
    expect(within(status).getByText('src/main.ts')).toBeTruthy()
    expect(within(status).getByText('TypeScript')).toBeTruthy()
    expect(within(status).getByText('SAVED')).toBeTruthy()

    await typeAtEnd(editor, '\n  b')
    expect(textOf(editor)).toBe('const a = 1\n  b')
    expect(screen.getByRole('tab', { name: 'main.ts, unsaved' })).toBeTruthy()
    expect(within(status).getByText('UNSAVED')).toBeTruthy()
    expect(within(status).getByText('LN 2, COL 4')).toBeTruthy()

    await user.keyboard('{Meta>}s{/Meta}')
    expect(files.write).toHaveBeenCalledWith('/work/gateway', 'src/main.ts', 'const a = 1\n  b')
    expect(await within(status).findByText('SAVED')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'main.ts' })).toBeTruthy()
    expect(await files.read('/work/gateway', 'src/main.ts')).toBe('const a = 1\n  b')
  })

  it('shows a failed save and keeps the edits', async () => {
    const files = spyFiles({ 'a.json': '{}' })
    files.write = vi.fn(async () => {
      throw new Error('Permission denied')
    })
    mount({ files })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'a.json' }))
    const editor = await editorFor('a.json')
    await typeAtEnd(editor, ' ')
    await user.keyboard('{Control>}s{/Control}')
    expect(await screen.findByText('SAVE FAILED')).toBeTruthy()
    expect(screen.getByText('Permission denied')).toBeTruthy()
    expect(textOf(editor)).toBe('{} ')
  })

  it('walks the tree with the keyboard', async () => {
    const files = spyFiles({ 'src/lib/deep.rs': 'fn main() {}', 'src/main.ts': '', 'z.md': '' })
    mount({ files })
    const user = userEvent.setup()
    const tree = await screen.findByRole('tree', { name: 'Files' })
    const src = within(tree).getByRole('treeitem', { name: 'src' })
    expect(src.tabIndex).toBe(0)
    src.focus()
    await user.keyboard('{ArrowRight}')
    expect(src.getAttribute('aria-expanded')).toBe('true')
    await within(tree).findByRole('treeitem', { name: 'lib' })
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement?.textContent).toBe('lib')
    await user.keyboard('{Enter}')
    await within(tree).findByRole('treeitem', { name: 'deep.rs' })
    await user.keyboard('{ArrowDown}{Enter}')
    expect(textOf(await editorFor('src/lib/deep.rs'))).toBe('fn main() {}')
    expect(screen.getByText('Rust')).toBeTruthy()
    // Left goes to the parent, then collapses it.
    await user.click(within(tree).getByRole('treeitem', { name: 'deep.rs' }))
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement?.textContent).toBe('lib')
    await user.keyboard('{ArrowLeft}')
    expect(within(tree).queryByRole('treeitem', { name: 'deep.rs' })).toBeNull()
  })

  // The workbench's chat pane has tabs of its own; these are the open-file tabs.
  const fileTabs = () => within(screen.getByRole('tablist', { name: 'Open files' }))

  it('closes tabs, asking before it discards edits', async () => {
    const files = spyFiles({ 'a.ts': 'a', 'b.ts': 'b' })
    mount({ files })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    await user.click(screen.getByRole('treeitem', { name: 'b.ts' }))
    expect(fileTabs().getAllByRole('tab')).toHaveLength(2)
    await typeAtEnd(await editorFor('b.ts'), '!')
    await user.click(screen.getByRole('button', { name: 'Close b.ts' }))
    expect(fileTabs().getAllByRole('tab')).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: 'Discard changes to b.ts' }))
    expect(
      fileTabs()
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['a.ts'])
    expect(textOf(await editorFor('a.ts'))).toBe('a')
    await user.click(screen.getByRole('button', { name: 'Close a.ts' }))
    expect(fileTabs().queryAllByRole('tab')).toHaveLength(0)
    expect(screen.getByText('Open a file from the explorer.')).toBeTruthy()
  })

  it('finds in the open file with the editor search, from inside the editor or anywhere on screen', async () => {
    const files = spyFiles({ 'a.ts': 'let x = 1\nlet y = x' })
    mount({ files })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    const editor = await editorFor('a.ts')
    // ⌘F from the explorer opens the editor's search.
    await user.keyboard('{Meta>}f{/Meta}')
    const input = await screen.findByRole('textbox', { name: 'Find' })
    expect(document.activeElement).toBe(input)
    await user.type(input, 'let')
    // CodeMirror's search box reads the legacy keyCode for Enter, which user-event leaves out in jsdom.
    const enter = () => fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
    enter()
    expect([editor.state.selection.main.from, editor.state.selection.main.to]).toEqual([0, 3])
    enter()
    expect([editor.state.selection.main.from, editor.state.selection.main.to]).toEqual([10, 13])
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'Find' })).toBeNull()
  })

  it('keeps each tab’s undo history when switching tabs', async () => {
    const files = spyFiles({ 'a.ts': 'a', 'b.ts': 'b' })
    mount({ files })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    await typeAtEnd(await editorFor('a.ts'), '1')
    await user.click(screen.getByRole('treeitem', { name: 'b.ts' }))
    await editorFor('b.ts')
    await user.click(screen.getByRole('tab', { name: 'a.ts, unsaved' }))
    const a = await editorFor('a.ts')
    expect(textOf(a)).toBe('a1')
    const { undo } = await import('@codemirror/commands')
    act(() => {
      undo(a)
    })
    expect(textOf(a)).toBe('a')
    expect(screen.getByRole('tab', { name: 'a.ts' })).toBeTruthy()
  })

  it('colours changes since the last commit, and the DIFF button turns it off', async () => {
    const files = memoryFiles({ 'a.ts': 'one\nTWO\nthree\nfour' }, { 'a.ts': 'one\ntwo\nthree\ngone\nfour' })
    mount({ files })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    const editor = await editorFor('a.ts')
    const status = document.querySelector('section[aria-label="Editor"] footer') as HTMLElement
    // "two" became "TWO" (1 changed line), "gone" was removed.
    await within(status).findByText('+1')
    expect(within(status).getByText('−2')).toBeTruthy()
    expect(editor.dom.querySelector('.cm-changedLine')).toBeTruthy()
    const removed = [...editor.dom.querySelectorAll('.cm-deletedChunk')].map((c) => c.textContent)
    expect(removed.some((t) => t?.includes('two'))).toBe(true)
    expect(removed.some((t) => t?.includes('gone'))).toBe(true)

    const toggle = within(status).getByRole('button', { name: 'DIFF' })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    await user.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(within(status).queryByText('+1')).toBeNull()
    expect(editor.dom.querySelector('.cm-changedLine')).toBeNull()
    await user.click(toggle)
    expect(await within(status).findByText('+1')).toBeTruthy()
  })

  it('without version control, colours unsaved edits until they are saved', async () => {
    const files = spyFiles({ 'b.ts': 'x' })
    mount({ files })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'b.ts' }))
    const editor = await editorFor('b.ts')
    const status = document.querySelector('section[aria-label="Editor"] footer') as HTMLElement
    const added = () => within(status).queryByText(/^\+\d+$/)
    expect(added()).toBeNull()
    await typeAtEnd(editor, '\ny')
    await waitFor(() => expect(added()).toBeTruthy())
    expect(editor.dom.querySelector('.cm-changedLine')).toBeTruthy()
    await user.keyboard('{Meta>}s{/Meta}')
    await within(status).findByText('SAVED')
    await waitFor(() => expect(added()).toBeNull())
  })

  it('marks edited files and the folders above them in the explorer', async () => {
    const files = spyFiles({ 'src/lib/a.ts': 'a', 'b.ts': 'b' })
    mount({ files })
    const user = userEvent.setup()
    const tree = await screen.findByRole('tree', { name: 'Files' })
    await user.click(within(tree).getByRole('treeitem', { name: 'src' }))
    await user.click(await within(tree).findByRole('treeitem', { name: 'lib' }))
    await user.click(await within(tree).findByRole('treeitem', { name: 'a.ts' }))
    await typeAtEnd(await editorFor('src/lib/a.ts'), '!')

    expect(within(tree).getByRole('treeitem', { name: 'a.ts, unsaved' })).toBeTruthy()
    expect(within(tree).getByRole('treeitem', { name: 'src, contains edits' })).toBeTruthy()
    expect(within(tree).getByRole('treeitem', { name: 'lib, contains edits' })).toBeTruthy()
    // Untouched files keep their plain names.
    expect(within(tree).getByRole('treeitem', { name: 'b.ts' })).toBeTruthy()

    await user.keyboard('{Meta>}s{/Meta}')
    expect(await within(tree).findByRole('treeitem', { name: 'a.ts' })).toBeTruthy()
    expect(within(tree).queryByRole('treeitem', { name: /contains edits/ })).toBeNull()
  })

  it('shows where in the file the changes are and steps through them', async () => {
    const files = memoryFiles(
      { 'a.ts': 'one\nTWO\nthree\nfour\nfive\nSIX' },
      { 'a.ts': 'one\ntwo\nthree\nfour\nfive\nsix' },
    )
    mount({ files })
    const user = userEvent.setup()
    const tree = await screen.findByRole('tree', { name: 'Files' })
    await user.click(within(tree).getByRole('treeitem', { name: 'a.ts' }))
    const editor = await editorFor('a.ts')
    const status = document.querySelector('section[aria-label="Editor"] footer') as HTMLElement

    // Which file: saved, but changed since the last commit.
    expect(await within(tree).findByRole('treeitem', { name: 'a.ts, changed' })).toBeTruthy()
    expect(fileTabs().getByRole('tab', { name: 'a.ts' }).title).toMatch(/^a\.ts · \+\d+ −\d+$/)

    // Where: a marker per change in the strip beside the editor, and a count in the status bar.
    expect(await within(status).findByText('2 CHANGES')).toBeTruthy()
    const markers = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[data-change-overview] button')].map((b) => b.title)
    expect(markers()).toEqual(['Go to the change on line 2', 'Go to the change on line 6'])

    await user.click(within(status).getByRole('button', { name: 'Next change' }))
    expect(within(status).getByText('LN 2, COL 1')).toBeTruthy()
    expect(within(status).getByText('CHANGE 1/2')).toBeTruthy()
    await user.click(within(status).getByRole('button', { name: 'Next change' }))
    expect(within(status).getByText('LN 6, COL 1')).toBeTruthy()
    expect(within(status).getByText('CHANGE 2/2')).toBeTruthy()
    await user.click(within(status).getByRole('button', { name: 'Previous change' }))
    expect(within(status).getByText('LN 2, COL 1')).toBeTruthy()

    // Alt+F5 in the editor goes to the next change too.
    act(() => {
      runScopeHandlers(editor, new KeyboardEvent('keydown', { key: 'F5', altKey: true }), 'editor')
    })
    expect(within(status).getByText('LN 6, COL 1')).toBeTruthy()

    // Clicking a marker jumps to its change.
    const first = document.querySelector<HTMLButtonElement>('[data-change-overview] button')
    await user.click(first as HTMLButtonElement)
    expect(within(status).getByText('LN 2, COL 1')).toBeTruthy()

    // With the diff off there is nothing to show.
    await user.click(within(status).getByRole('button', { name: 'DIFF' }))
    expect(markers()).toEqual([])
    expect(within(status).queryByRole('button', { name: 'Next change' })).toBeNull()
    expect(within(tree).getByRole('treeitem', { name: 'a.ts' })).toBeTruthy()
  })

  it('lists the folders above edited files', () => {
    expect([...editedFolders(['src/lib/a.ts', 'src/b.ts', 'c.ts'])].sort()).toEqual(['src', 'src/lib'])
  })

  it('says so when the repository has no local folder', async () => {
    mount({ files: memoryFiles({}) }, null)
    expect(await screen.findByRole('heading', { name: 'This repository has no local folder.' })).toBeTruthy()
    expect(screen.queryByRole('tree')).toBeNull()
  })

  it('on the web, shows the mission results as demo files', async () => {
    mount({}, null)
    expect(await screen.findByText('DEMO FILES · CHANGES STAY IN THIS TAB')).toBeTruthy()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'src' }))
    await user.click(await screen.findByRole('treeitem', { name: 'pricing' }))
    await user.click(await screen.findByRole('treeitem', { name: 'handler.ts' }))
    const editor = textOf(await editorFor('src/pricing/handler.ts'))
    const result = demoSeed.entities.find((e) => e.kind === 'result' && e.id === 'res-015-a')
    const diff = result?.kind === 'result' ? result.diff[0] : undefined
    const expected = diff?.lines
      .filter((l) => l.kind !== 'del')
      .map((l) => l.text)
      .join('\n')
    expect(editor).toBe(expected)
    expect(diff?.lines.some((l) => l.kind === 'del' && editor.includes(l.text))).toBe(false)
  })

  describe('in a browser', () => {
    const opened = (name: string, saves: OpenFolder['saves'] = 'disk') => ({
      name,
      saves,
      files: spyFiles({ 'main.ts': `// ${name}` }),
    })
    const foldersHost = (over: Partial<FoldersHost>): FoldersHost => ({
      inPlace: true,
      pick: async () => null,
      remembered: async () => null,
      unlock: async () => opened('unused'),
      close: vi.fn(async () => {}),
      reset: async () => {},
      ...over,
    })
    const mountWeb = (folders: FoldersHost, seed: SeedFile = seedWith(null)) =>
      render(
        <AstraApp
          client={new MockClient({ seed, latency: 0 })}
          platform="web"
          history={{ memory: '/code' }}
          host={{ folders }}
        />,
      )
    const leaving = () => {
      const e = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(e)
      return e.defaultPrevented
    }

    it('opens a folder on this computer from the demo files, and edits and saves it', async () => {
      const folder = opened('gateway-local')
      const pick = vi.fn(async () => folder)
      mountWeb(foldersHost({ pick }))
      const user = userEvent.setup()
      await user.click(await screen.findByRole('button', { name: 'OPEN FOLDER' }))
      expect(pick).toHaveBeenCalledWith('r-gateway')
      expect(await screen.findByText('FOLDER ON THIS COMPUTER')).toBeTruthy()
      expect(screen.queryByText('DEMO FILES · CHANGES STAY IN THIS TAB')).toBeNull()
      await user.click(await screen.findByRole('treeitem', { name: 'main.ts' }))
      const editor = await editorFor('main.ts')
      expect(leaving()).toBe(false)
      await typeAtEnd(editor, '!')
      expect(leaving()).toBe(true)
      await user.keyboard('{Control>}s{/Control}')
      expect(folder.files.write).toHaveBeenCalledWith('gateway-local', 'main.ts', '// gateway-local!')
      await waitFor(() => expect(leaving()).toBe(false))
    })

    it('asks before closing a folder with unsaved edits', async () => {
      const host = foldersHost({
        remembered: async (): Promise<RememberedFolder> => ({ status: 'open', folder: opened('a') }),
      })
      mountWeb(host)
      const user = userEvent.setup()
      await user.click(await screen.findByRole('treeitem', { name: 'main.ts' }))
      await typeAtEnd(await editorFor('main.ts'), '!')
      await user.click(screen.getByRole('button', { name: 'CLOSE FOLDER' }))
      expect(host.close).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'DISCARD UNSAVED EDITS' }))
      expect(host.close).toHaveBeenCalledWith('r-gateway')
      expect(await screen.findByText('DEMO FILES · CHANGES STAY IN THIS TAB')).toBeTruthy()
    })

    it('opens last time’s folder again with a click, and says when the browser refuses', async () => {
      const unlock = vi
        .fn<FoldersHost['unlock']>()
        .mockRejectedValueOnce(new Error('The browser didn’t let Astra use it.'))
        .mockResolvedValueOnce(opened('gateway-local'))
      mountWeb(foldersHost({ remembered: async () => ({ status: 'locked', name: 'gateway-local' }), unlock }))
      const user = userEvent.setup()
      const again = await screen.findByRole('button', { name: 'OPEN FOLDER AGAIN' })
      await user.click(again)
      expect((await screen.findByRole('alert')).textContent).toContain('didn’t let Astra')
      await user.click(again)
      expect(await screen.findByRole('treeitem', { name: 'main.ts' })).toBeTruthy()
    })

    it('needs no repository, and says when saving downloads', async () => {
      const seed = { ...demoSeed, entities: demoSeed.entities.filter((e) => e.kind !== 'repository') }
      const pick = vi.fn(async () => opened('notes', 'download'))
      mountWeb(foldersHost({ inPlace: false, pick }), seed)
      const user = userEvent.setup()
      expect(await screen.findByText(/This browser can only open a copy/)).toBeTruthy()
      await user.click(screen.getByRole('button', { name: 'OPEN FOLDER' }))
      // Folders are kept by repository; with none there is still one to open.
      expect(pick).toHaveBeenCalledWith('')
      expect(await screen.findByText('COPY · SAVING DOWNLOADS THE FILE')).toBeTruthy()
    })
  })

  it('builds demo files only from the repository’s own missions', () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    const s = client.getState()
    expect(Object.keys(demoFiles(s, 'r-gateway') ?? {}).sort()).toEqual([
      'src/cache/cached.ts',
      'src/pricing/handler.ts',
    ])
    expect(demoFiles(s, 'r-atlas')).toBeNull()
  })

  it('opens from the command palette and the header', async () => {
    const client = new MockClient({ seed: demoSeed, latency: 0 })
    render(<AstraApp client={client} platform="mac" history={{ memory: '/' }} />)
    const user = userEvent.setup()
    await screen.findByRole('heading', { name: 'Start a mission.' })
    expect(screen.getByRole('link', { name: 'Code' }).getAttribute('href')).toBe('/code')
    await user.keyboard('{Meta>}k{/Meta}')
    await user.type(
      screen.getByRole('combobox', { name: 'Search missions, screens and actions' }),
      'code editor',
    )
    await user.click(screen.getByRole('option', { name: /Open code editor/ }))
    expect(await screen.findByRole('heading', { name: 'Code editor' })).toBeTruthy()
  })
})
