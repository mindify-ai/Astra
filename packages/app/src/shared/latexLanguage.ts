import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  snippetCompletion,
} from '@codemirror/autocomplete'
import { StreamLanguage } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import type { Extension } from '@codemirror/state'

/**
 * LaTeX in the code editor: highlighting, and completion of commands, environments, and the labels and
 * citation keys the document defines.
 */

export interface LatexHints {
  labels: readonly string[]
  citeKeys: readonly string[]
}

/** What each open document defines, as its preview last read it (included files and `.bib` files too). */
const hints = new Map<string, LatexHints>()

/** The preview tells the editor what a document defines; completion offers it. */
export function setLatexHints(path: string, next: LatexHints | null) {
  if (next) hints.set(path, next)
  else hints.delete(path)
}

const ENVIRONMENTS = [
  'abstract',
  'align',
  'align*',
  'bmatrix',
  'cases',
  'center',
  'corollary',
  'definition',
  'description',
  'document',
  'enumerate',
  'equation',
  'equation*',
  'figure',
  'gather',
  'itemize',
  'lemma',
  'lstlisting',
  'matrix',
  'minipage',
  'multline',
  'pmatrix',
  'proof',
  'quote',
  'split',
  'subfigure',
  'table',
  'tabular',
  'thebibliography',
  'theorem',
  'verbatim',
]

const command = (label: string, detail?: string): Completion => ({ label, type: 'keyword', detail })
const template = (label: string, body: string, detail?: string): Completion =>
  snippetCompletion(body, { label, type: 'function', detail })

const COMMANDS: Completion[] = [
  template('\\begin', '\\begin{#{1:environment}}\n\t#{2}\n\\end{#{1:environment}}', 'environment'),
  template('\\section', '\\section{#{1:title}}'),
  template('\\subsection', '\\subsection{#{1:title}}'),
  template('\\subsubsection', '\\subsubsection{#{1:title}}'),
  template('\\paragraph', '\\paragraph{#{1:title}}'),
  template('\\chapter', '\\chapter{#{1:title}}'),
  template('\\label', '\\label{#{1:name}}'),
  template('\\ref', '\\ref{#{1}}'),
  template('\\eqref', '\\eqref{#{1}}'),
  template('\\cref', '\\cref{#{1}}'),
  template('\\autoref', '\\autoref{#{1}}'),
  template('\\cite', '\\cite{#{1}}'),
  template('\\citep', '\\citep{#{1}}'),
  template('\\citet', '\\citet{#{1}}'),
  template('\\textbf', '\\textbf{#{1}}', 'bold'),
  template('\\textit', '\\textit{#{1}}', 'italic'),
  template('\\emph', '\\emph{#{1}}', 'emphasis'),
  template('\\texttt', '\\texttt{#{1}}', 'monospace'),
  template('\\textsc', '\\textsc{#{1}}', 'small capitals'),
  template('\\underline', '\\underline{#{1}}'),
  template('\\footnote', '\\footnote{#{1}}'),
  template('\\url', '\\url{#{1}}'),
  template('\\href', '\\href{#{1:address}}{#{2:text}}'),
  template('\\frac', '\\frac{#{1}}{#{2}}'),
  template('\\sqrt', '\\sqrt{#{1}}'),
  template('\\mathbf', '\\mathbf{#{1}}'),
  template('\\mathbb', '\\mathbb{#{1}}'),
  template('\\mathcal', '\\mathcal{#{1}}'),
  template('\\mathrm', '\\mathrm{#{1}}'),
  template('\\text', '\\text{#{1}}'),
  template('\\includegraphics', '\\includegraphics[width=#{1:0.8}\\linewidth]{#{2:file}}'),
  template('\\caption', '\\caption{#{1}}'),
  template('\\input', '\\input{#{1:file}}'),
  template('\\include', '\\include{#{1:file}}'),
  template('\\usepackage', '\\usepackage{#{1:package}}'),
  template('\\documentclass', '\\documentclass{#{1:article}}'),
  template('\\newcommand', '\\newcommand{\\\\#{1:name}}{#{2}}'),
  template('\\renewcommand', '\\renewcommand{\\\\#{1:name}}{#{2}}'),
  template('\\newtheorem', '\\newtheorem{#{1:name}}{#{2:Title}}'),
  template('\\bibliography', '\\bibliography{#{1:file}}'),
  template('\\bibliographystyle', '\\bibliographystyle{#{1:plain}}'),
  template('\\title', '\\title{#{1}}'),
  template('\\author', '\\author{#{1}}'),
  template('\\date', '\\date{#{1}}'),
  ...[
    'item',
    'maketitle',
    'tableofcontents',
    'today',
    'centering',
    'noindent',
    'newline',
    'newpage',
    'clearpage',
    'hline',
    'toprule',
    'midrule',
    'bottomrule',
    'linewidth',
    'textwidth',
    'left',
    'right',
    'sum',
    'prod',
    'int',
    'lim',
    'infty',
    'partial',
    'nabla',
    'cdot',
    'cdots',
    'ldots',
    'times',
    'leq',
    'geq',
    'neq',
    'approx',
    'equiv',
    'in',
    'subset',
    'subseteq',
    'cup',
    'cap',
    'to',
    'rightarrow',
    'leftarrow',
    'Rightarrow',
    'Leftrightarrow',
    'mapsto',
    'forall',
    'exists',
    'alpha',
    'beta',
    'gamma',
    'delta',
    'epsilon',
    'varepsilon',
    'theta',
    'lambda',
    'mu',
    'pi',
    'rho',
    'sigma',
    'tau',
    'phi',
    'varphi',
    'psi',
    'omega',
    'Gamma',
    'Delta',
    'Theta',
    'Lambda',
    'Sigma',
    'Phi',
    'Omega',
    'nonumber',
    'qquad',
    'quad',
  ].map((name) => command(`\\${name}`)),
]

