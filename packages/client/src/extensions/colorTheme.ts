/**
 * VS Code color themes → Astra theme variants. A theme's workbench `colors` map onto Astra's design tokens
 * (table in docs/EXTENSIONS.md), its `tokenColors` onto the code editor's syntax slots, and an optional `astra`
 * section in the theme file sets tokens and slots exactly. What a theme leaves out comes from the dark or light
 * house theme it is drawn over.
 */

import { themeVariants } from '@astra/tokens'
import { composite, contrast, isOpaque, mix, normalizeHex } from './color'
import { parseJsonc } from './jsonc'
import {
  type ColorTheme,
  ExtensionError,
  SYNTAX_SLOTS,
  type SyntaxSlot,
  type SyntaxStyle,
  THEMEABLE_TOKENS,
  type ThemeToken,
} from './types'
import { type ExtensionPackage, readText, resolvePath } from './vsix'

/** A theme file as VS Code reads it, `include`s merged. */
export interface RawColorTheme {
  colors: Record<string, string>
  tokenColors: TokenColorRule[]
  astra: { tokens?: Record<string, unknown>; syntax?: Record<string, unknown> } | null
  warnings: string[]
}

export interface TokenColorRule {
  scope?: string | string[]
  settings?: { foreground?: string; fontStyle?: string }
}

const MAX_INCLUDE_DEPTH = 8

/** Reads a theme file and the files it `include`s, as VS Code does: the including file wins. */
export function loadColorTheme(pkg: ExtensionPackage, path: string, depth = 0): RawColorTheme {
  if (depth > MAX_INCLUDE_DEPTH)
    throw new ExtensionError(`Theme includes go deeper than ${MAX_INCLUDE_DEPTH}.`)
  const text = readText(pkg, path)
  if (text === null) throw new ExtensionError(`The theme file ${path} is missing from the package.`)
  let json: Record<string, unknown>
  try {
    json = parseJsonc(text) as Record<string, unknown>
  } catch {
    throw new ExtensionError(`The theme file ${path} is not valid JSON.`)
  }
  if (!json || typeof json !== 'object')
    throw new ExtensionError(`The theme file ${path} is not a JSON object.`)
  const base: RawColorTheme = { colors: {}, tokenColors: [], astra: null, warnings: [] }
  if (typeof json.include === 'string') {
    const inc = resolvePath(path, json.include)
    if (!inc) throw new ExtensionError(`The theme file ${path} includes a file outside the extension.`)
    Object.assign(base, loadColorTheme(pkg, inc, depth + 1))
  }
  const colors = { ...base.colors }
  if (json.colors && typeof json.colors === 'object') {
    for (const [k, v] of Object.entries(json.colors)) if (typeof v === 'string') colors[k] = v
  }
  const warnings = [...base.warnings]
  let tokenColors = base.tokenColors
  if (Array.isArray(json.tokenColors))
    tokenColors = [...tokenColors, ...(json.tokenColors as TokenColorRule[])]
  else if (typeof json.tokenColors === 'string')
    warnings.push('Its syntax colours are in a TextMate .tmTheme file, which Astra does not read yet.')
  const astra =
    json.astra && typeof json.astra === 'object' ? (json.astra as RawColorTheme['astra']) : base.astra
  return { colors, tokenColors, astra, warnings }
}

// ── Workbench colours → tokens ─────────────────────────────────────────────

/** For each token, the VS Code colour ids that stand for it, first present wins. */
const TOKEN_SOURCES: Partial<Record<ThemeToken, string[]>> = {
  'surface-sunken': ['editor.background'],
  surface: ['sideBar.background', 'editor.background'],
  'surface-alt': [
    'activityBar.background',
    'titleBar.activeBackground',
    'sideBarSectionHeader.background',
    'sideBar.background',
  ],
  'surface-raised': ['editorWidget.background', 'input.background', 'dropdown.background'],
  'surface-overlay': ['menu.background', 'quickInput.background', 'editorWidget.background'],
  'line-subtle': ['editorIndentGuide.background1', 'editorIndentGuide.background', 'tree.indentGuidesStroke'],
  line: ['sideBar.border', 'editorGroup.border', 'panel.border', 'contrastBorder'],
  'line-strong': ['input.border', 'dropdown.border', 'checkbox.border', 'contrastBorder'],
  ink: ['editor.foreground', 'foreground'],
  'ink-muted': ['descriptionForeground', 'editorLineNumber.activeForeground'],
  invert: ['button.background'],
  'on-invert': ['button.foreground'],
  success: ['gitDecoration.addedResourceForeground', 'terminal.ansiGreen'],
  warning: ['editorWarning.foreground', 'list.warningForeground', 'terminal.ansiYellow'],
  danger: ['errorForeground', 'editorError.foreground', 'terminal.ansiRed'],
  selection: ['editor.selectionBackground'],
  'selection-inactive': ['editor.inactiveSelectionBackground'],
  'selection-match': ['editor.selectionHighlightBackground', 'editor.findMatchHighlightBackground'],
}

