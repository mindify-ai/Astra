import type { SyntaxSlot } from '@astra/client'
import { cx } from '@astra/ui'
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { css } from '@codemirror/lang-css'
import { go } from '@codemirror/lang-go'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import { yaml } from '@codemirror/lang-yaml'
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting,
} from '@codemirror/language'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import {
  getChunks,
  getOriginalDoc,
  goToNextChunk,
  goToPreviousChunk,
  unifiedMergeView,
} from '@codemirror/merge'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { useEffect, useRef, useState } from 'react'
import { latex } from './latexLanguage'

// ── Languages ──────────────────────────────────────────────────────────────

export interface LanguageInfo {
  label: string
  /** The language's editor support; `path` is the file, for support that knows about the document. */
  extension: (path: string) => Extension
}

const plain: LanguageInfo = { label: 'Plain text', extension: () => [] }
const ts: LanguageInfo = { label: 'TypeScript', extension: () => javascript({ typescript: true }) }
const tsx: LanguageInfo = {
  label: 'TypeScript JSX',
  extension: () => javascript({ typescript: true, jsx: true }),
}
const js: LanguageInfo = { label: 'JavaScript', extension: () => javascript() }
const jsx: LanguageInfo = { label: 'JavaScript JSX', extension: () => javascript({ jsx: true }) }
const jsonLang: LanguageInfo = { label: 'JSON', extension: () => json() }
const cssLang: LanguageInfo = { label: 'CSS', extension: () => css() }
const htmlLang: LanguageInfo = { label: 'HTML', extension: () => html() }
const md: LanguageInfo = { label: 'Markdown', extension: () => markdown() }
const rs: LanguageInfo = { label: 'Rust', extension: () => rust() }
const py: LanguageInfo = { label: 'Python', extension: () => python() }
const yml: LanguageInfo = { label: 'YAML', extension: () => yaml() }
const golang: LanguageInfo = { label: 'Go', extension: () => go() }
const sh: LanguageInfo = { label: 'Shell', extension: () => StreamLanguage.define(shell) }
const tomlLang: LanguageInfo = { label: 'TOML', extension: () => StreamLanguage.define(toml) }
const tex: LanguageInfo = { label: 'LaTeX', extension: (path) => latex(path) }
const bib: LanguageInfo = { label: 'BibTeX', extension: () => [] }
const docker: LanguageInfo = { label: 'Dockerfile', extension: () => StreamLanguage.define(dockerFile) }

const byExtension: Record<string, LanguageInfo> = {
  ts,
  mts: ts,
  cts: ts,
  tsx,
  js,
  mjs: js,
  cjs: js,
  jsx,
  json: jsonLang,
  jsonc: jsonLang,
  json5: jsonLang,
  ipynb: jsonLang,
  css: cssLang,
  scss: cssLang,
  less: cssLang,
  html: htmlLang,
  htm: htmlLang,
  svg: htmlLang,
  xml: htmlLang,
  vue: htmlLang,
  md,
  markdown: md,
  mdx: md,
  rs,
  py,
  pyi: py,
  yaml: yml,
  yml,
  go: golang,
  sh,
  bash: sh,
  zsh: sh,
  fish: sh,
  toml: tomlLang,
  tex,
  ltx: tex,
  latex: tex,
  sty: tex,
  cls: tex,
  bib,
}

const byName: Record<string, LanguageInfo> = {
  dockerfile: docker,
  '.bashrc': sh,
  '.zshrc': sh,
  '.profile': sh,
  '.env': sh,
  'cargo.lock': tomlLang,
}

/** The language of a file, from its name. */
export function languageFor(path: string): LanguageInfo {
  const name = (path.split('/').pop() ?? path).toLowerCase()
  if (byName[name]) return byName[name]
  if (name.startsWith('dockerfile')) return docker
  if (name.startsWith('.env')) return sh
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  return byExtension[ext] ?? plain
}

// ── Look ───────────────────────────────────────────────────────────────────

/**
 * One syntax slot's look: the design token by default, or the installed color theme's `--syntax-*` variables
 * when one is chosen (docs/EXTENSIONS.md). Font style, weight and decoration fall back to the default look too.
 */