const uniq = (values: Iterable<string>) => [...new Set(values)].filter((v) => v !== '').sort()

const found = (text: string, pattern: RegExp) => Array.from(text.matchAll(pattern), (m) => m[1] ?? m[2] ?? '')

/** Completion for one file. `path` finds what the file's preview said it defines. */
export function latexCompletions(path: string) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos)
    const before = line.text.slice(0, context.pos - line.from)

    // Inside the braces of a reference, a citation or an environment: offer the names that exist.
    const inBraces = /\\([a-zA-Z]+)\*?(?:\[[^\]]*\]){0,2}\{([^{}]*)$/.exec(before)
    if (inBraces) {
      const [, name, typed] = inBraces as unknown as [string, string, string]
      const from = context.pos - (typed.length - (typed.lastIndexOf(',') + 1))
      const start = typed.slice(typed.lastIndexOf(',') + 1)
      const skip = start.length - start.trimStart().length
      const known = hints.get(path)
      const text = context.state.doc.toString()
      let names: string[] | null = null
      let type = 'variable'
      if (/^(?:eq|c|C|auto|page|name|v)?ref$|^(?:c|C)refrange$/.test(name)) {
        names = uniq([...(known?.labels ?? []), ...found(text, /\\label\s*\{([^{}]+)\}/g)])
        type = 'constant'
      } else if (/cite/i.test(name) && name !== 'bibcite') {
        names = uniq([
          ...(known?.citeKeys ?? []),
          ...found(text, /\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}/g),
        ])
        type = 'text'
      } else if (name === 'begin' || name === 'end') {
        names = uniq([
          ...ENVIRONMENTS,
          ...found(text, /\\newtheorem\*?\s*\{([^{}]+)\}/g),
          ...found(text, /\\newenvironment\*?\s*\{([^{}]+)\}/g),
        ])
        type = 'type'
      }
      if (names === null) return null
      return { from: from + skip, options: names.map((label) => ({ label, type })), validFor: /^[^{},\s]*$/ }
    }

    const word = context.matchBefore(/\\[a-zA-Z@]*/)
    if (!word || (word.text === '\\' && !context.explicit && before.endsWith('\\\\'))) return null
    const own = uniq(
      found(
        context.state.doc.toString(),
        /\\(?:re)?(?:new|provide)command\*?\s*\{?\s*(\\[a-zA-Z@]+)|\\(?:DeclareMathOperator\*?|def)\s*\{?\s*(\\[a-zA-Z@]+)/g,
      ).filter(Boolean),
    )
    const options = [
      ...own
        .filter((label) => !COMMANDS.some((c) => c.label === label))
        .map((label) => command(label, 'defined here')),
      ...COMMANDS,
    ]
    return { from: word.from, options, validFor: /^\\[a-zA-Z@]*$/ }
  }
}

const language = StreamLanguage.define(stex)

/** The editor extension for a LaTeX file. */
export function latex(path: string): Extension {
  return [language, language.data.of({ autocomplete: latexCompletions(path), commentTokens: { line: '%' } })]
}