/** Tokens drawn over a ground: a translucent value is laid over it so the token stays opaque. */
const OPAQUE_TOKENS = new Set<ThemeToken>(THEMEABLE_TOKENS.filter((t) => !t.startsWith('selection')))
const SURFACES = ['surface', 'surface-alt', 'surface-raised', 'surface-overlay', 'surface-sunken'] as const
const TEXT = ['ink', 'ink-muted', 'signal', 'success', 'warning', 'danger'] as const
const TONES = [
  ['signal', 'signal-soft'],
  ['success', 'success-soft'],
  ['warning', 'warning-soft'],
  ['danger', 'danger-soft'],
] as const

type Tokens = Record<ThemeToken, string>

/** The house theme an extension theme is drawn over: its first (default) variant. */
function houseTokens(theme: 'dark' | 'light'): Tokens {
  const v = themeVariants.find((x) => x.theme === theme)
  const colors = (v?.colors ?? {}) as Record<string, string>
  return Object.fromEntries(THEMEABLE_TOKENS.map((t) => [t, colors[t] as string])) as Tokens
}

/** The workbench colours a theme gives, as tokens, over the house theme; then what follows from them. */
function mapTokens(colors: Record<string, string>, theme: 'dark' | 'light'): Tokens {
  const pick = (ids: string[]) => {
    for (const id of ids) {
      const v = normalizeHex(colors[id])
      if (v) return v
    }
    return null
  }
  const house = houseTokens(theme)
  const given: Partial<Tokens> = {}
  // Translucent colours are seen over the editor's ground.
  const ground = pick(['editor.background'])
  const groundOpaque = ground && isOpaque(ground) ? ground : house['surface-sunken']
  for (const [token, ids] of Object.entries(TOKEN_SOURCES) as [ThemeToken, string[]][]) {
    const v = pick(ids)
    if (v) given[token] = OPAQUE_TOKENS.has(token) && !isOpaque(v) ? composite(v, groundOpaque) : v
  }
  const t: Tokens = { ...house, ...given }
  // A theme that sets its grounds and text but not the steps between gets them from those two.
  if (given.surface || given.ink) {
    const { surface, ink } = t
    if (!given['surface-alt']) t['surface-alt'] = mix(surface, ink, 0.03)
    if (!given['surface-raised']) t['surface-raised'] = mix(surface, ink, 0.05)
    if (!given['surface-overlay']) t['surface-overlay'] = mix(surface, ink, 0.07)
    if (!given['surface-sunken']) t['surface-sunken'] = surface
    if (!given['ink-muted']) t['ink-muted'] = mix(ink, surface, 0.3)
    if (!given['line-strong']) t['line-strong'] = mix(surface, ink, 0.45)
    t['chart-1'] = ink
  }
  // Hairlines are quiet in Astra: an accent border (Dracula's purple) would rule every section.
  if (!given.line || contrast(given.line, t.surface) > 2.2) t.line = mix(t.surface, t.ink, 0.15)
  if (!given['line-subtle'] || contrast(given['line-subtle'], t.surface) > 1.8)
    t['line-subtle'] = mix(t.surface, t.ink, 0.08)
  for (const [tone, soft] of TONES) t[soft] = mix(t.surface, t[tone], 0.14)
  t.focus = t.signal
  t['chart-4'] = t['line-strong']
  return t
}

/**
 * The contrast rules the token build checks for Astra's own variants (packages/tokens/scripts/build.mjs),
 * kept by moving a failing colour toward black or white. Returns how many colours moved.
 */