const slot = (
  name: SyntaxSlot,
  token: string,
  look: { fontStyle?: string; fontWeight?: string; textDecoration?: string } = {},
) => ({
  color: `var(--syntax-${name}, var(--${token}))`,
  fontStyle: `var(--syntax-${name}-style, ${look.fontStyle ?? 'inherit'})`,
  fontWeight: `var(--syntax-${name}-weight, ${look.fontWeight ?? 'inherit'})`,
  textDecoration: `var(--syntax-${name}-decoration, ${look.textDecoration ?? 'none'})`,
})

/** Syntax colours from the design tokens, so they follow the light and dark themes and extension themes. */
export const astraHighlight = HighlightStyle.define([
  {
    tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword],
    ...slot('keyword', 'chart-3'),
  },
  { tag: [t.string, t.special(t.string), t.character], ...slot('string', 'signal') },
  { tag: t.inserted, ...slot('inserted', 'signal') },
  { tag: [t.number, t.unit], ...slot('number', 'warning') },
  { tag: [t.bool, t.null, t.atom], ...slot('constant', 'warning') },
  { tag: t.regexp, ...slot('regexp', 'danger') },
  { tag: t.escape, ...slot('escape', 'danger') },
  { tag: t.deleted, ...slot('deleted', 'danger') },
  { tag: t.invalid, ...slot('invalid', 'danger') },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
    ...slot('comment', 'ink-muted', { fontStyle: 'italic' }),
  },
  { tag: [t.typeName, t.className, t.standard(t.typeName)], ...slot('type', 'success') },
  { tag: t.namespace, ...slot('namespace', 'success') },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))],
    ...slot('function', 'ink', { fontWeight: '600' }),
  },
  { tag: t.propertyName, ...slot('property', 'marking-confidential') },
  { tag: t.attributeName, ...slot('attribute', 'marking-confidential') },
  { tag: [t.tagName, t.angleBracket], ...slot('tag', 'chart-3') },
  { tag: [t.meta, t.annotation, t.processingInstruction], ...slot('meta', 'ink-muted') },
  { tag: [t.punctuation, t.separator], ...slot('punctuation', 'ink-muted') },
  {
    tag: [t.operator, t.derefOperator, t.arithmeticOperator, t.logicOperator],
    ...slot('operator', 'ink-muted'),
  },
  { tag: t.heading, ...slot('heading', 'ink', { fontWeight: '600' }) },
  { tag: t.strong, ...slot('strong', 'ink', { fontWeight: '600' }) },
  { tag: t.emphasis, fontStyle: 'var(--syntax-emphasis-style, italic)' },
  { tag: [t.link, t.url], ...slot('link', 'chart-3', { textDecoration: 'underline' }) },
  { tag: t.monospace, ...slot('string', 'signal') },
  { tag: [t.variableName, t.labelName], ...slot('variable', 'ink') },
])

const control = {
  backgroundColor: 'var(--surface-raised)',
  border: '1px solid var(--line-strong)',
  borderRadius: '2px',
  color: 'var(--ink)',
  font: '13px/20px var(--font-mono)',
  padding: '2px 8px',
}

