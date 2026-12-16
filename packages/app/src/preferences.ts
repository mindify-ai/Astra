// Per-device preferences: kept in localStorage, exported and imported as JSON from Settings.

import { isExtensionVariant } from '@astra/client'
import { type DarkVariantId, type LightVariantId, themeVariants } from '@astra/tokens'
import { defaultTools, parseTools, type ToolSet } from './tools'

export type Side = 'left' | 'right'

/** Where the workbench's panes sit around the code editor; kept per device. */
export interface WorkbenchLayout {
  chat: { open: boolean; side: Side }
  browser: { open: boolean; side: Side }
  /** The terminal dock's edge (every screen). */
  terminal: 'bottom' | 'right'
}

export const defaultLayout: WorkbenchLayout = {
  chat: { open: true, side: 'left' },
  browser: { open: false, side: 'right' },
  terminal: 'bottom',
}

export type Theme = 'dark' | 'light' | 'system'

export type { DarkVariantId, LightVariantId }

/** A color theme from an installed extension (docs/EXTENSIONS.md): `ext-` and a slug. */
export type ExtensionVariantId = `ext-${string}`

/** Which variant each theme draws in; `system` switches between the two. */
export interface ThemeVariants {
  dark: DarkVariantId | ExtensionVariantId
  light: LightVariantId | ExtensionVariantId
}

const variantIds = (theme: 'dark' | 'light'): string[] =>
  themeVariants.filter((v) => v.theme === theme).map((v) => v.id)

/** The first variant of each theme is the house look. */
export const defaultThemeVariants: ThemeVariants = {
  dark: variantIds('dark')[0] as DarkVariantId,
  light: variantIds('light')[0] as LightVariantId,
}

/**
 * Variants from untrusted JSON; an unknown one takes the default. An extension's variant is kept by its id even
 * before the extension is installed on this device: until it is, the theme draws in its house look.
 */
export function parseThemeVariants(raw: unknown): ThemeVariants {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { dark?: unknown; light?: unknown }
  const ok = (v: unknown, theme: 'dark' | 'light') =>
    typeof v === 'string' && (variantIds(theme).includes(v) || isExtensionVariant(v))
  return {
    dark: (ok(r.dark, 'dark') ? r.dark : defaultThemeVariants.dark) as ThemeVariants['dark'],
    light: (ok(r.light, 'light') ? r.light : defaultThemeVariants.light) as ThemeVariants['light'],
  }
}

/** An installed icon theme's id (`publisher.name/theme`), or null for Astra's own icons. */
export function parseIconTheme(raw: unknown): string | null {
  return typeof raw === 'string' && /^[a-z0-9][a-z0-9-_]*\.[a-z0-9][a-z0-9-_]*\/[^\s/]{1,100}$/.test(raw)
    ? raw
    : null
}

/** What Settings exports: everything this device remembers about how the app looks and behaves. */
export interface Preferences {
  theme: Theme
  /** The variant of the dark and of the light theme. */
  themeVariants: ThemeVariants
  /** The file icon theme from an installed extension, or null for Astra's own icons. */
  iconTheme: string | null
  layout: WorkbenchLayout
  browserIsolated: boolean
  /** Which optional tools are on (Settings, "Features"). */
  tools: ToolSet
}

export const defaultPreferences: Preferences = {
  theme: 'dark',
  themeVariants: defaultThemeVariants,
  iconTheme: null,
  layout: defaultLayout,
  browserIsolated: false,
  tools: defaultTools,
}

/** The format marker in an exported file, so an unrelated JSON file is refused. */
export const PREFERENCES_FORMAT = 'astra.preferences'
export const PREFERENCES_VERSION = 1

export const readStored = (k: string): string | null => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}

export const writeStored = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v)
  } catch {
    /* storage unavailable: preference lives for this session only */
  }
}

const side = (v: unknown, d: Side): Side => (v === 'left' || v === 'right' ? v : d)

/** A layout from untrusted JSON; anything missing or malformed takes the default. */
export function parseLayout(raw: unknown): WorkbenchLayout {
  if (!raw || typeof raw !== 'object') return defaultLayout
  const r = raw as {
    chat?: { open?: unknown; side?: unknown }
    browser?: { open?: unknown; side?: unknown }
    terminal?: unknown
  }
  return {
    chat: { open: r.chat?.open !== false, side: side(r.chat?.side, defaultLayout.chat.side) },
    browser: { open: r.browser?.open === true, side: side(r.browser?.side, defaultLayout.browser.side) },
    terminal: r.terminal === 'right' ? 'right' : 'bottom',
  }
}

export const parseTheme = (v: unknown): Theme => (v === 'light' || v === 'system' ? v : 'dark')

export function readLayout(): WorkbenchLayout {
  try {
    return parseLayout(JSON.parse(readStored('astra.layout') ?? 'null'))
  } catch {
    return defaultLayout
  }
}

export function readTheme(): Theme {
  return parseTheme(readStored('astra.theme'))
}

export function readThemeVariants(): ThemeVariants {
  try {
    return parseThemeVariants(JSON.parse(readStored('astra.themeVariants') ?? 'null'))
  } catch {
    return defaultThemeVariants
  }
}

export function readIconTheme(): string | null {
  return parseIconTheme(readStored('astra.iconTheme'))
}

export function readTools(): ToolSet {
  try {
    return parseTools(JSON.parse(readStored('astra.tools') ?? 'null'))
  } catch {
    return defaultTools
  }
}

/** The JSON Settings exports. */
export function exportPreferences(p: Preferences): string {
  return JSON.stringify(
    {
      format: PREFERENCES_FORMAT,
      version: PREFERENCES_VERSION,
      theme: p.theme,
      themeVariants: p.themeVariants,
      iconTheme: p.iconTheme,
      layout: p.layout,
      browserIsolated: p.browserIsolated,
      tools: p.tools,
    },
    null,
    2,
  )
}

/** Reads an exported file; throws with a sentence to show when it isn't one. */
export function importPreferences(text: string): Preferences {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('This is not valid JSON.')
  }
  if (!raw || typeof raw !== 'object' || (raw as { format?: unknown }).format !== PREFERENCES_FORMAT)
    throw new Error('This is not an Astra preferences file.')
  const r = raw as {
    version?: unknown
    theme?: unknown
    themeVariants?: unknown
    iconTheme?: unknown
    layout?: unknown
    browserIsolated?: unknown
    tools?: unknown
  }
  if (typeof r.version !== 'number' || r.version > PREFERENCES_VERSION)
    throw new Error('This file comes from a newer version of Astra.')
  return {
    theme: parseTheme(r.theme),
    // Files exported before themes had variants have none: the house look.
    themeVariants: parseThemeVariants(r.themeVariants),
    iconTheme: parseIconTheme(r.iconTheme),
    layout: parseLayout(r.layout),
    browserIsolated: r.browserIsolated === true,
    // Files exported before tools could be turned off have none: everything stays on.
    tools: parseTools(r.tools),
  }
}

/** The theme to draw: `system` follows the OS. */
export function resolveTheme(theme: Theme): 'dark' | 'light' {
  if (theme !== 'system') return theme
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark'
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}