function keepContrast(t: Tokens, theme: 'dark' | 'light'): number {
  const extreme = theme === 'dark' ? '#FFFFFF' : '#000000'
  let moved = 0
  const worst = (fg: string) => Math.min(...SURFACES.map((s) => contrast(fg, t[s])))
  const lift = (token: ThemeToken, min: number, on: () => number) => {
    if (on() >= min) return
    const from = t[token]
    for (let a = 0.05; a <= 1.0001 && on() < min; a += 0.05) t[token] = mix(from, extreme, Math.min(a, 1))
    moved++
  }
  for (const text of TEXT) lift(text, 4.5, () => worst(t[text]))
  lift('line-strong', 3, () => worst(t['line-strong']))
  for (const [tone, soft] of TONES) {
    for (let a = 0.14; contrast(t[tone], t[soft]) < 4.5 && a > 0; a -= 0.02)
      t[soft] = mix(t.surface, t[tone], a)
    if (contrast(t[tone], t[soft]) < 4.5) t[soft] = t.surface
  }
  if (contrast(t['on-invert'], t.invert) < 4.5) {
    const better = contrast(t.ink, t.invert) >= contrast(t.surface, t.invert) ? t.ink : t.surface
    if (contrast(better, t.invert) >= 4.5) t['on-invert'] = better
    else {
      t.invert = t.ink
      t['on-invert'] = t.surface
    }
    moved++
  }
  t.focus = t.signal
  t['chart-4'] = t['line-strong']
  return moved
}

// ── tokenColors → syntax slots ─────────────────────────────────────────────

interface Selector {
  scope: string
  depth: number
  order: number
  foreground: string | null
  fontStyle: string | null
}

function selectors(rules: TokenColorRule[]): Selector[] {
  const out: Selector[] = []
  rules.forEach((rule, order) => {
    if (!rule || typeof rule !== 'object' || !rule.settings) return
    const foreground = normalizeHex(rule.settings.foreground)
    const fontStyle = typeof rule.settings.fontStyle === 'string' ? rule.settings.fontStyle : null
    if (!foreground && fontStyle === null) return
    const scopes = Array.isArray(rule.scope)
      ? rule.scope
      : typeof rule.scope === 'string'
        ? rule.scope.split(',')
        : []
    for (const raw of scopes) {
      if (typeof raw !== 'string') continue
      const scope = raw.trim()
      // Only plain scopes: descendant selectors ("meta.embedded string") and exclusions apply in a context the
      // editor's parser does not have, so they would colour the wrong text.
      if (!/^[A-Za-z0-9_+][A-Za-z0-9_+.-]*$/.test(scope)) continue
      out.push({ scope, depth: scope.split('.').length, order, foreground, fontStyle })
    }
  })
  return out
}

/** The rule that styles `probe` for one property: the deepest matching scope, then the later rule. */
function best(sels: Selector[], probe: string, prop: 'foreground' | 'fontStyle'): Selector | null {
  let found: Selector | null = null
  for (const s of sels) {
    if (s[prop] === null) continue
    if (probe !== s.scope && !probe.startsWith(`${s.scope}.`)) continue
    if (!found || s.depth > found.depth || (s.depth === found.depth && s.order > found.order)) found = s
  }
  return found
}

function fontFlags(style: string): Pick<SyntaxStyle, 'italic' | 'bold' | 'underline'> {
  const words = style.split(/\s+/)
  return {
    italic: words.includes('italic'),
    bold: words.includes('bold'),
    underline: words.includes('underline'),
  }
}

function mapSyntax(rules: TokenColorRule[]): Partial<Record<SyntaxSlot, SyntaxStyle>> {
  const sels = selectors(rules)
  const out: Partial<Record<SyntaxSlot, SyntaxStyle>> = {}
  for (const [slot, probes] of Object.entries(SYNTAX_SLOTS) as [SyntaxSlot, readonly string[]][]) {
    let color: string | null = null
    let font: Selector | null = null
    for (const p of probes) {
      color ??= best(sels, p, 'foreground')?.foreground ?? null
      font ??= best(sels, p, 'fontStyle')
      if (color && font) break
    }
    const flags =
      font?.fontStyle != null ? fontFlags(font.fontStyle) : { italic: null, bold: null, underline: null }
    if (color || font) out[slot] = { color, ...flags }
  }
  return out
}

// ── The `astra` section: exact values ──────────────────────────────────────

function exactTokens(raw: Record<string, unknown> | undefined, warnings: string[]) {
  const out: Partial<Record<ThemeToken, string>> = {}
  for (const [k, v] of Object.entries(raw ?? {})) {
    const hex = normalizeHex(v)
    if ((THEMEABLE_TOKENS as readonly string[]).includes(k) && hex) out[k as ThemeToken] = hex
    else warnings.push(`astra.tokens.${k} was left out: not a themeable token with a hex colour.`)
  }
  return out
}

