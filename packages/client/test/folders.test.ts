import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserFolders, copiedTree, type FolderStorage, folderFiles, handleTree } from '../src/folders'
import { applyDelta } from '../src/gitHead'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

/** A folder on disk, handed over the way a browser without folder handles does. */
function folder() {
  const dir = mkdtempSync(`${tmpdir()}/astra-folders-`)
  made.push(dir)
  const write = (path: string, data: string | Uint8Array) => {
    mkdirSync(`${dir}/${path}`.replace(/\/[^/]*$/, ''), { recursive: true })
    writeFileSync(`${dir}/${path}`, data)
  }
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: dir, stdio: 'pipe' },
    )
  const saved = vi.fn()
  const files = () =>
    folderFiles(
      copiedTree(
        readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => {
            const path = `${e.parentPath}/${e.name}`
            return [path.slice(dir.length + 1), new Blob([readFileSync(path)])] as const
          }),
        saved,
      ),
    )
  return { write, git, files, saved }
}

/** An in-memory folder handle with the calls Astra makes, failing the way a browser's does. */
class FakeDir {
  readonly kind = 'directory'
  access: PermissionState = 'granted'
  answer: PermissionState = 'granted'
  failWrites = false
  readonly children = new Map<string, FakeDir | Blob>()
  constructor(readonly name: string) {}
  queryPermission = async () => this.access
  requestPermission = vi.fn(async () => {
    this.access = this.answer
    return this.access
  })
  private check() {
    if (this.access !== 'granted') throw new DOMException('no', 'NotAllowedError')
  }
  async *entries() {
    this.check()
    for (const [name, c] of this.children)
      yield [name, { kind: c instanceof FakeDir ? 'directory' : 'file' }] as const
  }
  async getDirectoryHandle(name: string, o?: { create: boolean }) {
    this.check()
    let c = this.children.get(name)
    if (!c && o?.create) {
      c = new FakeDir(name)
      this.children.set(name, c)
    }
    if (!c) throw new DOMException('no', 'NotFoundError')
    if (!(c instanceof FakeDir)) throw new DOMException('no', 'TypeMismatchError')
    return c
  }
  async removeEntry(name: string, o?: { recursive: boolean }) {
    this.check()
    const c = this.children.get(name)
    if (!c) throw new DOMException('no', 'NotFoundError')
    if (c instanceof FakeDir && c.children.size > 0 && !o?.recursive) {
      throw new DOMException('no', 'InvalidModificationError')
    }
    this.children.delete(name)
  }
  async getFileHandle(name: string, o?: { create: boolean }) {
    this.check()
    const c = this.children.get(name)
    if (c instanceof FakeDir) throw new DOMException('no', 'TypeMismatchError')
    if (!c && !o?.create) throw new DOMException('no', 'NotFoundError')
    return {
      getFile: async () => this.children.get(name) as Blob,
      createWritable: async () => {
        let next = new Blob()
        return {
          write: async (data: Uint8Array<ArrayBuffer>) => {
            if (this.failWrites) throw new DOMException('no', 'QuotaExceededError')
            next = new Blob([data])
          },
          close: async () => void this.children.set(name, next),
          abort: async () => {},
        }
      },
    }
  }
}
const asHandle = (d: FakeDir) => d as unknown as FileSystemDirectoryHandle

