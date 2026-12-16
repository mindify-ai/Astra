import { readFileSync } from 'node:fs'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  allowsProtocol,
  colorThemesCss,
  contrast,
  ExtensionError,
  iconFor,
  isExtensionVariant,
  memoryExtensionStore,
  normalizeHex,
  normalizeRegistryUrl,
  OpenVsxRegistry,
  parseExtensionId,
  parseJsonc,
  readExtension,
  resolvePath,
  variantId,
} from '../src/extensions'

const STARTER = [
  'package.json',
  'README.md',
  'themes/starter-dark.json',
  'themes/starter-light.json',
  'themes/starter-base.json',
  'icons/starter-icons.json',
  ...['file', 'folder', 'folder-open', 'folder-src', 'typescript', 'test', 'json', 'json-light', 'rust'].map(
    (n) => `icons/${n}.svg`,
  ),
]

const read = (path: string) =>
  readFileSync(new URL(`../../../fixtures/extensions/starter/${path}`, import.meta.url), 'utf8')

/** A .vsix as `vsce package` lays it out: the manifest files at the root, the extension under `extension/`. */
function vsix(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    'extension.vsixmanifest': strToU8('<PackageManifest/>'),
    '[Content_Types].xml': strToU8('<Types/>'),
  }
  for (const [k, v] of Object.entries(files)) entries[`extension/${k}`] = strToU8(v)
  return zipSync(entries)
}

const starterFiles = () => Object.fromEntries(STARTER.map((p) => [p, read(p)]))
const starter = () => vsix(starterFiles())
const install = (bytes = starter()) => readExtension(bytes, { kind: 'file', fileName: 'starter.vsix' })

describe('JSONC', () => {
  it('reads comments and trailing commas and leaves strings alone', () => {
    expect(parseJsonc('﻿{ // c\n "a": "x // y", /* b */ "b": [1, 2,], "c": "/* z */", }')).toEqual({
      a: 'x // y',
      b: [1, 2],
      c: '/* z */',
    })
    expect(parseJsonc('{"a": "q\\"//", }')).toEqual({ a: 'q"//' })
  })
})

describe('colours', () => {
  it('accepts hex only, in every VS Code form', () => {
    expect(normalizeHex('#abc')).toBe('#AABBCC')
    expect(normalizeHex('#abcd')).toBe('#AABBCCDD')
    expect(normalizeHex('#112233ff')).toBe('#112233')
    for (const bad of ['red', 'rgb(0,0,0)', '#12345', '#1234567g', '#fff;} body{', 7, null])
      expect(normalizeHex(bad)).toBeNull()
  })
})

describe('packages', () => {
  it('keeps paths inside the extension', () => {
    expect(resolvePath('icons/a.json', './../icons/x.svg')).toBe('icons/x.svg')
    expect(resolvePath('package.json', './themes/t.json')).toBe('themes/t.json')
    expect(resolvePath('icons/a.json', '../../etc/passwd')).toBeNull()
    expect(resolvePath('a.json', '/abs')).toBeNull()
    expect(resolvePath('a.json', 'https://x/y.svg')).toBeNull()
  })

  it('refuses what is not an extension Astra can apply', () => {
    expect(() => install(strToU8('hello'))).toThrow(ExtensionError)
    expect(() => install(vsix({ 'README.md': 'x' }))).toThrow(/no extension\/package\.json/)
    const code = JSON.stringify({
      publisher: 'p',
      name: 'n',
      version: '1.0.0',
      main: './x.js',
      contributes: { commands: [] },
    })
    expect(() => install(vsix({ 'package.json': code }))).toThrow(/Nothing here Astra can apply/)
    const newer = { ...JSON.parse(read('package.json')), engines: { vscode: '*', astra: '^2' } }
    expect(() => install(vsix({ ...starterFiles(), 'package.json': JSON.stringify(newer) }))).toThrow(
      /newer Astra/,
    )
  })

  it('reads the protocol range', () => {
    for (const ok of ['*', '1', '^1', '^1.0.0', '~1.2', '>=1', '>=0.9']) expect(allowsProtocol(ok)).toBe(true)
    for (const no of ['^2', '2', '>=2', 'next']) expect(allowsProtocol(no)).toBe(false)
  })
})

