/**
 * VS Code file icon themes → Astra icon themes. Each icon definition with an `iconPath` (SVG or PNG) becomes a
 * `data:` URL the app draws with `<img>`, where an SVG can run no script and fetch nothing. Font glyph icons
 * (`fontCharacter`) are not read yet; a name whose icon is a glyph falls back to Astra's own icon.
 */

import { toBase64 } from '../base64'
import { parseJsonc } from './jsonc'
import { ExtensionError, type IconMaps, type IconTheme } from './types'
import { type ExtensionPackage, resolvePath } from './vsix'

const MAX_ICON_BYTES = 256 * 1024

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/** A lookup table from untrusted JSON: string values only, keys lower-cased as VS Code compares them. */
function table(raw: unknown, known: Set<string>): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw))
    if (typeof v === 'string' && known.has(v)) out[k.toLowerCase()] = v
  return out
}

function maps(raw: Record<string, unknown>, known: Set<string>): IconMaps {
  const id = (v: unknown) => {
    const s = str(v)
    return s && known.has(s) ? s : null
  }
  return {
    file: id(raw.file),
    folder: id(raw.folder),
    folderExpanded: id(raw.folderExpanded),
    fileExtensions: table(raw.fileExtensions, known),
    fileNames: table(raw.fileNames, known),
    folderNames: table(raw.folderNames, known),
    folderNamesExpanded: table(raw.folderNamesExpanded, known),
    languageIds: table(raw.languageIds, known),
  }
}

function partialMaps(raw: unknown, known: Set<string>): Partial<IconMaps> | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const full = maps(r, known)
  const out: Partial<IconMaps> = {}
  for (const k of Object.keys(full) as (keyof IconMaps)[]) if (k in r) Object.assign(out, { [k]: full[k] })
  return Object.keys(out).length ? out : null
}

export function loadIconTheme(
  pkg: ExtensionPackage,
  path: string,
  meta: { id: string; label: string },
): IconTheme {
  const bytes = pkg.files.get(path)
  if (!bytes) throw new ExtensionError(`The icon theme file ${path} is missing from the package.`)
  let json: Record<string, unknown>
  try {
    json = parseJsonc(new TextDecoder().decode(bytes)) as Record<string, unknown>
  } catch {
    throw new ExtensionError(`The icon theme file ${path} is not valid JSON.`)
  }
  if (!json || typeof json !== 'object')
    throw new ExtensionError(`The icon theme file ${path} is not a JSON object.`)
  const warnings: string[] = []
  const icons: Record<string, string> = {}
  let glyphs = 0
  let missing = 0
  const defs = json.iconDefinitions && typeof json.iconDefinitions === 'object' ? json.iconDefinitions : {}
  for (const [id, def] of Object.entries(defs as Record<string, unknown>)) {
    const iconPath = str((def as { iconPath?: unknown } | null)?.iconPath)
    if (!iconPath) {
      if ((def as { fontCharacter?: unknown } | null)?.fontCharacter) glyphs++
      continue
    }
    const at = resolvePath(path, iconPath)
    const data = at ? pkg.files.get(at) : undefined
    const type = at?.toLowerCase().endsWith('.svg')
      ? 'image/svg+xml'
      : at?.toLowerCase().endsWith('.png')
        ? 'image/png'
        : null
    if (!data || !type || data.length > MAX_ICON_BYTES) {
      missing++
      continue
    }
    icons[id] = `data:${type};base64,${toBase64(data)}`
  }
  if (glyphs)
    warnings.push(
      `${glyphs} icons are font glyphs, which Astra does not draw yet; those files keep Astra's icon.`,
    )
  if (missing) warnings.push(`${missing} icons are missing from the package or too large, and were left out.`)
  const known = new Set(Object.keys(icons))
  if (!known.size) throw new ExtensionError('This icon theme has no icons Astra can draw (SVG or PNG).')
  return {
    id: meta.id,
    label: meta.label,
    icons,
    maps: maps(json, known),
    light: partialMaps(json.light, known),
    warnings,
  }
}

// ── Resolution ─────────────────────────────────────────────────────────────

/**
 * VS Code's language ids for common file names, so an icon theme's `languageIds` apply: VS Code finds the
 * language from its language extensions; Astra uses this table.
 */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascriptreact',
  json: 'json',
  jsonc: 'jsonc',
  md: 'markdown',
  markdown: 'markdown',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  rs: 'rust',
  py: 'python',
  pyi: 'python',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  ps1: 'powershell',
  sql: 'sql',
  lua: 'lua',
  r: 'r',
  dart: 'dart',
  vue: 'vue',
  svelte: 'svelte',
  tex: 'latex',
  bib: 'bibtex',
  ipynb: 'jupyter',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  txt: 'plaintext',
}

const LANGUAGE_BY_NAME: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  'cmakelists.txt': 'cmake',
}

const pick = <K extends keyof IconMaps>(theme: IconTheme, light: boolean, key: K): IconMaps[K] => {
  const over = light ? theme.light?.[key] : undefined
  return (over ?? theme.maps[key]) as IconMaps[K]
}

const lookup = (theme: IconTheme, light: boolean, key: keyof IconMaps, k: string): string | null => {
  const over = light ? (theme.light?.[key] as Record<string, string> | undefined)?.[k] : undefined
  return over ?? (theme.maps[key] as Record<string, string>)[k] ?? null
}

/**
 * The icon for a file or folder, as VS Code chooses it: the exact name, then each compound extension from the
 * longest (`spec.ts` before `ts`), then the language, then the theme's default. Null: draw Astra's own icon.
 */
export function iconFor(
  theme: IconTheme,
  name: string,
  opts: { folder?: boolean; open?: boolean; light?: boolean } = {},
): string | null {
  const light = !!opts.light
  const lower = name.toLowerCase()
  let id: string | null = null
  if (opts.folder) {
    id = opts.open
      ? (lookup(theme, light, 'folderNamesExpanded', lower) ?? pick(theme, light, 'folderExpanded'))
      : null
    id ??= lookup(theme, light, 'folderNames', lower) ?? pick(theme, light, 'folder')
  } else {
    id = lookup(theme, light, 'fileNames', lower)
    if (!id) {
      const parts = lower.split('.')
      for (let i = 1; i < parts.length && !id; i++)
        id = lookup(theme, light, 'fileExtensions', parts.slice(i).join('.'))
    }
    if (!id) {
      const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : ''
      const lang = LANGUAGE_BY_NAME[lower] ?? LANGUAGE_BY_EXTENSION[ext]
      if (lang) id = lookup(theme, light, 'languageIds', lang)
    }
    id ??= pick(theme, light, 'file')
  }
  return id ? (theme.icons[id] ?? null) : null
}