describe('a folder opened in a browser', () => {
  const project = () => {
    const root = new FakeDir('gateway')
    const src = new FakeDir('src')
    src.children.set('main.ts', new Blob(['\ufeffexport {}\r\n']))
    root.children.set('README.md', new Blob(['# Hi']))
    root.children.set('src', src)
    root.children.set('node_modules', new FakeDir('node_modules'))
    root.children.set('.git', new FakeDir('.git'))
    return { root, src, files: folderFiles(handleTree(asHandle(root))) }
  }

  it('lists folders first, without version control and build output', async () => {
    const { files } = project()
    expect(await files.list('', '')).toEqual([
      { name: 'src', path: 'src', kind: 'dir' },
      { name: 'README.md', path: 'README.md', kind: 'file' },
    ])
    expect(await files.list('', 'src')).toEqual([{ name: 'main.ts', path: 'src/main.ts', kind: 'file' }])
  })

  it('saves in place, keeping a byte order mark and line ends', async () => {
    const { files, src } = project()
    const text = await files.read('', 'src/main.ts')
    expect(text).toBe('\ufeffexport {}\r\n')
    await files.write('', 'src/main.ts', `${text}// more\r\n`)
    expect(new Uint8Array(await (src.children.get('main.ts') as Blob).arrayBuffer())).toEqual(
      new TextEncoder().encode('\ufeffexport {}\r\n// more\r\n'),
    )
    await files.writeBytes?.('', 'src/a.bin', new Uint8Array([0xff, 0]))
    expect(await files.readBytes?.('', 'src/a.bin')).toEqual(new Uint8Array([0xff, 0]))
  })

  it('stays inside the folder and out of .git', async () => {
    const { files } = project()
    for (const path of ['../x', '/etc/passwd', 'src/../../x', '.git/config', 'src/.GIT/hooks/pre-commit']) {
      await expect(files.read('', path)).rejects.toThrow()
      await expect(files.write('', path, 'x')).rejects.toThrow()
      await expect(files.readBytes?.('', path)).rejects.toThrow()
      await expect(files.writeBytes?.('', path, new Uint8Array())).rejects.toThrow()
    }
    await expect(files.list('', '.git')).rejects.toThrow('off limits')
    await expect(files.write('', '', 'x')).rejects.toThrow('A file path is required')
  })

  it('refuses what is too large or not text, and never makes folders', async () => {
    const { files, root } = project()
    root.children.set('big.txt', new Blob([new Uint8Array(2 * 1024 * 1024 + 1)]))
    root.children.set('bin.dat', new Blob([new Uint8Array([0xff, 0xfe])]))
    await expect(files.read('', 'big.txt')).rejects.toThrow('larger than 2 MB')
    await expect(files.read('', 'bin.dat')).rejects.toThrow('not UTF-8')
    await expect(files.write('', 'new/a.ts', '')).rejects.toThrow('isn’t there any more')
    expect(root.children.has('new')).toBe(false)
  })

  it('leaves the file as it was when a save fails', async () => {
    const { files, root, src } = project()
    root.failWrites = true
    src.failWrites = true
    await expect(files.write('', 'README.md', 'lost')).rejects.toThrow('The disk is full.')
    expect(await files.read('', 'README.md')).toBe('# Hi')
  })

  it('asks again on a save when permission lapsed', async () => {
    const { files, root } = project()
    root.access = 'prompt'
    await files.write('', 'README.md', 'new')
    expect(root.requestPermission).toHaveBeenCalledOnce()
    root.access = 'prompt'
    root.answer = 'denied'
    await expect(files.write('', 'README.md', 'x')).rejects.toThrow('Open it again')
  })
})

describe('the last commit, read from .git', () => {
  const body = (n: number) =>
    Array.from(
      { length: 400 },
      (_, i) => `line ${i} ${i === n ? 'changed' : 'same'} ${(i * 7919) % 997}`,
    ).join('\n')

  it('reads loose and packed objects, deltas included', async () => {
    const f = folder()
    f.git('init', '-q', '-b', 'main')
    f.write('src/deep/big.txt', body(0))
    f.write('src/päge.ts', 'one')
    f.git('add', '.')
    f.git('commit', '-qm', 'one')
    for (let i = 1; i < 12; i++) {
      f.write('src/deep/big.txt', body(i))
      f.git('commit', '-qam', `${i}`)
    }
    f.write('src/deep/big.txt', 'edited')
    f.write('src/new.ts', 'new')
    const check = async () => {
      const files = f.files()
      expect(await files.base?.('', 'src/deep/big.txt')).toBe(body(11))
      expect(await files.base?.('', 'src/päge.ts')).toBe('one')
      expect(await files.base?.('', 'src/new.ts')).toBeNull()
      expect(await files.base?.('', 'src')).toBeNull()
    }
    await check()
    f.git('gc', '-q', '--aggressive', '--prune=now')
    await check()
    // An older version, stored as a difference to a newer one: offset deltas, then deltas by object id.
    f.git('checkout', '-qf', '--detach', 'HEAD~9')
    expect(await f.files().base?.('', 'src/deep/big.txt')).toBe(body(2))
    f.git('-c', 'repack.useDeltaBaseOffset=false', 'repack', '-qadf')
    expect(await f.files().base?.('', 'src/deep/big.txt')).toBe(body(2))
  })

  it('answers null without a commit or a repository, or for a file that isn’t text', async () => {
    const f = folder()
    f.write('a.txt', 'a')
    expect(await f.files().base?.('', 'a.txt')).toBeNull()
    f.git('init', '-q')
    expect(await f.files().base?.('', 'a.txt')).toBeNull()
    f.write('b.bin', new Uint8Array([0xff, 0xfe, 0]))
    f.git('add', '.')
    f.git('commit', '-qm', 'one')
    expect(await f.files().base?.('', 'a.txt')).toBe('a')
    expect(await f.files().base?.('', 'b.bin')).toBeNull()
  })

  it('refuses damaged deltas', () => {
    const base = new Uint8Array([1, 2, 3])
    // Copy 3 from 0, then insert one byte.
    expect(applyDelta(base, new Uint8Array([3, 4, 0x90, 3, 1, 9]))).toEqual(new Uint8Array([1, 2, 3, 9]))
    for (const bad of [
      [2, 3, 0x90, 3],
      [3, 4, 0x90, 4],
      [3, 2, 0x90, 3],
      [3, 4, 0x90, 3],
      [3, 1, 0],
      [3, 5, 5, 1],
      [3],
    ])
      expect(() => applyDelta(base, new Uint8Array(bad))).toThrow('Damaged delta')
  })
})

