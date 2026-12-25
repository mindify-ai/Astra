import { demoSeed, type FilesHost, MockClient, memoryFiles, type SeedFile } from '@astra/client'
import { EditorView } from '@codemirror/view'
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import type { HostCapabilities } from '../src/context'
import { freeName, nameProblem, rebase } from '../src/screens/explorerOps'

const ROOT = '/work/gateway'
const seed: SeedFile = {
  ...demoSeed,
  entities: demoSeed.entities.map((e) =>
    e.kind === 'repository' && e.id === 'r-gateway' ? { ...e, path: ROOT } : e,
  ),
}

function mount(host: HostCapabilities) {
  const client = new MockClient({ seed, latency: 0 })
  return render(<AstraApp client={client} platform="mac" history={{ memory: '/code' }} host={host} />)
}

const project = () =>
  memoryFiles({
    'README.md': '# Gateway',
    'src/main.ts': 'const a = 1',
    'src/lib/util.ts': 'export {}',
    'docs/guide.md': '# Guide',
  }) as Required<Omit<FilesHost, 'base'>> & FilesHost

const tree = () => screen.findByRole('tree', { name: 'Files' })
const item = (name: string) => screen.findByRole('treeitem', { name })
const rows = async () =>
  within(await tree())
    .getAllByRole('treeitem')
    .map((i) => i.textContent)
const names = async (files: FilesHost, dir: string) => (await files.list(ROOT, dir)).map((e) => e.name)
const file = (name: string, text: string) => new File([text], name)
/** What a drag or a paste carries when it holds files from this computer. */
const carrying = (...files: File[]) => ({
  types: ['Files'],
  files,
  items: files.map((f) => ({ kind: 'file', getAsFile: () => f })),
})

/** A drag event with Alt held (jsdom's drag events carry no modifier keys of their own). */
function withAlt(kind: 'dragOver' | 'drop', el: HTMLElement) {
  const event = createEvent[kind](el)
  Object.defineProperty(event, 'altKey', { value: true })
  return fireEvent(el, event)
}

async function editorFor(path: string): Promise<EditorView> {
  const view = EditorView.findFromDOM(await screen.findByLabelText(`Contents of ${path}`))
  if (!view) throw new Error(`no editor for ${path}`)
  return view
}

