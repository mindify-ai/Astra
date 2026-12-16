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
 * same colours as the code editor's `astraHighlight`, so a cell looks the same before and after a click.
 */
const highlighter = tagHighlighter([
  {
    tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword],
    class: 'text-chart-3',
  },
  { tag: [t.string, t.special(t.string), t.character, t.inserted], class: 'text-signal' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit], class: 'text-warning' },
  { tag: [t.regexp, t.escape, t.deleted, t.invalid], class: 'text-danger' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], class: 'text-ink-muted italic' },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], class: 'text-success' },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))],
    class: 'font-semibold text-ink',
  },
  { tag: [t.propertyName, t.attributeName], class: 'text-marking-confidential' },
  {
    tag: [t.meta, t.annotation, t.processingInstruction, t.punctuation, t.separator],
    class: 'text-ink-muted',
  },
  { tag: [t.operator, t.derefOperator, t.arithmeticOperator, t.logicOperator], class: 'text-ink-muted' },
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