describe('installing the starter', () => {
  const ext = install()

  it('identifies it like VS Code and records what it skipped', () => {
    expect(ext.id).toBe('mindify.astra-starter')
    expect(ext.version).toBe('1.0.0')
    expect(ext.sha256).toBe(bytesToHex(sha256(starter())))
    expect(ext.colorThemes.map((t) => [t.label, t.theme])).toEqual([
      ['Starter Dark', 'dark'],
      ['Starter Light', 'light'],
    ])
    expect(ext.iconThemes.map((t) => t.id)).toEqual(['mindify.astra-starter/starter-icons'])
    expect(ext.skipped).toEqual([])
  })

  it('maps workbench colours onto tokens and keeps the contrast rules', () => {
    const dark = ext.colorThemes[0]!
    expect(dark.tokens['surface-sunken']).toBe('#14161B')
    expect(dark.tokens.surface).toBe('#101216')
    expect(dark.tokens.ink).toBe('#E6E8EE')
    expect(dark.tokens.signal).toBe('#8CD44A')
    // Translucent selection kept as is; every token set.
    expect(dark.tokens.selection).toBe('#3D8BFD55')
    for (const s of [
      'surface',
      'surface-alt',
      'surface-raised',
      'surface-overlay',
      'surface-sunken',
    ] as const) {
      for (const text of ['ink', 'ink-muted', 'signal', 'success', 'warning', 'danger'] as const)
        expect(contrast(dark.tokens[text]!, dark.tokens[s]!)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(dark.tokens['line-strong']!, dark.tokens[s]!)).toBeGreaterThanOrEqual(3)
    }
    expect(contrast(dark.tokens['on-invert']!, dark.tokens.invert!)).toBeGreaterThanOrEqual(4.5)
  })

  it('matches tokenColors to syntax slots the way VS Code does', () => {
    const s = ext.colorThemes[0]!.syntax
    expect(s.keyword?.color).toBe('#C792EA')
    // keyword.operator is more specific than keyword.
    expect(s.operator?.color).toBe('#89DDFF')
    expect(s.comment).toEqual({ color: '#7D8590', italic: true, bold: false, underline: false })
    expect(s.number?.color).toBe('#F78C6C')
    expect(s.type?.color).toBe('#FFCB6B')
    // The `astra` section sets a slot exactly.
    expect(s.function).toEqual({ color: '#82AAFF', italic: false, bold: true, underline: false })
    // A descendant selector ("meta.embedded string") never reaches plain strings.
    expect(s.string?.color).toBe('#C3E88D')
  })

  it('follows include, the including file winning', () => {
    const light = ext.colorThemes[1]!
    expect(light.tokens.ink).toBe('#1B1F24')
    expect(light.tokens['surface-sunken']).toBe('#FFFFFF')
    expect(light.syntax.keyword?.color).toBe('#8250DF')
    expect(light.syntax.function?.color).toBe('#6639BA')
  })

  it('writes CSS only from validated values, scoped like the built-in variants', () => {
    const css = colorThemesCss(ext.colorThemes)
    expect(css).toContain("[data-theme='dark'][data-variant='ext-mindify-astra-starter-starter-dark'] {")
    expect(css).toContain('--surface-sunken: #14161B;')
    expect(css).toContain('--syntax-keyword: #C792EA;')
    expect(css).toContain('--syntax-comment-style: italic;')
    expect(css).toContain('--syntax-function-weight: 600;')
    const evil = { ...ext.colorThemes[0]!, id: "x'] body { display:none } [a='" }
    expect(colorThemesCss([evil])).toBe('')
    const sneaky = { ...ext.colorThemes[0]!, tokens: { ink: 'red; } body { display:none' } }
    expect(colorThemesCss([sneaky])).not.toContain('display')
  })

  it('gives every theme a selector-safe variant id', () => {
    expect(variantId('Pub.Name', 'One Dark Pro (Night)')).toBe('ext-pub-name-one-dark-pro-night')
    for (const t of ext.colorThemes) expect(isExtensionVariant(t.id)).toBe(true)
    expect(isExtensionVariant('graphite')).toBe(false)
  })

  it('resolves file icons as VS Code does, light overrides included', () => {
    const icons = ext.iconThemes[0]!
    const svg = (n: string) => icons.icons[n]
    expect(Object.keys(icons.icons)).toHaveLength(9)
    expect(icons.warnings[0]).toMatch(/font glyphs/)
    expect(iconFor(icons, 'Cargo.toml')).toBe(svg('rust'))
    expect(iconFor(icons, 'app.spec.ts')).toBe(svg('test'))
    expect(iconFor(icons, 'main.ts')).toBe(svg('typescript'))
    expect(iconFor(icons, 'lib.rs')).toBe(svg('rust'))
    expect(iconFor(icons, 'data.json')).toBe(svg('json'))
    expect(iconFor(icons, 'data.json', { light: true })).toBe(svg('json-light'))
    expect(iconFor(icons, 'notes.xyz')).toBe(svg('file'))
    expect(iconFor(icons, 'src', { folder: true })).toBe(svg('folder-src'))
    expect(iconFor(icons, 'docs', { folder: true })).toBe(svg('folder'))
    expect(iconFor(icons, 'docs', { folder: true, open: true })).toBe(svg('folder-open'))
    expect(svg('rust')?.startsWith('data:image/svg+xml;base64,')).toBe(true)
  })
})