describe('explorer', () => {
  it('makes a file beside the selection and opens it', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await user.click(await item('src'))
    await user.click(await item('main.ts'))
    await user.click(screen.getByRole('button', { name: 'New file' }))
    await user.type(screen.getByRole('textbox', { name: 'Name of the new file' }), 'server.ts{Enter}')
    expect(await item('server.ts')).toBeTruthy()
    expect(await files.read(ROOT, 'src/server.ts')).toBe('')
    expect(await screen.findByRole('tab', { name: 'server.ts', selected: true })).toBeTruthy()
    await waitFor(() => expect(document.activeElement?.textContent).toBe('server.ts'))
  })

  it('makes a folder, and says why a name can’t be used', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await tree()
    await user.click(screen.getByRole('button', { name: 'New folder' }))
    const field = screen.getByRole('textbox', { name: 'Name of the new folder' })
    await user.type(field, 'src{Enter}')
    expect(screen.getByRole('alert').textContent).toBe('src is already in this folder.')
    await user.clear(field)
    await user.type(field, 'a/b{Enter}')
    expect(screen.getByRole('alert').textContent).toBe('A name can’t contain a slash.')
    await user.clear(field)
    await user.type(field, 'assets{Enter}')
    await waitFor(async () => expect(await rows()).toEqual(['assets', 'docs', 'src', 'README.md']))
    // Escape drops a name being typed, and nothing is made.
    await user.click(screen.getByRole('button', { name: 'New file' }))
    await user.type(screen.getByRole('textbox', { name: 'Name of the new file' }), 'x.ts{Escape}')
    expect(screen.queryByRole('textbox', { name: 'Name of the new file' })).toBeNull()
    expect(await names(files, '')).toEqual(['assets', 'docs', 'src', 'README.md'])
  })

  it('renames with F2, and the open tab keeps its unsaved edits', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await user.click(await item('src'))
    await user.click(await item('main.ts'))
    const before = await editorFor('src/main.ts')
    act(() => before.dispatch({ changes: { from: before.state.doc.length, insert: '\n// more' } }))
    ;(await item('main.ts, unsaved')).focus()
    await user.keyboard('{F2}')
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'New name for main.ts' })
    // The part before the extension is selected, so typing keeps `.ts`.
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 4])
    await user.keyboard('server{Enter}')
    expect(await screen.findByRole('tab', { name: 'server.ts, unsaved', selected: true })).toBeTruthy()
    const after = await editorFor('src/server.ts')
    expect(after.state.doc.toString()).toBe('const a = 1\n// more')
    expect(await names(files, 'src')).toEqual(['lib', 'server.ts'])
    await user.keyboard('{Meta>}s{/Meta}')
    await waitFor(async () => expect(await files.read(ROOT, 'src/server.ts')).toBe('const a = 1\n// more'))
  })

  it('renaming a folder keeps it open, with the tabs of the files in it', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await user.click(await item('src'))
    await user.click(await item('lib'))
    await user.click(await item('util.ts'))
    await editorFor('src/lib/util.ts')
    fireEvent.contextMenu(await item('src'))
    await user.click(screen.getByRole('menuitem', { name: /Rename/ }))
    await user.keyboard('code{Enter}')
    await waitFor(async () =>
      expect(await rows()).toEqual(['code', 'lib', 'util.ts', 'main.ts', 'docs', 'README.md']),
    )
    expect(await editorFor('code/lib/util.ts')).toBeTruthy()
    expect((await item('util.ts')).getAttribute('aria-selected')).toBe('true')
  })

  it('asks before deleting, and closes the tabs of what is gone', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await user.click(await item('src'))
    await user.click(await item('main.ts'))
    await editorFor('src/main.ts')
    ;(await item('src')).focus()
    await user.keyboard('{Delete}')
    const question = screen.getByRole('alertdialog', { name: 'Delete src' })
    expect(question.textContent).toContain('Delete src and everything in it? This can’t be undone.')
    await user.click(within(question).getByRole('button', { name: 'CANCEL' }))
    expect(await names(files, '')).toEqual(['docs', 'src', 'README.md'])

    await user.keyboard('{Delete}')
    await user.click(screen.getByRole('button', { name: 'DELETE' }))
    await waitFor(async () => expect(await rows()).toEqual(['docs', 'README.md']))
    expect(await names(files, '')).toEqual(['docs', 'README.md'])
    expect(screen.queryByRole('tab', { name: 'main.ts' })).toBeNull()
  })

  it('copies and pastes from the menu, under a name that is free', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await user.click(await item('src'))
    fireEvent.contextMenu(await item('main.ts'))
    const menu = screen.getByRole('menu', { name: 'Actions for main.ts' })
    expect(within(menu).getByRole<HTMLButtonElement>('menuitem', { name: /Paste/ }).disabled).toBe(true)
    await user.click(within(menu).getByRole('menuitem', { name: /^Copy\s*⌘C$/ }))
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.contextMenu(await item('main.ts'))
    await user.click(screen.getByRole('menuitem', { name: /Paste/ }))
    await waitFor(async () => expect(await names(files, 'src')).toEqual(['lib', 'main copy.ts', 'main.ts']))
    expect(await files.read(ROOT, 'src/main copy.ts')).toBe('const a = 1')
    await waitFor(() => expect(document.activeElement?.textContent).toBe('main copy.ts'))
    // A folder is copied with what is in it.
    ;(await item('src')).focus()
    await user.keyboard('{Meta>}c{/Meta}')
    ;(await item('docs')).focus()
    fireEvent.paste(await item('docs'))
    await waitFor(async () =>
      expect(await names(files, 'docs/src')).toEqual(['lib', 'main copy.ts', 'main.ts']),
    )
    expect(await files.read(ROOT, 'docs/src/lib/util.ts')).toBe('export {}')
  })

  it('cuts and pastes to move, and refuses a name that is taken there', async () => {
    const files = project()
    await files.write(ROOT, 'docs/README.md', 'other')
    mount({ files })
    const user = userEvent.setup()
    ;(await item('README.md')).focus()
    await user.keyboard('{Meta>}x{/Meta}')
    ;(await item('docs')).focus()
    fireEvent.paste(await item('docs'))
    expect((await screen.findByRole('alert')).textContent).toBe('README.md is already in docs.')
    expect(await files.read(ROOT, 'README.md')).toBe('# Gateway')

    await user.click(screen.getByRole('button', { name: 'DISMISS' }))
    ;(await item('README.md')).focus()
    await user.keyboard('{Meta>}x{/Meta}')
    ;(await item('src')).focus()
    fireEvent.paste(await item('src'))
    await waitFor(async () => expect(await names(files, 'src')).toEqual(['lib', 'main.ts', 'README.md']))
    expect(await names(files, '')).toEqual(['docs', 'src'])
  })

  it('moves a row dragged onto a folder, and its open tab follows', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await user.click(await item('README.md'))
    await editorFor('README.md')
    const row = await item('README.md')
    fireEvent.dragStart(row)
    // Its own folder is no place to drop it.
    expect(fireEvent.dragOver(await tree())).toBe(true)
    const docs = await item('docs')
    expect(fireEvent.dragOver(docs)).toBe(false)
    expect(docs.className).toContain('bg-signal-soft')
    fireEvent.drop(docs)
    fireEvent.dragEnd(row)
    await waitFor(async () => expect(await names(files, 'docs')).toEqual(['guide.md', 'README.md']))
    expect(await names(files, '')).toEqual(['docs', 'src'])
    // The folder it landed in opens, and the tab is the same file at its new path.
    await waitFor(async () => expect(await rows()).toEqual(['docs', 'guide.md', 'README.md', 'src']))
    expect(await editorFor('docs/README.md')).toBeTruthy()

    // A folder can't be dropped into itself; with Alt held a drop copies.
    await user.click(await item('src'))
    const src = await item('src')
    fireEvent.dragStart(src)
    expect(fireEvent.dragOver(await item('lib'))).toBe(true)
    fireEvent.dragEnd(src)
    const guide = await item('guide.md')
    fireEvent.dragStart(guide)
    withAlt('dragOver', await item('main.ts'))
    withAlt('drop', await item('main.ts'))
    await waitFor(async () => expect(await names(files, 'src')).toEqual(['lib', 'guide.md', 'main.ts']))
    expect(await names(files, 'docs')).toEqual(['guide.md', 'README.md'])
  })

  it('takes files dropped from this computer, into the folder they are dropped on', async () => {
    const files = project()
    mount({ files })
    const data = carrying(file('logo.svg', '<svg/>'), file('notes.txt', 'n'))
    const src = await item('src')
    expect(fireEvent.dragOver(src, { dataTransfer: data })).toBe(false)
    fireEvent.drop(src, { dataTransfer: data })
    await waitFor(async () =>
      expect(await names(files, 'src')).toEqual(['lib', 'logo.svg', 'main.ts', 'notes.txt']),
    )
    expect(await files.read(ROOT, 'src/logo.svg')).toBe('<svg/>')
    await waitFor(async () => expect(await rows()).toContain('logo.svg'))
    // On the space below the tree, they go to the top folder.
    const blank = (await tree()).parentElement as HTMLElement
    fireEvent.drop(blank, { dataTransfer: carrying(file('LICENSE', 'MIT')) })
    await waitFor(async () => expect(await names(files, '')).toEqual(['docs', 'src', 'LICENSE', 'README.md']))
  })

  it('uploads from the button, asking what to do with names that are taken', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await tree()
    const picker = screen.getByLabelText<HTMLInputElement>('Files to upload')
    await user.upload(picker, [file('README.md', '# New'), file('CHANGES.md', 'c')])
    const question = await screen.findByRole('alertdialog', { name: 'Names already taken' })
    expect(question.textContent).toContain('README.md is already in mindify-ai/gateway.')
    await user.click(within(question).getByRole('button', { name: 'KEEP BOTH' }))
    await waitFor(async () =>
      expect(await names(files, '')).toEqual(['docs', 'src', 'CHANGES.md', 'README copy.md', 'README.md']),
    )
    expect(await files.read(ROOT, 'README.md')).toBe('# Gateway')
    expect(await files.read(ROOT, 'README copy.md')).toBe('# New')

    // REPLACE writes over the file, and a tab showing it reads the new text.
    await user.click(await item('README.md'))
    expect((await editorFor('README.md')).state.doc.toString()).toBe('# Gateway')
    await user.upload(picker, [file('README.md', '# Replaced')])
    await user.click(await screen.findByRole('button', { name: 'REPLACE' }))
    await waitFor(async () => expect((await editorFor('README.md')).state.doc.toString()).toBe('# Replaced'))

    await user.upload(picker, [file('README.md', '# Skipped'), file('new.md', 'n')])
    await user.click(await screen.findByRole('button', { name: 'SKIP' }))
    await waitFor(async () => expect(await names(files, '')).toContain('new.md'))
    expect(await files.read(ROOT, 'README.md')).toBe('# Replaced')
  })

  it('takes files pasted from the clipboard', async () => {
    const files = project()
    mount({ files })
    const user = userEvent.setup()
    await user.click(await item('docs'))
    fireEvent.paste(await item('docs'), { clipboardData: carrying(file('image.png', 'png')) })
    await waitFor(async () => expect(await names(files, 'docs')).toEqual(['guide.md', 'image.png']))
  })

  it('says which upload failed and keeps the rest', async () => {
    const files = project()
    const writeBytes = files.writeBytes
    files.writeBytes = vi.fn(async (root, path, bytes) => {
      if (path === 'bad.bin') throw new Error('Permission denied')
      return writeBytes(root, path, bytes)
    })
    mount({ files })
    const user = userEvent.setup()
    await tree()
    await user.upload(screen.getByLabelText<HTMLInputElement>('Files to upload'), [
      file('bad.bin', 'x'),
      file('good.txt', 'ok'),
    ])
    expect((await screen.findByRole('alert')).textContent).toBe('Permission denied')
    expect(await files.read(ROOT, 'good.txt')).toBe('ok')
  })

  it('only browses where the files can’t be changed', async () => {
    const inner = project()
    mount({ files: { list: inner.list, read: inner.read, write: inner.write } })
    const row = await item('README.md')
    expect(screen.queryByRole('button', { name: 'New file' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Upload files' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Refresh files' })).toBeTruthy()
    fireEvent.contextMenu(row)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(row.getAttribute('draggable')).toBe('false')
  })

  it('closes the menu with Escape and walks it with the arrow keys', async () => {
    mount({ files: project() })
    const user = userEvent.setup()
    fireEvent.contextMenu(await item('README.md'))
    expect(document.activeElement?.textContent).toBe('New file…')
    await user.keyboard('{ArrowUp}')
    expect(document.activeElement?.textContent).toContain('Delete')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(document.activeElement?.textContent).toBe('README.md'))
  })
})

describe('explorer names and paths', () => {
  it('finds a free name beside a taken one', () => {
    expect(freeName('a.ts', [])).toBe('a.ts')
    expect(freeName('a.ts', ['a.ts'])).toBe('a copy.ts')
    expect(freeName('a.ts', ['A.TS', 'a copy.ts'])).toBe('a copy 2.ts')
    expect(freeName('.env', ['.env'])).toBe('.env copy')
    expect(freeName('src', ['src'])).toBe('src copy')
    expect(freeName('a.tar.gz', ['a.tar.gz'])).toBe('a.tar copy.gz')
  })

  it('refuses names a path can’t hold', () => {
    expect(nameProblem('main.ts')).toBeNull()
    expect(nameProblem('.env')).toBeNull()
    for (const bad of ['', 'a/b', 'a\\b', '.', '..', '.git', '.GIT', 'a\nb']) {
      expect(nameProblem(bad), bad).not.toBeNull()
    }
  })

  it('follows a path through a move', () => {
    expect(rebase('src/lib/a.ts', 'src', 'code')).toBe('code/lib/a.ts')
    expect(rebase('src', 'src', 'code')).toBe('code')
    expect(rebase('srcs/a.ts', 'src', 'code')).toBeNull()
  })
})