export const astraTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--surface-sunken)', color: 'var(--ink)', fontSize: '13px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '20px' },
  '.cm-content': { caretColor: 'var(--ink)', padding: '12px 0' },
  '.cm-line': { padding: '0 16px 0 8px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--ink)', borderLeftWidth: '2px' },
  // Selection: a translucent blue laid over the text (dimmer when the editor isn't focused), so it shows on
  // every line, diff tints and the active line included, and the text keeps its syntax colour.
  '.cm-selectionLayer': { zIndex: '1 !important', pointerEvents: 'none' },
  '.cm-selectionBackground': { backgroundColor: 'var(--selection-inactive)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'var(--selection)',
  },
  '.cm-content ::selection': { backgroundColor: 'var(--selection)' },
  '.cm-gutters': {
    backgroundColor: 'var(--surface-sunken)',
    color: 'var(--ink-muted)',
    borderRight: '1px solid var(--line)',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 16px', minWidth: '32px' },
  '.cm-activeLine': { backgroundColor: 'var(--surface-alt)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--surface-alt)', color: 'var(--ink)' },
  '.cm-foldGutter .cm-gutterElement': { padding: '0 4px', cursor: 'pointer' },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--surface-raised)',
    border: '1px solid var(--line)',
    color: 'var(--ink-muted)',
    borderRadius: '2px',
  },
  '&.cm-focused .cm-matchingBracket': {
    backgroundColor: 'transparent',
    outline: '1px solid var(--ink-muted)',
  },
  '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'var(--danger-soft)' },
  '.cm-selectionMatch': {
    backgroundColor: 'var(--selection-match)',
    outline: '1px solid var(--selection)',
    borderRadius: '2px',
  },
  '.cm-searchMatch': { backgroundColor: 'var(--warning-soft)', outline: '1px solid var(--warning)' },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--warning)',
    color: 'var(--on-marking)',
  },
  '.cm-panels': { backgroundColor: 'var(--surface-alt)', color: 'var(--ink)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--line)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--line)' },
  '.cm-panel.cm-search': { padding: '6px 40px 6px 16px', fontFamily: 'var(--font-sans)', fontSize: '13px' },
  '.cm-panel.cm-search label': { color: 'var(--ink-muted)', fontSize: '13px' },
  '.cm-panel.cm-search [name=close]': {
    color: 'var(--ink-muted)',
    fontSize: '18px',
    right: '12px',
    top: '6px',
    cursor: 'pointer',
  },
  '.cm-textfield': control,
  '.cm-textfield:focus': { outline: 'none', boxShadow: 'var(--focus-ring)' },
  '.cm-button': {
    backgroundImage: 'none',
    backgroundColor: 'transparent',
    border: '1px solid var(--line-strong)',
    borderRadius: '0',
    color: 'var(--ink)',
    fontFamily: 'var(--font-sans)',
    fontSize: '11px',
    fontWeight: '600',
    letterSpacing: '0.14em',
    textTransform: 'uppercase',
    padding: '3px 10px',
    cursor: 'pointer',
  },
  '.cm-button:hover': { backgroundColor: 'var(--invert)', color: 'var(--on-invert)' },
  '.cm-button:active': { backgroundImage: 'none' },
  '.cm-tooltip': {
    backgroundColor: 'var(--surface-overlay)',
    border: '1px solid var(--line)',
    color: 'var(--ink)',
    boxShadow: 'var(--shadow-lg)',
  },
  '.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--font-mono)', fontSize: '13px' },
  '.cm-tooltip-autocomplete > ul > li': { padding: '2px 8px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--signal-soft)',
    color: 'var(--ink)',
  },
  '.cm-completionIcon': { opacity: '0.7' },
  '.cm-specialChar': { color: 'var(--danger)' },

  // Diff against the committed copy: added and changed lines green, removed lines red, a bar in the gutter.
  '&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine': { backgroundColor: 'var(--success-soft)' },
  '&.cm-merge-b .cm-changedText': { background: 'none', boxShadow: 'inset 0 -2px var(--success)' },
  '.cm-deletedChunk': { backgroundColor: 'var(--danger-soft)', paddingLeft: '8px' },
  '.cm-deletedChunk .cm-deletedLine, .cm-deletedLine del': { textDecoration: 'none', opacity: '0.85' },
  '&.cm-merge-b .cm-deletedText, .cm-deletedChunk .cm-deletedText': {
    background: 'none',
    boxShadow: 'inset 0 -2px var(--danger)',
  },
  '.cm-changeGutter': { width: '3px', paddingLeft: '0' },
  '&.cm-merge-b .cm-changedLineGutter': { backgroundColor: 'var(--success)' },
  '.cm-deletedLineGutter': { backgroundColor: 'var(--danger)' },
  '.cm-chunkButtons': { position: 'absolute', insetInlineEnd: '12px', zIndex: '2' },
  '.cm-chunkButtons button': {
    backgroundColor: 'var(--surface-overlay)',
    border: '1px solid var(--line-strong)',
    borderRadius: '0',
    color: 'var(--ink)',
    cursor: 'pointer',
    fontFamily: 'var(--font-sans)',
    fontSize: '11px',
    fontWeight: '600',
    letterSpacing: '0.14em',
    padding: '1px 8px',
    textTransform: 'uppercase',
  },
  '.cm-chunkButtons button:hover': { backgroundColor: 'var(--invert)', color: 'var(--on-invert)' },
})

// ── Diff ───────────────────────────────────────────────────────────────────

/** Holds the diff view, so it can be switched on, off, or to another original without a new state. */
export const diffSlot = new Compartment()