describe('store', () => {
  it('keeps one record per extension id', async () => {
    const store = memoryExtensionStore()
    const ext = install()
    await store.put(ext)
    await store.put({ ...ext, version: '1.0.1' })
    expect((await store.list()).map((e) => e.version)).toEqual(['1.0.1'])
    await store.remove(ext.id)
    expect(await store.list()).toEqual([])
  })
})

describe('registry', () => {
  const bytes = starter()
  const hash = bytesToHex(sha256(bytes))
  const meta = {
    namespace: 'mindify',
    name: 'astra-starter',
    version: '1.0.0',
    displayName: 'Astra Starter',
    files: {
      download: 'https://cdn.example/mindify.astra-starter-1.0.0.vsix',
      sha256: 'https://cdn.example/mindify.astra-starter-1.0.0.sha256',
      icon: 'javascript:alert(1)',
    },
  }
  const fake =
    (over: Record<string, () => Response> = {}): typeof fetch =>
    async (input) => {
      const url = String(input)
      calls.push(url)
      if (over[url]) return over[url]!()
      if (url.includes('/api/-/search')) return Response.json({ extensions: [meta, { name: 'broken' }] })
      if (url.endsWith('/api/mindify/astra-starter')) return Response.json(meta)
      if (url.endsWith('.vsix')) return new Response(bytes.slice().buffer as ArrayBuffer)
      if (url.endsWith('.sha256')) return new Response(`${hash}  mindify.astra-starter-1.0.0.vsix\n`)
      return new Response('', { status: 404 })
    }
  let calls: string[] = []

  it('searches and reads only well-formed entries, with https links only', async () => {
    calls = []
    const r = new OpenVsxRegistry('https://open-vsx.org/', fake())
    const found = await r.search({ query: 'starter', category: 'Themes' })
    expect(found.map((e) => e.id)).toEqual(['mindify.astra-starter'])
    expect(found[0]!.iconUrl).toBeNull()
    expect(calls[0]).toContain('https://open-vsx.org/api/-/search?query=starter')
    expect(calls[0]).toContain('category=Themes')
  })

  it('downloads and checks the published checksum', async () => {
    const r = new OpenVsxRegistry(undefined, fake())
    const ext = await r.get('mindify.astra-starter')
    const got = await r.download(ext)
    expect(readExtension(got, { kind: 'registry', registry: r.url }).id).toBe('mindify.astra-starter')
    const tampered = new OpenVsxRegistry(
      undefined,
      fake({ [meta.files.download]: () => new Response('PK nope') }),
    )
    await expect(tampered.download(ext)).rejects.toThrow(/does not match the registry’s checksum/)
  })

  it('refuses addresses and ids it should not use', async () => {
    expect(normalizeRegistryUrl('http://evil.example')).toBeNull()
    expect(normalizeRegistryUrl('https://u:p@x.example')).toBeNull()
    expect(normalizeRegistryUrl('http://localhost:3000/')).toBe('http://localhost:3000')
    expect(parseExtensionId('a.b')).toEqual({ namespace: 'a', name: 'b' })
    expect(parseExtensionId('a/b')).toBeNull()
    await expect(new OpenVsxRegistry(undefined, fake()).get('../x')).rejects.toThrow(/not an extension id/)
    const offline: typeof fetch = async () => {
      throw new TypeError('offline')
    }
    await expect(new OpenVsxRegistry(undefined, offline).search({ query: 'x' })).rejects.toThrow(
      /Could not reach/,
    )
  })
})