describe('changing a folder opened in a browser', () => {
  const project = () => {
    const root = new FakeDir('gateway')
    const src = new FakeDir('src')
    const lib = new FakeDir('lib')
    const vendored = new FakeDir('node_modules')
    vendored.children.set('dep.js', new Blob(['dep']))
    lib.children.set('util.ts', new Blob(['util']))
    src.children.set('main.ts', new Blob(['main']))
    src.children.set('lib', lib)
    src.children.set('node_modules', vendored)
    root.children.set('README.md', new Blob(['# Hi']))
    root.children.set('src', src)
    return { root, src, files: folderFiles(handleTree(asHandle(root))) }
  }
  const text = async (dir: FakeDir, name: string) => (dir.children.get(name) as Blob).text()

  it('makes folders, once', async () => {
    const { files, root } = project()
    await files.mkdir?.('', 'docs')
    expect(root.children.get('docs')).toBeInstanceOf(FakeDir)
    await expect(files.mkdir?.('', 'docs')).rejects.toThrow('already exists')
    await expect(files.mkdir?.('', 'README.md')).rejects.toThrow('already exists')
    await expect(files.mkdir?.('', 'nope/deep')).rejects.toThrow('isn’t there any more')
    await expect(files.mkdir?.('', '')).rejects.toThrow('A path is required')
    await expect(files.mkdir?.('', '.git')).rejects.toThrow('off limits')
  })

  it('renames a file, and moves a folder with everything in it', async () => {
    const { files, root, src } = project()
    await files.rename?.('', 'README.md', 'src/NOTES.md')
    expect(root.children.has('README.md')).toBe(false)
    expect(await text(src, 'NOTES.md')).toBe('# Hi')

    await files.rename?.('', 'src', 'code')
    expect(root.children.has('src')).toBe(false)
    const code = root.children.get('code') as FakeDir
    expect(await text(code, 'main.ts')).toBe('main')
    expect(await text(code.children.get('lib') as FakeDir, 'util.ts')).toBe('util')
    // What the explorer hides moves too.
    expect(await text(code.children.get('node_modules') as FakeDir, 'dep.js')).toBe('dep')
  })

  it('refuses a move onto something, into itself, or of nothing', async () => {
    const { files, root, src } = project()
    await expect(files.rename?.('', 'README.md', 'src/main.ts')).rejects.toThrow('already exists')
    await expect(files.rename?.('', 'README.md', 'src')).rejects.toThrow('already exists')
    await expect(files.rename?.('', 'src', 'src/lib/src')).rejects.toThrow('into itself')
    await expect(files.rename?.('', 'gone.ts', 'here.ts')).rejects.toThrow('isn’t there any more')
    await expect(files.rename?.('', 'README.md', '.git/README.md')).rejects.toThrow('off limits')
    expect(await text(root, 'README.md')).toBe('# Hi')
    expect(await text(src, 'main.ts')).toBe('main')
  })

  it('keeps the original when a move fails half way', async () => {
    const { files, root, src } = project()
    const lib = src.children.get('lib') as FakeDir
    const copy = root.getDirectoryHandle.bind(root)
    // The copy of `lib` can't be written into.
    root.getDirectoryHandle = async (name, o) => {
      const made = await copy(name, o)
      if (name === 'moved') made.failWrites = true
      return made
    }
    await expect(files.rename?.('', 'src/lib', 'moved')).rejects.toThrow('The disk is full.')
    expect(root.children.has('moved')).toBe(false)
    expect(await text(lib, 'util.ts')).toBe('util')
  })

  it('deletes a file, and a folder with everything in it', async () => {
    const { files, root } = project()
    await files.remove?.('', 'README.md')
    await files.remove?.('', 'src')
    expect([...root.children.keys()]).toEqual([])
    await expect(files.remove?.('', 'src')).rejects.toThrow('isn’t there any more')
    await expect(files.remove?.('', '')).rejects.toThrow('A path is required')
    await expect(files.remove?.('', '.git')).rejects.toThrow('off limits')
  })
})