function exactSyntax(raw: Record<string, unknown> | undefined, warnings: string[]) {
  const out: Partial<Record<SyntaxSlot, SyntaxStyle>> = {}
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (!(k in SYNTAX_SLOTS) || !v || typeof v !== 'object') {
      warnings.push(`astra.syntax.${k} was left out: not a syntax slot.`)
      continue
    }
    const r = v as { foreground?: unknown; fontStyle?: unknown }
    out[k as SyntaxSlot] = {
      color: normalizeHex(r.foreground),
      ...(typeof r.fontStyle === 'string'
        ? fontFlags(r.fontStyle)
        : { italic: null, bold: null, underline: null }),
    }
  }
  return out
}

// ── Conversion ─────────────────────────────────────────────────────────────

export type UiTheme = 'vs' | 'vs-dark' | 'hc-black' | 'hc-light'

export function convertColorTheme(
  raw: RawColorTheme,
  meta: { id: string; label: string; uiTheme: UiTheme },
): ColorTheme {
  const warnings = [...raw.warnings]
  const theme = meta.uiTheme === 'vs' || meta.uiTheme === 'hc-light' ? 'light' : 'dark'
  const exact = exactTokens(raw.astra?.tokens, warnings)
  const tokens: Tokens = { ...mapTokens(raw.colors, theme), ...exact }
  // Tints follow their tone unless the theme set them too.
  for (const [tone, soft] of TONES)
    if (exact[tone] && !exact[soft]) tokens[soft] = mix(tokens.surface, tokens[tone], 0.14)
  const moved = keepContrast(tokens, theme)
  if (moved)
    warnings.push(
      `${moved === 1 ? 'One colour was' : `${moved} colours were`} adjusted to keep text readable (4.5:1).`,
    )
  const syntax = { ...mapSyntax(raw.tokenColors), ...exactSyntax(raw.astra?.syntax, warnings) }
  return {
    id: meta.id,
    label: meta.label,
    theme,
    highContrast: meta.uiTheme.startsWith('hc-'),
    tokens,
    syntax,
    warnings,
  }
}

// ── Style sheet ────────────────────────────────────────────────────────────

/** A variant id: `ext-` and lower-case letters, digits and hyphens only, so it is safe in a selector. */
export function variantId(extensionId: string, label: string): string {
  const slug = `${extensionId}-${label}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return `ext-${slug || 'theme'}`
}

export const isExtensionVariant = (id: string) => /^ext-[a-z0-9-]{1,80}$/.test(id)

const fontStyleValue = (b: boolean | null) => (b === null ? null : b ? 'italic' : 'normal')
const fontWeightValue = (b: boolean | null) => (b === null ? null : b ? '600' : '400')
const decorationValue = (b: boolean | null) => (b === null ? null : b ? 'underline' : 'none')

/**
 * The CSS for converted themes: one rule per theme, scoped like the built-in variants
 * (`[data-theme][data-variant]`), setting tokens and the editor's `--syntax-*` variables. Every value written
 * here was validated as a hex colour or is a fixed keyword.
 */
export function colorThemesCss(themes: readonly ColorTheme[]): string {
  return themes
    .filter((t) => isExtensionVariant(t.id))
    .map((t) => {
      const lines = [`  color-scheme: ${t.theme};`]
      for (const [k, v] of Object.entries(t.tokens)) {
        const hex = normalizeHex(v)
        if (hex && (THEMEABLE_TOKENS as readonly string[]).includes(k)) lines.push(`  --${k}: ${hex};`)
      }
      if (t.tokens.surface) {
        const ring = normalizeHex(t.tokens.surface)
        if (ring) lines.push(`  --focus-ring: 0 0 0 2px ${ring}, 0 0 0 4px var(--focus);`)
      }
      for (const [slot, s] of Object.entries(t.syntax) as [SyntaxSlot, SyntaxStyle][]) {
        if (!(slot in SYNTAX_SLOTS)) continue
        const color = normalizeHex(s.color)
        if (color) lines.push(`  --syntax-${slot}: ${color};`)
        const fs = fontStyleValue(s.italic)
        if (fs) lines.push(`  --syntax-${slot}-style: ${fs};`)
        const fw = fontWeightValue(s.bold)
        if (fw) lines.push(`  --syntax-${slot}-weight: ${fw};`)
        const td = decorationValue(s.underline)
        if (td) lines.push(`  --syntax-${slot}-decoration: ${td};`)
      }
      return `[data-theme='${t.theme}'][data-variant='${t.id}'] {\n${lines.join('\n')}\n}`
    })
    .join('\n\n')
}
