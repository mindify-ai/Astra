import { describe, expect, it } from 'vitest'
import { fromBase64, toBase64 } from '../src/base64'
import { MAX_DOCUMENT_BYTES, memoryFiles, relativeSegments } from '../src/files'

describe('memory files', () => {
  const host = () =>
    memoryFiles({
      'README.md': '# Hi',
      'src/main.ts': 'export {}',
      'src/lib/util.ts': 'export const a = 1',
      'node_modules/x/index.js': '',
      '.git/HEAD': 'ref: refs/heads/main',
    })

  it('lists folders first and hides build and VCS folders', async () => {
    expect(await host().list('/r', '')).toEqual([
      { name: 'src', path: 'src', kind: 'dir' },
      { name: 'README.md', path: 'README.md', kind: 'file' },
    ])
    expect(await host().list('/r', 'src')).toEqual([
      { name: 'lib', path: 'src/lib', kind: 'dir' },
      { name: 'main.ts', path: 'src/main.ts', kind: 'file' },
    ])
  })

  it('reads and writes files', async () => {
    const h = host()
    expect(await h.read('/r', 'src/main.ts')).toBe('export {}')
    await h.write('/r', 'src/main.ts', 'export const b = 2')
    expect(await h.read('/r', './src/main.ts')).toBe('export const b = 2')
    await expect(h.read('/r', 'missing.ts')).rejects.toThrow('No such file')
    await expect(h.write('/r', 'src', 'x')).rejects.toThrow('Not a file')
  })

  it('refuses paths that leave the root', async () => {
    const h = host()
    await expect(h.read('/r', '../etc/passwd')).rejects.toThrow('leaves the repository')
    await expect(h.read('/r', '/etc/passwd')).rejects.toThrow('relative')
    await expect(h.write('/r', 'src/../../x', 'x')).rejects.toThrow('leaves the repository')
    expect(() => relativeSegments('C:\\x')).toThrow('relative')
    expect(relativeSegments('./a//b/')).toEqual(['a', 'b'])
  })
})

describe('memory files: folders, moves and deletes', () => {
  const host = () =>
    memoryFiles({ 'README.md': '# Hi', 'src/main.ts': 'main', 'src/lib/util.ts': 'util' }) as Required<
      ReturnType<typeof memoryFiles>
    >
  const names = async (h: ReturnType<typeof host>, dir: string) =>
    (await h.list('/r', dir)).map((e) => e.name)

  it('makes empty folders that list and take files', async () => {
    const h = host()
    await h.mkdir('/r', 'docs')
    expect(await names(h, '')).toEqual(['docs', 'src', 'README.md'])
    expect(await h.list('/r', 'docs')).toEqual([])
    await h.mkdir('/r', 'docs/deep')
    await h.write('/r', 'docs/deep/a.md', 'a')
    expect(await names(h, 'docs/deep')).toEqual(['a.md'])
    await expect(h.mkdir('/r', 'docs')).rejects.toThrow('already exists')
    await expect(h.mkdir('/r', 'README.md')).rejects.toThrow('already exists')
    await expect(h.mkdir('/r', 'nope/deep')).rejects.toThrow("doesn't exist")
    await expect(h.mkdir('/r', '')).rejects.toThrow('A path is required')
    await expect(h.mkdir('/r', '../out')).rejects.toThrow('leaves the repository')
    await expect(h.write('/r', 'docs', 'x')).rejects.toThrow('Not a file')
  })

  it('renames files and moves folders with what is in them', async () => {
    const h = host()
    await h.rename('/r', 'README.md', 'NOTES.md')
    expect(await h.read('/r', 'NOTES.md')).toBe('# Hi')
    await expect(h.read('/r', 'README.md')).rejects.toThrow('No such file')
    await h.mkdir('/r', 'src/empty')
    await h.rename('/r', 'src', 'code')
    expect(await names(h, '')).toEqual(['code', 'NOTES.md'])
    expect(await names(h, 'code')).toEqual(['empty', 'lib', 'main.ts'])
    expect(await h.read('/r', 'code/lib/util.ts')).toBe('util')
    // Moving the last file out of a folder leaves the folder.
    await h.rename('/r', 'code/lib/util.ts', 'util.ts')
    expect(await h.list('/r', 'code/lib')).toEqual([])
    await expect(h.rename('/r', 'code', 'code/lib/code')).rejects.toThrow('into itself')
    await expect(h.rename('/r', 'util.ts', 'NOTES.md')).rejects.toThrow('already exists')
    await expect(h.rename('/r', 'util.ts', 'code')).rejects.toThrow('already exists')
    await expect(h.rename('/r', 'util.ts', 'nope/util.ts')).rejects.toThrow("doesn't exist")
    await expect(h.rename('/r', 'gone.ts', 'here.ts')).rejects.toThrow('No such file or folder')
    await expect(h.rename('/r', 'util.ts', '../util.ts')).rejects.toThrow('leaves the repository')
  })

  it('deletes files and whole folders, and keeps the folder they were in', async () => {
    const h = host()
    await h.remove('/r', 'src/lib/util.ts')
    expect(await h.list('/r', 'src/lib')).toEqual([])
    await h.remove('/r', 'src/lib')
    expect(await names(h, 'src')).toEqual(['main.ts'])
    await h.remove('/r', 'src')
    expect(await names(h, '')).toEqual(['README.md'])
    await expect(h.remove('/r', 'src')).rejects.toThrow('No such file or folder')
    await expect(h.remove('/r', '')).rejects.toThrow('A path is required')
  })
})

