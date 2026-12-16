/**
 * Astra Extension Protocol, version 1 (docs/EXTENSIONS.md). An extension is a VS Code extension package (VSIX);
 * Astra reads its declarative contributions (color themes, file icon themes) and converts them, once, at
 * install, into the records below. Nothing in a package is ever run.
 */

/** The protocol version this client speaks; `engines.astra` must allow it. */
export const EXTENSION_PROTOCOL_VERSION = 1

/** The format marker of a stored record, so a newer record is recognised and refused. */
export const EXTENSION_RECORD_FORMAT = 'astra.extension'
export const EXTENSION_RECORD_VERSION = 1

/**
 * Design tokens an extension theme may set. The rest (brand, window controls, data markings, scrim) carry
 * meaning that does not change with a theme.
 */
export const THEMEABLE_TOKENS = [
  'surface',
  'surface-alt',
  'surface-raised',
  'surface-overlay',
  'surface-sunken',
  'line-subtle',
  'line',
  'line-strong',
  'ink',
  'ink-muted',
  'invert',
  'on-invert',
  'signal',
  'signal-soft',
  'focus',
  'success',
  'success-soft',
  'warning',
  'warning-soft',
  'danger',
  'danger-soft',
  'selection',
  'selection-inactive',
  'selection-match',
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
] as const
export type ThemeToken = (typeof THEMEABLE_TOKENS)[number]

/**
 * The syntax slots the code editor colours, each with the TextMate scopes that stand for it, most specific
 * first. A theme's `tokenColors` are matched against these scopes the way VS Code matches them.
 */
export const SYNTAX_SLOTS = {
  keyword: ['keyword.control', 'keyword', 'storage.type', 'storage.modifier'],
  operator: ['keyword.operator'],
  string: ['string.quoted.double', 'string'],
  number: ['constant.numeric'],
  constant: ['constant.language', 'constant'],
  regexp: ['string.regexp'],
  escape: ['constant.character.escape'],
  comment: ['comment.line.double-slash', 'comment.line', 'comment'],
  type: ['entity.name.type', 'support.type', 'entity.name.class', 'support.class'],
  namespace: ['entity.name.namespace', 'entity.name.type.module'],
  function: ['entity.name.function', 'support.function', 'meta.function-call'],
  property: [
    'variable.other.property',
    'variable.other.object.property',
    'support.type.property-name',
    'meta.object-literal.key',
  ],
  attribute: ['entity.other.attribute-name'],
  tag: ['entity.name.tag'],
  variable: ['variable.other.readwrite', 'variable.other', 'variable'],
  punctuation: ['punctuation.separator', 'punctuation'],
  meta: ['meta.decorator', 'entity.name.function.decorator', 'storage.type.annotation'],
  heading: ['markup.heading', 'entity.name.section'],
  link: ['markup.underline.link', 'string.other.link'],
  emphasis: ['markup.italic'],
  strong: ['markup.bold'],
  inserted: ['markup.inserted'],
  deleted: ['markup.deleted'],
  invalid: ['invalid.illegal', 'invalid'],
} as const satisfies Record<string, readonly string[]>
export type SyntaxSlot = keyof typeof SYNTAX_SLOTS

/** How one syntax slot is drawn; null leaves that property to the default look. */
export interface SyntaxStyle {
  color: string | null
  italic: boolean | null
  bold: boolean | null
  underline: boolean | null
}

/** A color theme, converted: drawn as a variant of the dark or the light theme. */
export interface ColorTheme {
  /** The variant id (`ext-…`): `data-variant` on the document while it is chosen. */
  id: string
  label: string
  theme: 'dark' | 'light'
  highContrast: boolean
  tokens: Partial<Record<ThemeToken, string>>
  syntax: Partial<Record<SyntaxSlot, SyntaxStyle>>
  /** Readable notes from the conversion (contrast, parts left out). */
  warnings: string[]
}

/** Where a file icon theme looks a name up; every value is an icon definition id. */
export interface IconMaps {
  file: string | null
  folder: string | null
  folderExpanded: string | null
  fileExtensions: Record<string, string>
  fileNames: Record<string, string>
  folderNames: Record<string, string>
  folderNamesExpanded: Record<string, string>
  languageIds: Record<string, string>
}

/** A file icon theme, converted: every icon is a `data:` URL drawn as an image, never as markup. */
export interface IconTheme {
  /** `<extension id>/<icon theme id>`. */
  id: string
  label: string
  /** Icon definition id → `data:image/svg+xml` or `data:image/png` URL. */
  icons: Record<string, string>
  maps: IconMaps
  /** What changes on the light theme (VS Code's `light` section). */
  light: Partial<IconMaps> | null
  warnings: string[]
}

export type ExtensionSource =
  | { kind: 'registry'; registry: string }
  /** A `.vsix` file the person picked. */
  | { kind: 'file'; fileName: string }

/** An installed extension as this device keeps it. */
export interface InstalledExtension {
  format: typeof EXTENSION_RECORD_FORMAT
  formatVersion: typeof EXTENSION_RECORD_VERSION
  /** `publisher.name`, lower case: the same id as VS Code and Open VSX. */
  id: string
  publisher: string
  name: string
  displayName: string
  description: string
  version: string
  source: ExtensionSource
  /** SHA-256 of the package, hex. */
  sha256: string
  installedAt: string
  colorThemes: ColorTheme[]
  iconThemes: IconTheme[]
  /** What the package contributes that Astra does not apply, in words. */
  skipped: string[]
}

export class ExtensionError extends Error {
  override name = 'ExtensionError'
}