/** The changes against `original`, shown inline. Each changed chunk can be reverted to the original. */
export function diffExtension(original: string): Extension {
  return unifiedMergeView({
    original,
    highlightChanges: true,
    gutter: true,
    syntaxHighlightDeletions: true,
    mergeControls: (type, action) => {
      const el = document.createElement(type === 'reject' ? 'button' : 'span')
      if (type === 'reject') {
        el.textContent = 'Revert'
        el.setAttribute('type', 'button')
        el.title = 'Put this part back as it was'
        el.onmousedown = action
      }
      return el
    },
  })
}

export interface DiffCount {
  added: number
  removed: number
  /** How many separate changes the file has. */
  changes: number
  /** Which change (1-based) the cursor is in, or null when it is outside every change. */
  current: number | null
}

const linesIn = (text: string) => (text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0)

/** Lines added and removed against the original, or null when the diff is off. */
export function diffCount(state: EditorState): DiffCount | null {
  const result = getChunks(state)
  if (!result) return null
  const original = getOriginalDoc(state)
  const head = state.selection.main.head
  let added = 0
  let removed = 0
  let current: number | null = null
  result.chunks.forEach((c, i) => {
    added += linesIn(state.doc.sliceString(c.fromB, Math.min(c.toB, state.doc.length)))
    removed += linesIn(original.sliceString(c.fromA, Math.min(c.toA, original.length)))
    if (current === null && head >= c.fromB && (head < c.toB || head === c.fromB)) current = i + 1
  })
  return { added, removed, changes: result.chunks.length, current }
}

export interface ChangeMarker {
  /** Where the change starts in the document. */
  from: number
  /** The first changed line (1-based). */
  line: number
  /** Top edge and height, as fractions of the whole file. */
  top: number
  height: number
  kind: 'add' | 'del' | 'mod'
}

/** Where in the file each change sits, for the overview strip beside the editor. Empty when the diff is off. */
export function changeMarkers(state: EditorState): ChangeMarker[] {
  const result = getChunks(state)
  if (!result) return []
  const { doc } = state
  const total = doc.lines
  return result.chunks.map((c) => {
    const from = Math.min(c.fromB, doc.length)
    const to = Math.min(c.toB, doc.length)
    const start = doc.lineAt(from).number
    const end = to > from ? doc.lineAt(Math.max(from, to - 1)).number : start
    const kind = c.fromA === c.toA ? 'add' : c.fromB === c.toB ? 'del' : 'mod'
    return { from, line: start, top: (start - 1) / total, height: (end - start + 1) / total, kind }
  })
}

/** Moves the cursor to the next change (wrapping round); false when there is nowhere to go. */
export function nextChange(view: EditorView): boolean {
  return goToNextChunk(view)
}

/** Moves the cursor to the previous change (wrapping round); false when there is nowhere to go. */
export function previousChange(view: EditorView): boolean {
  return goToPreviousChunk(view)
}

/** The editing features every file gets. */
function baseExtensions(): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    foldGutter({
      markerDOM: (open) => {
        const el = document.createElement('span')
        el.textContent = open ? '⌄' : '›'
        el.setAttribute('aria-hidden', 'true')
        return el
      },
    }),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(astraHighlight, { fallback: true }),
    bracketMatching(),
    closeBrackets(),
    autocompletion(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    EditorState.tabSize.of(2),
    keymap.of([
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      indentWithTab,
      // Alt+F5 / Shift+Alt+F5 step through the changes (Alt+arrows already move lines).
      { key: 'Alt-F5', run: goToNextChunk, shift: goToPreviousChunk, preventDefault: true },
    ]),
    astraTheme,
  ]
}

/** A fresh editor state for a file. */
export function createEditorState(text: string, path: string, label: string): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      baseExtensions(),
      languageFor(path).extension(path),
      EditorView.contentAttributes.of({ 'aria-label': label }),
      diffSlot.of([]),
    ],
  })
}

// ── Component ──────────────────────────────────────────────────────────────

export interface Cursor {
  line: number
  col: number
}

/**
 * CodeMirror for one open file. Its state (undo history, selection, folds) lives in `states` while the tab is
 * closed or another tab is showing, so switching tabs keeps it.
 */