describe('memoryFiles base', () => {
  it('serves committed copies when given, and has no base otherwise', async () => {
    const withBase = memoryFiles({ 'a.ts': 'new' }, { 'a.ts': 'old' })
    expect(await withBase.base?.('/r', 'a.ts')).toBe('old')
    expect(await withBase.base?.('/r', 'b.ts')).toBeNull()
    expect(memoryFiles({ 'a.ts': 'x' }).base).toBeUndefined()
  })
})

describe('memory files: documents', () => {
  it('reads text and bytes as bytes, and returns a copy', async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
    const h = memoryFiles({ 'a.txt': 'hé', 'spec.pdf': bytes })
    expect(Array.from((await h.readBytes?.('/r', 'a.txt')) ?? [])).toEqual([0x68, 0xc3, 0xa9])
    const read = await h.readBytes?.('/r', 'spec.pdf')
    expect(read).toEqual(bytes)
    // The caller can't change the stored file through what it was handed.
    read?.fill(0)
    expect(await h.readBytes?.('/r', 'spec.pdf')).toEqual(bytes)
    // Bytes that are text read as text, as they do from disk; bytes that aren't are refused.
    expect(await h.read('/r', 'spec.pdf')).toBe('%PDF')
    await h.writeBytes?.('/r', 'mesh.stl', new Uint8Array([0xff, 0xfe, 0x00]))
    await expect(h.read('/r', 'mesh.stl')).rejects.toThrow('not UTF-8 text')
    await expect(h.readBytes?.('/r', 'missing.pdf')).rejects.toThrow('No such file')
  })

  it('fetches a lazy file once, when it is first opened', async () => {
    let calls = 0
    const h = memoryFiles({
      'docs/plan.docx': async () => {
        calls++
        return new Uint8Array([1, 2, 3])
      },
    })
    expect(await h.list('/r', 'docs')).toEqual([{ name: 'plan.docx', path: 'docs/plan.docx', kind: 'file' }])
    expect(calls).toBe(0)
    expect(Array.from((await h.readBytes?.('/r', 'docs/plan.docx')) ?? [])).toEqual([1, 2, 3])
    await h.readBytes?.('/r', 'docs/plan.docx')
    expect(calls).toBe(1)
  })

  it('writes bytes with the same rules as text', async () => {
    const h = memoryFiles({ 'src/a.bin': new Uint8Array([1]) })
    await h.writeBytes?.('/r', 'src/a.bin', new Uint8Array([9, 9]))
    expect(Array.from((await h.readBytes?.('/r', 'src/a.bin')) ?? [])).toEqual([9, 9])
    await expect(h.writeBytes?.('/r', '../x.bin', new Uint8Array(1))).rejects.toThrow('leaves the repository')
    await expect(h.writeBytes?.('/r', 'src', new Uint8Array(1))).rejects.toThrow('Not a file')
    await expect(h.writeBytes?.('/r', 'src/big.bin', new Uint8Array(MAX_DOCUMENT_BYTES + 1))).rejects.toThrow(
      'larger than 32 MB',
    )
  })
})

describe('base64', () => {
  it('round-trips bytes of any length', () => {
    for (const length of [0, 1, 2, 3, 4, 255, 70_000]) {
      const bytes = Uint8Array.from({ length }, (_v, i) => (i * 31 + 7) & 0xff)
      expect(fromBase64(toBase64(bytes))).toEqual(bytes)
    }
    expect(toBase64(new Uint8Array([0xfb, 0xff]))).toBe('+/8=')
  })
})
