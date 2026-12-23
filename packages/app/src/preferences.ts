// Per-device preferences: kept in localStorage, exported and imported as JSON from Settings.

import { type DarkVariantId, type LightVariantId, themeVariants } from '@astra/tokens'
import { defaultSidebar, parseSidebar, type SidebarLayout } from './sidebar'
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

/** Which variant each theme draws in; `system` switches between the two. */
export interface ThemeVariants {
  dark: DarkVariantId
  light: LightVariantId
}

const variantIds = (theme: 'dark' | 'light'): string[] =>
  themeVariants.filter((v) => v.theme === theme).map((v) => v.id)

/** The first variant of each theme is the house look. */
export const defaultThemeVariants: ThemeVariants = {
  dark: variantIds('dark')[0] as DarkVariantId,
  light: variantIds('light')[0] as LightVariantId,
}

/** Variants from untrusted JSON; an unknown one takes the default. */
export function parseThemeVariants(raw: unknown): ThemeVariants {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { dark?: unknown; light?: unknown }
  return {
    dark: (typeof r.dark === 'string' && variantIds('dark').includes(r.dark)
      ? r.dark
      : defaultThemeVariants.dark) as DarkVariantId,
    light: (typeof r.light === 'string' && variantIds('light').includes(r.light)
      ? r.light
      : defaultThemeVariants.light) as LightVariantId,
  }
}

/** What Settings exports: everything this device remembers about how the app looks and behaves. */
export interface Preferences {
  theme: Theme
  /** The variant of the dark and of the light theme. */
  themeVariants: ThemeVariants
  layout: WorkbenchLayout
  browserIsolated: boolean
  /** Which optional tools are on (Settings, "Features"). */
  tools: ToolSet
  /**
   * Seat every role of a new mission on Claude Code (Settings, "Agents"). Null follows the default: on whenever
   * Claude Code is connected.
   */
  claudeCodeOnly: boolean | null
  /** How the sidebar is arranged (the sidebar's "Customize"). */
  sidebar: SidebarLayout
}

export const defaultPreferences: Preferences = {
  theme: 'dark',
  themeVariants: defaultThemeVariants,
  layout: defaultLayout,
  browserIsolated: false,
  tools: defaultTools,
  claudeCodeOnly: null,
  sidebar: defaultSidebar,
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

export function readTools(): ToolSet {
  try {
    return parseTools(JSON.parse(readStored('astra.tools') ?? 'null'))
  } catch {
    return defaultTools
  }
}

export const parseClaudeCodeOnly = (v: unknown): boolean | null =>
  v === true || v === 'on' ? true : v === false || v === 'off' ? false : null

export function readClaudeCodeOnly(): boolean | null {
  return parseClaudeCodeOnly(readStored('astra.claudeCodeOnly'))
}

export function readSidebar(): SidebarLayout {
  try {
    return parseSidebar(JSON.parse(readStored('astra.sidebar') ?? 'null'))
  } catch {
    return defaultSidebar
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
      layout: p.layout,
      browserIsolated: p.browserIsolated,
      tools: p.tools,
      claudeCodeOnly: p.claudeCodeOnly,
      sidebar: p.sidebar,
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
    layout?: unknown
    browserIsolated?: unknown
    tools?: unknown
    claudeCodeOnly?: unknown
    sidebar?: unknown
  }
  if (typeof r.version !== 'number' || r.version > PREFERENCES_VERSION)
    throw new Error('This file comes from a newer version of Astra.')
  return {
    theme: parseTheme(r.theme),
    // Files exported before themes had variants have none: the house look.
    themeVariants: parseThemeVariants(r.themeVariants),
    layout: parseLayout(r.layout),
    browserIsolated: r.browserIsolated === true,
    // Files exported before tools could be turned off have none: everything stays on.
    tools: parseTools(r.tools),
    // Files exported before this preference have none: the default.
    claudeCodeOnly: parseClaudeCodeOnly(r.claudeCodeOnly),
    // Files exported before the sidebar could be arranged have none: the default.
    sidebar: parseSidebar(r.sidebar),
  }
}

/** The theme to draw: `system` follows the OS. */
export function resolveTheme(theme: Theme): 'dark' | 'light' {
  if (theme !== 'system') return theme
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark'
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}