export function CodeEditor({
  path,
  text,
  original,
  states,
  viewRef,
  onChange,
  onCursor,
  onDiff,
  reveal,
  onRevealed,
}: {
  path: string
  text: string
  /** The text to colour changes against (null: no diff). */
  original: string | null
  states: Map<string, EditorState>
  viewRef?: { current: EditorView | null }
  onChange: (text: string) => void
  onCursor: (c: Cursor) => void
  onDiff?: (d: DiffCount | null) => void
  /** A line to put the cursor on and bring into view (from a preview or a problem list). */
  reveal?: number | null
  /** The line was shown: forget it, so opening the file again doesn't jump there. */
  onRevealed?: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const [markers, setMarkers] = useState<ChangeMarker[]>([])
  const view = useRef<EditorView | null>(null)
  const applied = useRef<string | null | undefined>(undefined)
  const callbacks = useRef({ onChange, onCursor, onDiff, onRevealed })
  callbacks.current = { onChange, onCursor, onDiff, onRevealed }

  // biome-ignore lint/correctness/useExhaustiveDependencies: one view per file; later text comes from the view itself
  useEffect(() => {
    const parent = host.current
    if (!parent) return
    const report = (v: EditorView) => {
      const head = v.state.selection.main.head
      const line = v.state.doc.lineAt(head)
      callbacks.current.onCursor({ line: line.number, col: head - line.from + 1 })
    }
    const cached = states.get(path)
    const state =
      cached && cached.doc.toString() === text ? cached : createEditorState(text, path, `Contents of ${path}`)
    const v = new EditorView({
      state,
      parent,
      dispatchTransactions: (trs, ev) => {
        ev.update(trs)
        if (trs.some((tr) => tr.docChanged)) callbacks.current.onChange(ev.state.doc.toString())
        if (trs.some((tr) => tr.selection || tr.docChanged)) report(ev)
        if (trs.some((tr) => tr.docChanged || tr.effects.length > 0)) setMarkers(changeMarkers(ev.state))
        if (trs.some((tr) => tr.docChanged || tr.selection || tr.effects.length > 0))
          callbacks.current.onDiff?.(diffCount(ev.state))
      },
    })
    view.current = v
    applied.current = undefined
    if (viewRef) viewRef.current = v
    report(v)
    return () => {
      states.set(path, v.state)
      if (viewRef?.current === v) viewRef.current = null
      view.current = null
      v.destroy()
    }
  }, [path])

  // Show the diff against `original` (re-applied when it changes, e.g. after a save without version control).
  useEffect(() => {
    const v = view.current
    if (!v || applied.current === original) return
    applied.current = original
    v.dispatch({ effects: diffSlot.reconfigure(original === null ? [] : diffExtension(original)) })
    callbacks.current.onDiff?.(diffCount(v.state))
  }, [original])

  useEffect(() => {
    const v = view.current
    if (!v || reveal == null) return
    const line = v.state.doc.line(Math.max(1, Math.min(Math.round(reveal), v.state.doc.lines)))
    v.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    })
    v.focus()
    callbacks.current.onRevealed?.()
  }, [reveal])

  const jump = (m: ChangeMarker) => {
    const v = view.current
    if (!v) return
    v.dispatch({
      selection: { anchor: m.from },
      effects: EditorView.scrollIntoView(m.from, { y: 'center' }),
      userEvent: 'select.byChunk',
    })
    v.focus()
  }

  return (
    <div className="flex min-h-0 grow">
      <div ref={host} className="min-h-0 min-w-0 grow overflow-hidden" />
      {markers.length > 0 ? (
        // Where the changes are in the whole file. Mouse only: the status bar's change buttons and Alt+F5 do
        // the same from the keyboard.
        <div
          aria-hidden="true"
          data-change-overview=""
          className="relative w-2 shrink-0 border-l border-line bg-surface-sunken"
        >
          {markers.map((m) => (
            <button
              key={`${m.from}:${m.kind}`}
              type="button"
              tabIndex={-1}
              title={`Go to the change on line ${m.line}`}
              data-kind={m.kind}
              onClick={() => jump(m)}
              style={{ top: `${m.top * 100}%`, height: `max(3px, ${m.height * 100}%)` }}
              className={cx(
                'absolute inset-x-0.5 cursor-pointer rounded-none border-0 p-0',
                m.kind === 'add' ? 'bg-success' : m.kind === 'del' ? 'bg-danger' : 'bg-warning',
              )}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