describe('a copy of a folder', () => {
  it('is only browsed and saved: it has no folders to make, move or delete', () => {
    const files = folder().files()
    expect(files.mkdir).toBeUndefined()
    expect(files.rename).toBeUndefined()
    expect(files.remove).toBeUndefined()
  })

  it('saves to downloads and reads back what was saved', async () => {
    const f = folder()
    f.write('src/a.ts', 'a')
    const files = f.files()
    await files.write('', 'src/a.ts', 'b')
    expect(f.saved).toHaveBeenCalledOnce()
    expect(f.saved.mock.calls[0]?.[0]).toBe('a.ts')
    expect(await files.read('', 'src/a.ts')).toBe('b')
    await expect(files.write('', 'src', 'x')).rejects.toThrow()
  })
})

describe('remembering folders', () => {
  const memory = () => {
    const kept = new Map<string, FileSystemDirectoryHandle>()
    const storage: FolderStorage = {
      get: async (k) => kept.get(k) ?? null,
      set: async (k, h) => void kept.set(k, h),
      remove: async (k) => void kept.delete(k),
      clear: async () => kept.clear(),
    }
    return { kept, storage }
  }

  it('keeps a folder per repository, and asks again after a reload', async () => {
    const dir = new FakeDir('gateway')
    vi.stubGlobal('showDirectoryPicker', async () => dir)
    const { kept, storage } = memory()
    const page = browserFolders('me/ws', storage)
    expect(page?.inPlace).toBe(true)
    expect(await page?.remembered('r-1')).toBeNull()
    expect((await page?.pick('r-1'))?.name).toBe('gateway')
    expect((await page?.remembered('r-1'))?.status).toBe('open')
    expect(await page?.remembered('r-2')).toBeNull()

    dir.access = 'prompt'
    const reloaded = browserFolders('me/ws', storage)
    expect(await reloaded?.remembered('r-1')).toEqual({ status: 'locked', name: 'gateway' })
    dir.answer = 'denied'
    await expect(reloaded?.unlock('r-1')).rejects.toThrow('gateway')
    dir.answer = 'granted'
    expect((await reloaded?.unlock('r-1'))?.saves).toBe('disk')
    // Another person or workspace sees none of it.
    expect(await browserFolders('you/ws', storage)?.remembered('r-1')).toBeNull()
    await reloaded?.close('r-1')
    expect(await reloaded?.remembered('r-1')).toBeNull()
    await reloaded?.pick('r-1')
    await reloaded?.reset()
    expect(kept.size).toBe(0)
  })

  it('takes a cancelled picker for no answer', async () => {
    vi.stubGlobal('showDirectoryPicker', async () => {
      throw new DOMException('no', 'AbortError')
    })
    expect(await browserFolders('s', memory().storage)?.pick('r')).toBeNull()
  })

  it('offers nothing where the browser opens no folders', () => {
    expect(browserFolders('s', memory().storage)).toBeUndefined()
  })
})
