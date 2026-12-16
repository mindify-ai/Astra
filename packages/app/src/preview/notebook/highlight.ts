import { goLanguage } from '@codemirror/lang-go'
import { javascriptLanguage, typescriptLanguage } from '@codemirror/lang-javascript'
import { jsonLanguage } from '@codemirror/lang-json'
import { pythonLanguage } from '@codemirror/lang-python'
import { rustLanguage } from '@codemirror/lang-rust'
import { type Language, StreamLanguage } from '@codemirror/language'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { highlightCode, tags as t, tagHighlighter } from '@lezer/highlight'

/**
 * Syntax colours for code that is shown rather than edited (a notebook's code cells), as token classes. The
 * same colours as the code editor's `astraHighlight`, so a cell looks the same before and after a click: an
 * installed color theme's `--syntax-*` variable, else the design token. Written out in full so Tailwind finds
 * them.
 */
const highlighter = tagHighlighter([
  {
    tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword],
    class: 'text-[color:var(--syntax-keyword,var(--chart-3))]',
  },
  {
    tag: [t.string, t.special(t.string), t.character],
    class: 'text-[color:var(--syntax-string,var(--signal))]',
  },
  { tag: t.inserted, class: 'text-[color:var(--syntax-inserted,var(--signal))]' },
  { tag: [t.number, t.unit], class: 'text-[color:var(--syntax-number,var(--warning))]' },
  { tag: [t.bool, t.null, t.atom], class: 'text-[color:var(--syntax-constant,var(--warning))]' },
  { tag: t.regexp, class: 'text-[color:var(--syntax-regexp,var(--danger))]' },
  { tag: t.escape, class: 'text-[color:var(--syntax-escape,var(--danger))]' },
  { tag: [t.deleted, t.invalid], class: 'text-[color:var(--syntax-deleted,var(--danger))]' },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
    class:
      'text-[color:var(--syntax-comment,var(--ink-muted))] [font-style:var(--syntax-comment-style,italic)]',
  },
  {
    tag: [t.typeName, t.className, t.standard(t.typeName)],
    class: 'text-[color:var(--syntax-type,var(--success))]',
  },
  { tag: t.namespace, class: 'text-[color:var(--syntax-namespace,var(--success))]' },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))],
    class: 'text-[color:var(--syntax-function,var(--ink))] [font-weight:var(--syntax-function-weight,600)]',
  },
  { tag: t.propertyName, class: 'text-[color:var(--syntax-property,var(--marking-confidential))]' },
  { tag: t.attributeName, class: 'text-[color:var(--syntax-attribute,var(--marking-confidential))]' },
  {
    tag: [t.meta, t.annotation, t.processingInstruction],
    class: 'text-[color:var(--syntax-meta,var(--ink-muted))]',
  },
  { tag: [t.punctuation, t.separator], class: 'text-[color:var(--syntax-punctuation,var(--ink-muted))]' },
  {
    tag: [t.operator, t.derefOperator, t.arithmeticOperator, t.logicOperator],
    class: 'text-[color:var(--syntax-operator,var(--ink-muted))]',
  },
])

let shellLanguage: Language | null = null

function languageOf(extension: string): Language | null {
  switch (extension) {
    case 'py':
      return pythonLanguage
    case 'js':
      return javascriptLanguage
    case 'ts':
      return typescriptLanguage
    case 'rs':
      return rustLanguage
    case 'go':
      return goLanguage
    case 'json':
      return jsonLanguage
    case 'sh':
      shellLanguage ??= StreamLanguage.define(shell)
      return shellLanguage
    default:
      return null
  }
}

export interface Token {
  text: string
  className: string
}

/** Code as lines of coloured runs. Code in a language without a parser comes back as plain runs. */
export function highlightLines(code: string, extension: string): Token[][] {
  const lines: Token[][] = [[]]
  const language = languageOf(extension)
  if (!language) return code.split('\n').map((line) => (line ? [{ text: line, className: '' }] : []))
  highlightCode(
    code,
    language.parser.parse(code),
    highlighter,
    (text, className) => (lines[lines.length - 1] as Token[]).push({ text, className }),
    () => lines.push([]),
  )
  return lines
}
