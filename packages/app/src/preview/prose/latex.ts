import { type BibEntry, bibNames, parseBibtex } from './bibtex'

/**
 * LaTeX, read for the editor's live preview: the document as blocks and inline runs, numbered and
 * cross-referenced the way LaTeX would, with the problems found on the way. It reads the document itself, not
 * TeX: macros and environments the document defines are expanded, the usual packages' commands are known,
 * and anything else is reported and shown as written. Math stays as TeX for the view to typeset.
 *
 * Text in, plain data out; no DOM. A real TeX engine (the desktop app) makes the PDF.
 */

export interface TexDiagnostic {
  severity: 'error' | 'warning'
  message: string
  /** The included file the problem is in; null for the file being previewed. */
  file: string | null
  line: number | null
}

export type TextStyle =
  | 'bold'
  | 'italic'
  | 'mono'
  | 'smallcaps'
  | 'sans'
  | 'underline'
  | 'strike'
  | 'sup'
  | 'sub'
  | 'small'
  | 'large'

export type Inline =
  | { type: 'text'; text: string }
  | { type: 'styled'; style: TextStyle; children: Inline[] }
  | { type: 'math'; tex: string }
  | { type: 'code'; text: string }
  /** A link out (`href`) or to a place in this document (`anchor`). */
  | { type: 'link'; href: string | null; anchor: string | null; children: Inline[] }
  | { type: 'image'; path: string; width: number | null }
  | { type: 'footnote'; number: number }
  /** A place a reference can point at (a labelled list item). */
  | { type: 'anchor'; anchor: string }
  | { type: 'break' }
  /** A reference or citation that has no target: shown as LaTeX's `??`. */
  | { type: 'missing'; text: string }

export interface ListItem {
  label: Inline[] | null
  blocks: Block[]
}

export interface TableCell {
  children: Inline[]
  align: 'left' | 'center' | 'right'
  span: number
}

export interface TableRow {
  cells: TableCell[]
  /** A rule drawn above the row (`\hline`, `\toprule`, `\midrule`). */
  rule: boolean
}

export interface BibItem {
  label: string
  anchor: string
  children: Inline[]
}

export type FloatKind = 'figure' | 'table' | 'algorithm' | 'listing'

/** What a caption and a `\\cref` call each kind of float. */
export const FLOAT_NAMES: Record<FloatKind, string> = {
  figure: 'Figure',
  table: 'Table',
  algorithm: 'Algorithm',
  listing: 'Listing',
}

export type Block =
  /** `level`: 0 chapter, 1 section, 2 subsection, 3 subsubsection, 4 paragraph. */
  | {
      type: 'heading'
      level: number
      number: string | null
      anchor: string
      children: Inline[]
      line: number | null
    }
  | { type: 'paragraph'; children: Inline[]; line: number | null }
  /** Display math, ready for KaTeX in display mode; `anchors` are the labels on it. */
  | { type: 'math'; tex: string; anchors: string[]; line: number | null }
  | { type: 'list'; ordered: boolean; items: ListItem[]; line: number | null }
  | { type: 'quote'; blocks: Block[]; line: number | null }
  | { type: 'align'; align: 'center' | 'left' | 'right'; blocks: Block[]; line: number | null }
  | { type: 'code'; text: string; line: number | null }
  | {
      type: 'float'
      kind: FloatKind
      /** A part of a figure (`subfigure`): its number is a letter. */
      sub: boolean
      number: string | null
      caption: Inline[] | null
      anchor: string | null
      blocks: Block[]
      line: number | null
    }
  | { type: 'table'; rows: TableRow[]; ruleBelow: boolean; line: number | null }
  | {
      type: 'theorem'
      name: string
      number: string | null
      note: Inline[] | null
      anchor: string
      italic: boolean
      /** Ends with the end-of-proof mark. */
      proof: boolean
      blocks: Block[]
      line: number | null
    }
  | { type: 'abstract'; blocks: Block[]; line: number | null }
  /** Where `\maketitle` puts the title, authors and date. */
  | { type: 'title'; line: number | null }
  | { type: 'toc'; line: number | null }
  | { type: 'bibliography'; title: string; entries: BibItem[]; line: number | null }
  /** Something only a TeX engine can draw (a TikZ picture). */
  | { type: 'placeholder'; text: string; line: number | null }

export interface OutlineEntry {
  level: number
  number: string | null
  title: string
  anchor: string
}

export interface TexDoc {
  /** A whole document (it has `\documentclass`) rather than a part that another file includes. */
  standalone: boolean
  documentClass: string | null
  title: Inline[] | null
  authors: Inline[][]
  date: Inline[] | null
  blocks: Block[]
  footnotes: Inline[][]
  outline: OutlineEntry[]
  /** The document's own macros, for KaTeX. */
  macros: Record<string, string>
  /** Every picture the document includes, as written (`\graphicspath` folders are in `imageFolders`). */
  images: string[]
  imageFolders: string[]
  /** Labels and citation keys the document defines, for completion. */
  labels: string[]
  citeKeys: string[]
  diagnostics: TexDiagnostic[]
}

/** The other files a document needs, by the name it asks for them with (see `latexDependencies`). */
export interface LatexSources {
  /** `\input` and `\include` files; a missing one is reported. */
  inputs?: Record<string, string | null>
  /** `.bib` files. */
  bibs?: Record<string, string | null>
  /** What `\today` prints. */
  today?: string
}

// ── What a document asks for ───────────────────────────────────────────────

/** The source without its comments (a `%` not written as `\%`, to the end of its line). */
export function stripComments(source: string): string {
  return source.replace(/(^|[^\\])((?:\\\\)*)%[^\n]*/g, '$1$2')
}

const withExtension = (name: string, ext: string) => (/\.[a-zA-Z0-9]+$/.test(name) ? name : `${name}.${ext}`)

/** The files a source pulls in, as the names to look them up by: `\input{a}` is `a.tex`, `\bibliography{b}` is `b.bib`. */
export function latexDependencies(source: string): { inputs: string[]; bibs: string[] } {
  const text = stripComments(source)
  const inputs = new Set<string>()
  const bibs = new Set<string>()
  for (const m of text.matchAll(/\\(?:input|include|subfile)\s*\{([^}]+)\}/g)) {
    inputs.add(withExtension((m[1] as string).trim(), 'tex'))
  }
  for (const m of text.matchAll(/\\(?:bibliography|addbibresource)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
    for (const name of (m[1] as string).split(',')) {
      if (name.trim()) bibs.add(withExtension(name.trim(), 'bib'))
    }
  }
  return { inputs: [...inputs], bibs: [...bibs] }
}

/** The file to compile instead of this one, from a `% !TEX root = ../main.tex` line near its top. */
export function texRoot(source: string): string | null {
  for (const line of source.split('\n', 20)) {
    const m = /^\s*%+\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$/i.exec(line)
    if (m) return m[1] as string
  }
  return null
}

// ── Reading ────────────────────────────────────────────────────────────────

interface Site {
  file: string | null
  line: number
  /** The line in the previewed file this comes from (the `\input` line for an included file). */
  rootLine: number | null
}

interface Frame extends Site {
  text: string
  pos: number
  /** Count lines while reading (a file); a macro's expansion stays on the line that used it. */
  track: boolean
}

/** The text being read: the file, with macro expansions and included files stacked on top of it. */
class Reader {
  private frames: Frame[]
  /** Frames below this index belong to an outer parse and are not read. */
  private floor = 1
  private floors: number[] = []

  constructor(text: string) {
    this.frames = [{ text, pos: 0, line: 1, file: null, rootLine: null, track: true }]
  }

  private top(): Frame | null {
    for (;;) {
      const f = this.frames[this.frames.length - 1] as Frame
      if (f.pos < f.text.length) return f
      if (this.frames.length <= this.floor) return null
      this.frames.pop()
    }
  }

  get depth() {
    return this.frames.length
  }

  site(): Site {
    const f = this.top() ?? (this.frames[this.frames.length - 1] as Frame)
    return { file: f.file, line: f.line, rootLine: f.rootLine ?? (f.file === null ? f.line : null) }
  }

  peek(): string {
    const f = this.top()
    return f ? (f.text[f.pos] as string) : ''
  }

  /** The character `n` after the next one, in the text being read now. */
  peekAt(n: number): string {
    const f = this.top()
    return f ? (f.text[f.pos + n] ?? '') : ''
  }

  lookingAt(text: string): boolean {
    const f = this.top()
    return f ? f.text.startsWith(text, f.pos) : false
  }

  next(): string {
    const f = this.top()
    if (!f) return ''
    const c = f.text[f.pos++] as string
    if (c === '\n' && f.track) f.line++
    return c
  }

  skip(n: number) {
    for (let i = 0; i < n; i++) this.next()
  }

  /** Reads what a sticky pattern matches at the current place, if it does. */
  match(pattern: RegExp): string | null {
    const f = this.top()
    if (!f) return null
    pattern.lastIndex = f.pos
    const m = pattern.exec(f.text)
    if (!m || m[0] === '') return null
    f.pos += m[0].length
    if (f.track) for (const c of m[0]) if (c === '\n') f.line++
    return m[0]
  }

  /** Puts text in front of what is left to read (a macro's expansion). */
  expand(text: string) {
    if (text === '') return
    const at = this.site()
    this.frames.push({ text, pos: 0, track: false, ...at })
  }

  include(text: string, file: string) {
    const at = this.site()
    this.frames.push({ text, pos: 0, track: true, file, line: 1, rootLine: at.rootLine })
  }

  /** Starts reading `text` on its own: the reader reports the end when it is used up. */
  sub(text: string) {
    const at = this.site()
    this.frames.push({ text, pos: 0, track: false, ...at })
    this.floors.push(this.floor)
    this.floor = this.frames.length
  }

  endSub() {
    this.frames.length = this.floor - 1
    this.floor = this.floors.pop() as number
  }
}

// ── Building ───────────────────────────────────────────────────────────────

/** A reference or citation, resolved once the whole document has been read. */
type Draft =
  | Exclude<Inline, { type: 'styled' } | { type: 'link' }>
  | { type: 'styled'; style: TextStyle; children: Draft[] }
  | { type: 'link'; href: string | null; anchor: string | null; children: Draft[] }
  | { type: 'ref'; keys: string[]; form: 'ref' | 'eqref' | 'name' | 'Name'; site: Site }
  | { type: 'cite'; keys: string[]; form: CiteForm; pre: Draft[] | null; post: Draft[] | null; site: Site }

type CiteForm = 'cite' | 'p' | 't' | 'alp' | 'alt' | 'author' | 'year' | 'yearpar'

const isBlank = (nodes: Draft[]) => nodes.every((n) => n.type === 'text' && n.text.trim() === '')

/** Where the text being read goes: the paragraph in progress and the blocks finished before it. */
class Sink {
  blocks: Block[] = []
  inl: Draft[] = []
  line: number | null = null
  private switches: { style: TextStyle; from: number }[] = []
  private scopes: number[] = []
  /** The next text starts a run of its own (a font switch begins there). */
  private fresh = false

  constructor(private readonly rootLine: () => number | null) {}

  text(s: string) {
    if (this.inl.length === 0) {
      if (s.trim() === '') return
      this.line = this.rootLine()
    }
    const last = this.inl[this.inl.length - 1]
    if (last?.type === 'text' && !this.fresh) last.text += s
    else this.inl.push({ type: 'text', text: s })
    this.fresh = false
  }

  add(node: Draft) {
    if (this.inl.length === 0) this.line = this.rootLine()
    this.inl.push(node)
    this.fresh = false
  }

  /** A `{`: font switches made inside it end at its `}`. */
  open() {
    this.scopes.push(this.switches.length)
  }

  close() {
    const keep = this.scopes.pop() ?? 0
    while (this.switches.length > keep) {
      const s = this.switches.pop() as { style: TextStyle; from: number }
      this.wrap(this.inl, s.style, s.from)
    }
  }

  /** `\bfseries` and friends: the style holds to the end of the group. */
  switch(style: TextStyle) {
    this.switches.push({ style, from: this.inl.length })
    this.fresh = true
  }

  private wrap(nodes: Draft[], style: TextStyle, from: number) {
    const children = nodes.slice(from)
    if (children.length > 0 && !isBlank(children))
      nodes.splice(from, children.length, { type: 'styled', style, children })
  }

  /** Ends the paragraph in progress. */
  par() {
    if (!isBlank(this.inl)) {
      const children = this.inl
      for (let i = this.switches.length - 1; i >= 0; i--) {
        const s = this.switches[i] as { style: TextStyle; from: number }
        this.wrap(children, s.style, s.from)
      }
      this.blocks.push({ type: 'paragraph', children: trim(children) as Inline[], line: this.line })
    }
    this.inl = []
    this.line = null
    for (const s of this.switches) s.from = 0
  }

  block(b: Block) {
    this.par()
    this.blocks.push(b)
  }

  /** Everything as one inline run (an argument that should not have held blocks keeps their text). */
  inline(): Draft[] {
    this.closeAll()
    if (this.blocks.length === 0) return trim(this.inl)
    this.par()
    const out: Draft[] = []
    for (const b of this.blocks) {
      if (out.length > 0) out.push({ type: 'break' })
      if (b.type === 'paragraph') out.push(...(b.children as Draft[]))
      else if (b.type === 'math') out.push({ type: 'math', tex: b.tex })
    }
    return out
  }

  /** Ends every group and font switch still open. */
  closeAll() {
    this.scopes.length = 0
    this.scopes.push(0)
    this.close()
  }
}

/** Without the white space at either end. */
function trim(nodes: Draft[]): Draft[] {
  const out = [...nodes]
  const first = out[0]
  if (first?.type === 'text') {
    const text = first.text.replace(/^\s+/, '')
    if (text === '') out.shift()
    else out[0] = { type: 'text', text }
  }
  const last = out[out.length - 1]
  if (last?.type === 'text') {
    const text = last.text.replace(/\s+$/, '')
    if (text === '') out.pop()
    else out[out.length - 1] = { type: 'text', text }
  }
  return out
}

/** The words of an inline run, for the outline and for sorting. */
export function plainText(nodes: readonly Inline[]): string {
  let out = ''
  for (const n of nodes) {
    if (n.type === 'text' || n.type === 'code' || n.type === 'missing') out += n.text
    else if (n.type === 'math') out += n.tex
    else if (n.type === 'styled' || n.type === 'link') out += plainText(n.children)
    else if (n.type === 'break') out += ' '
  }
  return out.replace(/\s+/g, ' ').trim()
}

// ── Tables of what LaTeX knows ─────────────────────────────────────────────

const SECTIONS: Record<string, number> = {
  part: 0,
  chapter: 0,
  section: 1,
  subsection: 2,
  subsubsection: 3,
  paragraph: 4,
  subparagraph: 4,
}

const STYLED: Record<string, TextStyle | null> = {
  textbf: 'bold',
  textit: 'italic',
  emph: 'italic',
  textsl: 'italic',
  texttt: 'mono',
  textsc: 'smallcaps',
  textsf: 'sans',
  underline: 'underline',
  uline: 'underline',
  sout: 'strike',
  st: 'strike',
  textsuperscript: 'sup',
  textsubscript: 'sub',
  textrm: null,
  textup: null,
  textmd: null,
  textnormal: null,
  mbox: null,
  hbox: null,
  text: null,
  fbox: null,
  centerline: null,
  hl: null,
}

const SWITCHES: Record<string, TextStyle | null> = {
  bfseries: 'bold',
  bf: 'bold',
  itshape: 'italic',
  it: 'italic',
  slshape: 'italic',
  sl: 'italic',
  em: 'italic',
  ttfamily: 'mono',
  tt: 'mono',
  scshape: 'smallcaps',
  sc: 'smallcaps',
  sffamily: 'sans',
  sf: 'sans',
  tiny: 'small',
  scriptsize: 'small',
  footnotesize: 'small',
  small: 'small',
  large: 'large',
  Large: 'large',
  LARGE: 'large',
  huge: 'large',
  Huge: 'large',
  rmfamily: null,
  rm: null,
  normalfont: null,
  upshape: null,
  mdseries: null,
  normalsize: null,
  selectfont: null,
}

const SYMBOLS: Record<string, string> = {
  LaTeX: 'LaTeX',
  TeX: 'TeX',
  LaTeXe: 'LaTeX2ε',
  BibTeX: 'BibTeX',
  ldots: '…',
  dots: '…',
  textellipsis: '…',
  textbackslash: '\\',
  textasciitilde: '~',
  textasciicircum: '^',
  textbar: '|',
  textless: '<',
  textgreater: '>',
  textbullet: '•',
  textendash: '–',
  textemdash: '—',
  textquoteleft: '‘',
  textquoteright: '’',
  textquotedblleft: '“',
  textquotedblright: '”',
  textunderscore: '_',
  copyright: '©',
  textcopyright: '©',
  textregistered: '®',
  texttrademark: '™',
  textdegree: '°',
  S: '§',
  P: '¶',
  dag: '†',
  ddag: '‡',
  pounds: '£',
  euro: '€',
  texteuro: '€',
  ss: 'ß',
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  o: 'ø',
  O: 'Ø',
  aa: 'å',
  AA: 'Å',
  l: 'ł',
  L: 'Ł',
  i: 'ı',
  j: 'ȷ',
  checkmark: '✓',
  qed: '∎',
  qedhere: '∎',
  quad: ' ',
  qquad: '  ',
  enspace: ' ',
  thinspace: ' ',
  hfill: ' ',
  and: ' and ',
  ',': ' ',
  ';': ' ',
  ':': ' ',
  ' ': ' ',
  '\n': ' ',
  '\t': ' ',
  '&': '&',
  '%': '%',
  $: '$',
  '#': '#',
  _: '_',
  '{': '{',
  '}': '}',
  '!': '',
  '/': '',
  '@': '',
  '-': '',
  '>': '',
  '<': '',
  '|': '‖',
}

/** Accent commands and the combining mark each one puts on the next letter. */
const ACCENTS: Record<string, string> = {
  "'": '́',
  '`': '̀',
  '^': '̂',
  '"': '̈',
  '~': '̃',
  '=': '̄',
  '.': '̇',
  u: '̆',
  v: '̌',
  H: '̋',
  c: '̧',
  d: '̣',
  b: '̱',
  r: '̊',
  k: '̨',
  t: '͡',
}

/** Commands that change nothing a preview shows. */
const SILENT = new Set(
  (
    'noindent indent centering raggedright raggedleft sloppy fussy clearpage newpage cleardoublepage ' +
    'bigskip medskip smallskip vfill null relax protect leavevmode strut frenchspacing nonfrenchspacing ' +
    'makeatletter makeatother onecolumn twocolumn flushbottom raggedbottom allowdisplaybreaks nonumber notag ' +
    'displaystyle textwidth linewidth columnwidth textheight baselineskip parindent parskip tabcolsep ' +
    'arraystretch itemsep topsep doublespacing singlespacing onehalfspacing listoffigures listoftables ' +
    'toprule midrule bottomrule hline hrule newblock samepage pause frontmatter mainmatter backmatter ' +
    'balance nobreak ignorespaces unskip xspace hrulefill dotfill limits nolimits'
  ).split(' '),
)

/** Commands that take arguments a preview has no use for: how many braced ones. */
const SKIPPED: Record<string, number> = {
  vspace: 1,
  hspace: 1,
  pagestyle: 1,
  thispagestyle: 1,
  pagenumbering: 1,
  setlength: 2,
  addtolength: 2,
  setcounter: 2,
  addtocounter: 2,
  stepcounter: 1,
  refstepcounter: 1,
  hypersetup: 1,
  geometry: 1,
  linespread: 1,
  newcounter: 1,
  phantom: 1,
  hphantom: 1,
  vphantom: 1,
  color: 1,
  pagecolor: 1,
  definecolor: 3,
  bibpunct: 6,
  setcitestyle: 1,
  captionsetup: 1,
  lstset: 1,
  usetikzlibrary: 1,
  pgfplotsset: 1,
  tikzset: 1,
  newcolumntype: 2,
  PassOptionsToPackage: 2,
  DeclareGraphicsExtensions: 1,
  pdfbookmark: 2,
  addcontentsline: 3,
  markboth: 2,
  markright: 1,
  fancyhf: 1,
  fancyhead: 1,
  fancyfoot: 1,
  lhead: 1,
  chead: 1,
  rhead: 1,
  lfoot: 1,
  cfoot: 1,
  rfoot: 1,
  titleformat: 5,
  titlespacing: 4,
  setlist: 1,
  index: 1,
  rule: 2,
  raisebox: 1,
  cline: 1,
  addlinespace: 0,
  pagebreak: 0,
  nopagebreak: 0,
  nolinebreak: 0,
  footnotemark: 0,
  glsresetall: 0,
  enlargethispage: 1,
  theoremstyle: 1,
  IfFileExists: 1,
  AtBeginDocument: 1,
  AtEndDocument: 1,
  keywords: 1,
  affil: 1,
  institute: 1,
  affiliation: 1,
  email: 1,
  icmltitlerunning: 1,
  vskip: 0,
  hskip: 0,
  kern: 0,
}

const MATH_ENVS = new Set([
  'equation',
  'align',
  'alignat',
  'gather',
  'multline',
  'flalign',
  'eqnarray',
  'displaymath',
  'dmath',
])
const MULTI_ROW = new Set(['align', 'alignat', 'gather', 'flalign', 'eqnarray'])
/** Shown as written. Pseudocode is among them: its commands only mean something to its package. */
const VERBATIM_ENVS = new Set([
  'verbatim',
  'Verbatim',
  'lstlisting',
  'minted',
  'alltt',
  'BVerbatim',
  'spverbatim',
  'algorithmic',
  'algorithm2e',
])
const TABLE_ENVS = new Set(['tabular', 'tabularx', 'tabulary', 'longtable', 'tabu', 'supertabular'])
/** Environments only a TeX engine can draw. */
const ENGINE_ONLY: Record<string, string> = {
  tikzpicture: 'TikZ picture',
  pgfpicture: 'PGF picture',
  axis: 'Plot',
  circuitikz: 'Circuit drawing',
  forest: 'Tree drawing',
  picture: 'Picture',
  pspicture: 'PSTricks picture',
  tikzcd: 'Commutative diagram',
}
/** Theorem-like environments classes and packages often define without a `\newtheorem` in the document. */
const THEOREMS: Record<string, string> = {
  theorem: 'Theorem',
  lemma: 'Lemma',
  proposition: 'Proposition',
  corollary: 'Corollary',
  definition: 'Definition',
  remark: 'Remark',
  example: 'Example',
  claim: 'Claim',
  conjecture: 'Conjecture',
  assumption: 'Assumption',
  observation: 'Observation',
  fact: 'Fact',
  exercise: 'Exercise',
  problem: 'Problem',
  notation: 'Notation',
}
const UPRIGHT_THEOREMS = new Set(['definition', 'remark', 'example', 'exercise', 'problem', 'notation'])
/** Environments whose content shows as it is, with nothing drawn around it. */
const TRANSPARENT = new Set([
  'minipage',
  'subequations',
  'spacing',
  'small',
  'footnotesize',
  'large',
  'sloppypar',
  'samepage',
  'titlepage',
  'multicols',
  'landscape',
  'adjustbox',
  'onehalfspace',
  'doublespace',
  'singlespace',
  'refsection',
  'appendices',
  'block',
  'columns',
  'column',
  'threeparttable',
  'tablenotes',
  'resizebox',
  'savenotes',
  'CJK',
])
const CITES: Record<string, CiteForm> = {
  cite: 'cite',
  citep: 'p',
  parencite: 'p',
  autocite: 'p',
  footcite: 'p',
  Citep: 'p',
  Parencite: 'p',
  citet: 't',
  textcite: 't',
  Citet: 't',
  Textcite: 't',
  citealp: 'alp',
  citealt: 'alt',
  citeauthor: 'author',
  Citeauthor: 'author',
  citeyear: 'year',
  citeyearpar: 'yearpar',
}
const REFS: Record<string, 'ref' | 'eqref' | 'name' | 'Name'> = {
  ref: 'ref',
  pageref: 'ref',
  vref: 'ref',
  subref: 'ref',
  eqref: 'eqref',
  autoref: 'Name',
  cref: 'name',
  Cref: 'Name',
  nameref: 'ref',
}
/** Commands that may be written with a star. */
const STARRED = new Set([
  ...Object.keys(SECTIONS),
  ...Object.keys(CITES),
  ...Object.keys(REFS),
  'vspace',
  'hspace',
  'newcommand',
  'renewcommand',
  'providecommand',
  'DeclareRobustCommand',
  'newenvironment',
  'renewenvironment',
  'newtheorem',
  'DeclareMathOperator',
  'caption',
  'includegraphics',
  'nocite',
  'verb',
  '\\',
])

interface Macro {
  params: number
  /** The first parameter's value when it is left out (`\newcommand{\x}[2][default]{…}`). */
  optional: string | null
  body: string
}

interface Theorem {
  title: string
  counter: string
  within: string | null
  numbered: boolean
  italic: boolean
}

interface Label {
  number: string
  anchor: string
  /** What a `\cref` calls it: "Figure", "Section", "Equation", a theorem's own name. */
  name: string
}

interface Stop {
  /** The environment whose `\end` ends this run, and where it began. */
  env: string | null
  at?: Site
  /** `\item` or `\bibitem` ends the run too (the content of one item). */
  item: boolean
}

type Ended = 'end' | 'item' | 'eof'

const TEXT: Stop = { env: null, item: false }

const has = (table: object, name: string) => Object.hasOwn(table, name)

const PLAIN = /[^\\{}$%~&#^_\n`'-]+/y
const DIMENSION =
  /\s*=?\s*-?[\d.]*\s*(?:pt|em|ex|cm|mm|in|bp|sp|pc|mu|\\[a-zA-Z]+)?(?:\s*(?:plus|minus)\s*-?[\d.]+\s*[a-z]+)*/y
/** A rule across a table, and the commands with arguments that sit between its rows. */
const TABLE_RULE =
  /^\s*\\(hline|toprule|midrule|bottomrule|endhead|endfirsthead|endfoot|endlastfoot|addlinespace)(?![a-zA-Z])\s*(?:\[[^\]]*\])?/
const TABLE_SETUP =
  /^\s*\\(cline|cmidrule|noalign|rowcolor|arrayrulecolor|specialrule)(?![a-zA-Z])\s*(?:\([^)]*\))?\s*(?:\[[^\]]*\])?\s*(?:\{[^{}]*\}\s*)+/
const MAX_EXPANSIONS = 20_000
const MAX_DIAGNOSTICS = 200

class Parser {
  private readonly r: Reader
  private readonly diagnostics: TexDiagnostic[] = []
  private readonly reported = new Set<string>()
  private readonly macros = new Map<string, Macro>()
  private readonly mathMacros: Record<string, string> = {}
  private readonly environments = new Map<string, { params: number; begin: string; end: string }>()
  private readonly userEnvs: string[] = []
  /** The environments being read, innermost last. */
  private readonly open: string[] = []
  private standalone = false
  private readonly theorems = new Map<string, Theorem>()
  private theoremStyle = 'plain'
  private readonly labels = new Map<string, Label>()
  private current: Label | null = null
  private readonly counters = new Map<string, { n: number; scope: string }>()
  private readonly sections = [0, 0, 0, 0]
  private appendix = false
  private chapters: boolean
  private equationsWithin: 'section' | 'chapter' | null = null
  private unnumbered = 0
  private readonly outline: OutlineEntry[] = []
  private readonly footnotes: Draft[][] = []
  private readonly images: string[] = []
  private readonly imageFolders: string[] = []
  private readonly floats: Extract<Block, { type: 'float' }>[] = []
  /** Counts top-level floats, so the parts of each are lettered from (a). */
  private floatSerial = 0
  private readonly included = new Set<string>()
  private expansions = 0
  private done = false
  private preamble = false

  private documentClass: string | null = null
  private readonly packages = new Set<string>()
  private natbibNumbers = false
  private bibStyle = ''
  private title: Draft[] | null = null
  private authors: Draft[][] = []
  private date: Draft[] | null | undefined = undefined

  // Bibliography
  private readonly bibItems: { key: string; label: string | null; children: Draft[] }[] = []
  private readonly bibFiles: string[] = []
  private readonly citeOrder: string[] = []
  private citeAll = false
  private bibBlock: Extract<Block, { type: 'bibliography' }> | null = null

  constructor(
    private readonly source: string,
    private readonly sources: LatexSources,
  ) {
    this.r = new Reader(source)
    const all = [source, ...Object.values(sources.inputs ?? {})].join('\n')
    this.chapters = /\\chapter\*?\s*[[{]/.test(stripComments(all))
  }

  // ── Problems ──

  private report(severity: 'error' | 'warning', message: string, at: Site = this.r.site()) {
    // A preamble is package set-up in TeX this reader doesn't follow: a TeX engine checks it.
    if (this.preamble) return
    const key = `${severity}:${at.file}:${at.line}:${message}`
    if (this.reported.has(key) || this.diagnostics.length >= MAX_DIAGNOSTICS) return
    this.reported.add(key)
    this.diagnostics.push({ severity, message, file: at.file, line: at.line })
  }

  private error(message: string, at?: Site) {
    this.report('error', message, at)
  }

  private warn(message: string, at?: Site) {
    this.report('warning', message, at)
  }

  private sink(): Sink {
    return new Sink(() => this.r.site().rootLine)
  }

  // ── Reading pieces ──

  /** The name after a backslash. After a word, the spaces that follow belong to it. */
  private controlName(): string {
    const r = this.r
    const word = r.match(this.preamble ? /[a-zA-Z@]+/y : /[a-zA-Z]+/y)
    if (word === null) return r.next()
    r.match(/[ \t]*/y)
    // A line end after a command is a space TeX drops, unless a blank line (a new paragraph) follows.
    if (r.peek() === '\n' && !this.blankLineAhead()) r.match(/\n[ \t]*/y)
    return word
  }

  /** Skips a comment (the `%` is next). True when a blank line follows it, which ends the paragraph. */
  private comment(): boolean {
    const r = this.r
    r.match(/%[^\n]*/y)
    if (r.peek() !== '\n') return false
    r.next()
    r.match(/[ \t]*/y)
    return r.peek() === '\n'
  }

  private blank() {
    const r = this.r
    for (;;) {
      r.match(/[ \t]+/y)
      const c = r.peek()
      if (c === '%') this.comment()
      else if (c === '\n' && !this.blankLineAhead()) r.next()
      else return
    }
  }

  /** Whether the line end that is next is followed by a blank line (the end of a paragraph). */
  private blankLineAhead(): boolean {
    let ahead = 1
    while (this.r.peekAt(ahead) === ' ' || this.r.peekAt(ahead) === '\t') ahead++
    return this.r.peekAt(ahead) === '\n'
  }

  /**
   * The text up to the `}` that closes a group whose `{` was just read. A short argument (not `long`) ends
   * at a blank line, as TeX's "runaway argument" does, so one missing brace doesn't swallow the document.
   */
  private group(long: boolean, verbatim = false): string {
    const r = this.r
    const start = r.site()
    let depth = 0
    let out = ''
    for (;;) {
      const c = r.peek()
      if (c === '') {
        this.error(`The { on line ${start.line} is never closed.`, start)
        return out
      }
      if (c === '\\') {
        out += r.next() + r.next()
        continue
      }
      if (c === '%' && !verbatim) {
        if (this.comment()) out += '\n'
        continue
      }
      if (c === '{') depth++
      else if (c === '}') {
        if (depth === 0) {
          r.next()
          return out
        }
        depth--
      } else if (c === '\n' && !long && this.blankLineAhead()) {
        this.error(`The { on line ${start.line} isn't closed before the paragraph ends.`, start)
        return out
      }
      out += r.next()
    }
  }

  /** The next argument as written: a braced group's contents, a command, or one character. */
  private arg(long = false, verbatim = false): string {
    this.blank()
    const r = this.r
    const c = r.peek()
    if (c === '' || c === '}') return ''
    if (c === '{') {
      r.next()
      return this.group(long, verbatim)
    }
    if (c === '\\') {
      r.next()
      return `\\${r.match(/[a-zA-Z@]+/y) ?? r.next()}`
    }
    return r.next()
  }

  /** An optional `[…]` argument, or null when the next thing isn't one. */
  private optional(): string | null {
    const r = this.r
    r.match(/[ \t]*/y)
    if (r.peek() !== '[') return null
    r.next()
    let depth = 0
    let out = ''
    for (;;) {
      const c = r.peek()
      if (c === '') return out
      if (c === '\\') {
        out += r.next() + r.next()
        continue
      }
      if (c === '{') depth++
      else if (c === '}') {
        if (depth === 0) return out
        depth--
      } else if (c === ']' && depth === 0) {
        r.next()
        return out
      }
      out += r.next()
    }
  }

  private star(): boolean {
    if (this.r.peek() !== '*') return false
    this.r.next()
    return true
  }

  private sub(raw: string): Sink {
    const sink = this.sink()
    this.r.sub(raw)
    this.run(sink, TEXT)
    this.r.endSub()
    return sink
  }

  private inlineOf(raw: string): Draft[] {
    return this.sub(raw).inline()
  }

  // ── The main loop ──

  /** Reads into `sink` until `stop` says so, the text runs out, or the document ends. */
  private run(sink: Sink, stop: Stop): Ended {
    const r = this.r
    const groups: Site[] = []
    const finish = (ended: Ended): Ended => {
      for (const g of groups) this.error(`The { on line ${g.line} is never closed.`, g)
      for (let i = 0; i < groups.length; i++) sink.close()
      return ended
    }
    for (;;) {
      if (this.done) return finish('eof')
      const plain = r.match(PLAIN)
      if (plain !== null) {
        sink.text(plain)
        continue
      }
      const c = r.peek()
      switch (c) {
        case '':
          if (stop.env !== null && stop.at)
            this.error(`\\begin{${stop.env}} on line ${stop.at.line} has no \\end{${stop.env}}.`, stop.at)
          return finish('eof')
        case '\\': {
          const at = r.site()
          r.next()
          const ended = this.command(this.controlName(), sink, stop, at)
          if (ended) return finish(ended)
          break
        }
        case '{':
          groups.push(r.site())
          r.next()
          sink.open()
          break
        case '}':
          r.next()
          if (groups.pop()) sink.close()
          else this.error('This } has no { before it.')
          break
        case '$':
          this.dollar(sink)
          break
        case '%':
          if (this.comment()) sink.par()
          break
        case '~':
          r.next()
          sink.text(' ')
          break
        case '&':
          this.error('A & outside a table: write \\& for an ampersand.')
          r.next()
          sink.text('&')
          break
        case '#':
          r.next()
          sink.text('#')
          break
        case '^':
        case '_':
          this.error(
            `${c} belongs in math: write $…${c}…$, or \\${c === '_' ? '_' : 'textasciicircum'} in text.`,
          )
          r.next()
          sink.text(c)
          break
        case '\n':
          r.next()
          if (r.match(/[ \t]*\n\s*/y) !== null) sink.par()
          else sink.text(' ')
          break
        case '`':
          r.next()
          if (r.peek() === '`') {
            r.next()
            sink.text('“')
          } else sink.text('‘')
          break
        case "'":
          r.next()
          if (r.peek() === "'") {
            r.next()
            sink.text('”')
          } else sink.text('’')
          break
        default:
          // A hyphen: two make an en dash, three an em dash.
          r.next()
          if (r.peek() !== '-') sink.text('-')
          else {
            r.next()
            if (r.peek() === '-') {
              r.next()
              sink.text('—')
            } else sink.text('–')
          }
      }
    }
  }

  // ── Math ──

  /** The TeX between math delimiters, with comments dropped. Null when the math never closes. */
  private mathUntil(close: '$' | '$$' | '\\)' | '\\]', at: Site): string | null {
    const r = this.r
    let out = ''
    let depth = 0
    for (;;) {
      const c = r.peek()
      if (c === '') break
      if (c === '\\') {
        if (depth === 0 && close.startsWith('\\') && r.lookingAt(close)) {
          r.skip(2)
          return out
        }
        out += r.next() + r.next()
        continue
      }
      if (c === '%') {
        this.comment()
        out += '\n'
        continue
      }
      if (c === '{') depth++
      else if (c === '}') depth = Math.max(0, depth - 1)
      else if (c === '$' && depth === 0 && close[0] === '$') {
        if (close === '$') {
          r.next()
          return out
        }
        if (r.peekAt(1) === '$') {
          r.skip(2)
          return out
        }
      } else if (c === '\n' && (close === '$' || close === '\\)') && this.blankLineAhead()) break
      out += r.next()
    }
    this.error(`The math opened on line ${at.line} is never closed (a ${close} is missing).`, at)
    return null
  }

  private dollar(sink: Sink) {
    const r = this.r
    const at = r.site()
    r.next()
    const display = r.peek() === '$'
    if (display) r.next()
    const raw = this.mathUntil(display ? '$$' : '$', at)
    if (raw === null) return sink.text(display ? '$$' : '$')
    if (display) sink.block(this.displayMath('displaymath', raw, at))
    else sink.add({ type: 'math', tex: raw.trim() })
  }

  /** The body of an environment as written, up to its `\end` (the `\begin` was just read). */
  private rawEnvironment(name: string, verbatim: boolean, at: Site): string {
    const r = this.r
    const close = `\\end{${name}}`
    const open = `\\begin{${name}}`
    let depth = 0
    let out = ''
    for (;;) {
      const c = r.peek()
      if (c === '') {
        this.error(`\\begin{${name}} on line ${at.line} has no \\end{${name}}.`, at)
        return out
      }
      if (c === '\\') {
        if (r.lookingAt(close)) {
          if (depth === 0) {
            r.skip(close.length)
            return out
          }
          depth--
        } else if (r.lookingAt(open)) depth++
        else if (!verbatim) {
          out += r.next() + r.next()
          continue
        }
      } else if (c === '%' && !verbatim) {
        this.comment()
        out += '\n'
        continue
      }
      out += r.next()
    }
  }

  private nextEquation(): string {
    const scope =
      this.equationsWithin === 'chapter'
        ? String(this.sections[0])
        : this.equationsWithin === 'section'
          ? this.sectionNumber(1)
          : ''
    const n = this.step('equation', scope)
    return scope ? `${scope}.${n}` : String(n)
  }

  /** A display equation: numbers its rows as LaTeX would and takes the labels out of the TeX. */
  private displayMath(env: string, raw: string, at: Site): Block {
    const starred = env.endsWith('*')
    const base = env.replace(/\*$/, '')
    const numbered = !starred && base !== 'displaymath'
    let prefix = ''
    let body = raw
    if (base === 'alignat') {
      const m = /^\s*\{[^}]*\}/.exec(body)
      prefix = m ? m[0].trim() : '{2}'
      body = m ? body.slice(m[0].length) : body
    }
    const rows = MULTI_ROW.has(base) || base === 'multline' ? splitTop(body, '\\\\') : [body]
    const anchors: string[] = []
    const lastRow = rows.reduce((last, row, i) => (row.trim() ? i : last), -1)
    const out = rows.map((row, i) => {
      const labels: string[] = []
      let tex = row.replace(/\\label\s*\{([^}]*)\}/g, (_m, key: string) => {
        labels.push(key.trim())
        return ''
      })
      if (base === 'eqnarray') tex = dropSecondAmpersand(tex)
      let number: string | null = null
      const tagged = /\\tag\*?\s*\{([^}]*)\}/.exec(tex)
      if (/\\(?:nonumber|notag)(?![a-zA-Z])/.test(tex))
        tex = tex.replace(/\\(?:nonumber|notag)(?![a-zA-Z])/g, '')
      else if (tagged) number = tagged[1] as string
      else if (numbered && tex.trim() && (base !== 'multline' || i === lastRow)) {
        number = this.nextEquation()
        tex = `${tex.trimEnd()} \\tag{${number}}`
      }
      for (const key of labels) {
        const anchor = `eq-${number ?? `u${++this.unnumbered}`}`
        this.define(key, { number: number ?? '??', anchor, name: 'Equation' }, at)
        anchors.push(anchor)
      }
      return tex
    })
    let tex: string
    if (MULTI_ROW.has(base) || base === 'multline') {
      const target =
        base === 'gather' || base === 'multline' ? 'gather*' : base === 'alignat' ? 'alignat*' : 'align*'
      tex = `\\begin{${target}}${prefix}${out.join(' \\\\ ')}\\end{${target}}`
    } else tex = (out[0] ?? '').trim()
    return { type: 'math', tex, anchors, line: at.rootLine }
  }

  // ── Numbering ──

  /** Steps a counter that starts again whenever `scope` changes (figures per chapter, theorems per section). */
  private step(name: string, scope = ''): number {
    const c = this.counters.get(name)
    if (!c || c.scope !== scope) {
      this.counters.set(name, { n: 1, scope })
      return 1
    }
    return ++c.n
  }

  /** The number of the current section down to `level`, e.g. "2.1". */
  private sectionNumber(level: number): string {
    const from = this.chapters ? 0 : 1
    const parts = this.sections.slice(from, level + 1).map(String)
    if (this.appendix && parts.length > 0) {
      parts[0] = String.fromCharCode(64 + Math.min(26, Math.max(1, this.sections[from] as number)))
    }
    return parts.join('.')
  }

  private define(key: string, label: Label, at: Site) {
    if (key === '') return
    if (this.labels.has(key)) this.warn(`The label ${key} is defined more than once.`, at)
    this.labels.set(key, label)
  }

  private heading(command: string, star: boolean, title: Draft[], at: Site): Block {
    const level = command === 'part' ? 0 : (SECTIONS[command] as number)
    const from = this.chapters ? 0 : 1
    let number: string | null = null
    if (!star && command !== 'part' && level >= from && level <= 3) {
      this.sections[level] = (this.sections[level] as number) + 1
      for (let l = level + 1; l < this.sections.length; l++) this.sections[l] = 0
      number = this.sectionNumber(level)
    }
    const anchor = `sec-${number ?? `u${++this.unnumbered}`}`
    this.outline.push({ level, number, title: plainText(title as Inline[]), anchor })
    this.current = {
      number: number ?? '',
      anchor,
      name: level === 0 ? 'Chapter' : this.appendix ? 'Appendix' : 'Section',
    }
    return { type: 'heading', level, number, anchor, children: title as Inline[], line: at.rootLine }
  }

  // ── Definitions ──

  private newCommand(kind: string) {
    this.star()
    const name = this.arg().trim()
    const params = Number(this.optional() ?? 0) || 0
    const optional = params > 0 ? this.optional() : null
    const body = this.arg(true)
    if (!name.startsWith('\\')) return
    const id = name.slice(1)
    if (kind === 'providecommand' && this.macros.has(id)) return
    this.macros.set(id, { params, optional, body })
    // KaTeX takes no optional arguments: its copy always uses the default.
    this.mathMacros[name] =
      optional === null
        ? body
        : body.replace(/#([1-9])/g, (_m, d: string) => (d === '1' ? optional : `#${Number(d) - 1}`))
  }

  private def() {
    const r = this.r
    r.match(/\s*/y)
    if (r.peek() !== '\\') return
    r.next()
    const id = r.match(/[a-zA-Z@]+/y) ?? r.next()
    let pattern = ''
    while (r.peek() !== '' && r.peek() !== '{') pattern += r.next()
    if (r.peek() !== '{') return
    r.next()
    const body = this.group(true)
    const params = (pattern.match(/#[1-9]/g) ?? []).length
    this.macros.set(id, { params, optional: null, body })
    this.mathMacros[`\\${id}`] = body
  }

  /** Reads a macro's arguments and puts its expansion in front of the text. */
  private expandMacro(name: string, macro: Macro, at: Site) {
    if (++this.expansions > MAX_EXPANSIONS) {
      if (this.expansions === MAX_EXPANSIONS + 1) this.error(`\\${name} expands without end.`, at)
      return
    }
    const args: string[] = []
    for (let i = 0; i < macro.params; i++) {
      if (i === 0 && macro.optional !== null) args.push(this.optional() ?? macro.optional)
      else args.push(this.arg(true))
    }
    this.r.expand(
      macro.body.replace(/#([1-9#])/g, (_m, d: string) => (d === '#' ? '#' : (args[Number(d) - 1] ?? ''))),
    )
  }

  private newTheorem(star: boolean) {
    const env = this.arg().trim()
    const shared = this.optional()
    const title = this.arg().trim()
    const within = this.optional()
    this.theorems.set(env, {
      title,
      counter: shared?.trim() || env,
      within: within?.trim() || null,
      numbered: !star,
      italic: this.theoremStyle === 'plain',
    })
  }

  // ── Commands ──

  private command(name: string, sink: Sink, stop: Stop, at: Site): Ended | undefined {
    const r = this.r
    const star = STARRED.has(name) && this.star()

    if (name === 'begin') {
      const env = this.arg().trim()
      if (env === 'document') {
        if (!this.preamble) return
        this.preamble = false
        return 'end'
      }
      this.begin(env, sink, at)
      return
    }
    if (name === 'end') {
      const env = this.arg().trim()
      if (env === 'document') {
        this.done = true
        return 'eof'
      }
      const user = this.environments.get(env)
      if (user && this.userEnvs[this.userEnvs.length - 1] === env) {
        this.userEnvs.pop()
        r.expand(user.end)
        return
      }
      if (stop.env === env) return 'end'
      if (stop.env !== null && this.open.includes(env)) {
        // An outer environment ends here: the one being read was never closed.
        this.error(`\\end{${env}} comes before \\end{${stop.env}}.`, at)
        r.expand(`\\end{${env}}`)
        return 'end'
      }
      this.error(`\\end{${env}} has no \\begin{${env}} before it.`, at)
      return
    }
    if (name === 'item' || name === 'bibitem') {
      if (stop.item) return 'item'
      if (name === 'bibitem') {
        this.optional()
        this.arg()
      } else sink.text('• ')
      return
    }

    if (has(SECTIONS, name)) {
      this.optional()
      const title = this.inlineOf(this.arg(true))
      sink.block(this.heading(name, star, title, at))
      return
    }
    if (has(STYLED, name)) {
      if (name === 'fbox' || name === 'mbox') this.optional()
      const children = this.inlineOf(this.arg(true))
      const style = STYLED[name]
      if (style) sink.add({ type: 'styled', style, children })
      else for (const c of children) sink.add(c)
      return
    }
    if (has(SWITCHES, name)) {
      const style = SWITCHES[name]
      if (style) sink.switch(style)
      return
    }
    if (has(ACCENTS, name)) {
      const base = this.arg()
        .replace(/^\\([ij])$/, '$1')
        .replace(/[{}]/g, '')
      sink.text((base.slice(0, 1) + ACCENTS[name] + base.slice(1)).normalize('NFC'))
      return
    }
    if (has(CITES, name)) {
      const first = this.optional()
      const second = this.optional()
      const keys = this.keys()
      const pre = second !== null && first ? this.inlineOf(first) : null
      const note = second ?? first
      for (const key of keys) if (!this.citeOrder.includes(key)) this.citeOrder.push(key)
      sink.add({
        type: 'cite',
        keys,
        form: CITES[name] as CiteForm,
        pre,
        post: note ? this.inlineOf(note) : null,
        site: at,
      })
      return
    }
    if (has(REFS, name)) {
      sink.add({ type: 'ref', keys: this.keys(), form: REFS[name] as 'ref', site: at })
      return
    }

    switch (name) {
      case 'documentclass':
      case 'usepackage':
      case 'RequirePackage': {
        const options = this.optional() ?? ''
        const names = this.arg()
          .split(',')
          .map((n) => n.trim())
        this.optional()
        if (name === 'documentclass') {
          this.documentClass = names[0] ?? null
          if (/^(book|report|memoir|scrbook|scrreprt)$/.test(this.documentClass ?? '')) this.chapters = true
        } else {
          for (const n of names) this.packages.add(n)
          if (names.includes('natbib') && /\bnumbers\b/.test(options)) this.natbibNumbers = true
          if (names.includes('biblatex')) {
            const style = /(?:^|,)\s*(?:cite)?style\s*=\s*([\w-]+)/.exec(options)
            if (style) this.bibStyle = style[1] as string
          }
        }
        return
      }
      case 'newcommand':
      case 'renewcommand':
      case 'providecommand':
      case 'DeclareRobustCommand':
        this.newCommand(name)
        return
      case 'def':
      case 'gdef':
      case 'edef':
      case 'xdef':
        this.def()
        return
      case 'let':
        r.match(/\s*\\[a-zA-Z@]+\s*=?\s*\\?[a-zA-Z@]*/y)
        return
      case 'newenvironment':
      case 'renewenvironment': {
        const env = this.arg().trim()
        const params = Number(this.optional() ?? 0) || 0
        if (params > 0) this.optional()
        this.environments.set(env, { params, begin: this.arg(true), end: this.arg(true) })
        return
      }
      case 'DeclareMathOperator': {
        const op = this.arg().trim()
        const text = this.arg()
        this.mathMacros[op] = `\\operatorname${star ? '*' : ''}{${text}}`
        return
      }
      case 'newtheorem':
        this.newTheorem(star)
        return
      case 'theoremstyle':
        this.theoremStyle = this.arg().trim()
        return
      case 'numberwithin': {
        const counter = this.arg().trim()
        const within = this.arg().trim()
        if (counter === 'equation' && (within === 'section' || within === 'chapter'))
          this.equationsWithin = within
        return
      }
      case 'title':
        this.optional()
        this.title = this.inlineOf(this.arg(true))
        return
      case 'author': {
        this.optional()
        const raw = this.arg(true)
        this.authors = splitTop(raw, /\\(?:and|And|AND)(?![a-zA-Z])/y)
          .map((a) => this.inlineOf(a))
          .filter((a) => a.length > 0)
        return
      }
      case 'date':
        this.date = this.inlineOf(this.arg(true))
        return
      case 'today':
        sink.text(this.sources.today ?? today())
        return
      case 'thanks':
      case 'footnote':
      case 'footnotetext': {
        this.optional()
        this.footnotes.push(this.inlineOf(this.arg(true)))
        if (name !== 'footnotetext') sink.add({ type: 'footnote', number: this.footnotes.length })
        return
      }
      case 'maketitle':
      case 'titlepage':
        sink.block({ type: 'title', line: at.rootLine })
        return
      case 'tableofcontents':
        sink.block({ type: 'toc', line: at.rootLine })
        return
      case 'appendix':
        this.appendix = true
        this.sections.fill(0)
        return
      case 'frametitle':
        sink.block(this.heading('subsection', true, this.inlineOf(this.arg(true)), at))
        return
      case 'label': {
        const key = this.arg().trim()
        if (this.current?.name === 'Item' && this.current.anchor === '') {
          this.current.anchor = `item-u${++this.unnumbered}`
          sink.add({ type: 'anchor', anchor: this.current.anchor })
        }
        this.define(key, this.current ?? { number: '', anchor: '', name: '' }, at)
        return
      }
      case 'nocite': {
        const keys = this.keys()
        if (keys.includes('*')) this.citeAll = true
        for (const key of keys) if (key !== '*' && !this.citeOrder.includes(key)) this.citeOrder.push(key)
        return
      }
      case 'bibliographystyle':
        this.bibStyle = this.arg().trim()
        return
      case 'addbibresource':
        this.optional()
        this.bibFiles.push(withExtension(this.arg().trim(), 'bib'))
        return
      case 'bibliography':
        for (const n of this.arg().split(','))
          if (n.trim()) this.bibFiles.push(withExtension(n.trim(), 'bib'))
        this.bibliography(sink, at)
        return
      case 'printbibliography':
        this.optional()
        this.bibliography(sink, at)
        return
      case 'caption':
      case 'captionof':
      case 'subcaption': {
        const kind = name === 'captionof' ? this.arg().trim() : null
        this.optional()
        const text = this.inlineOf(this.arg(true))
        this.caption(sink, text, star || name === 'subcaption', kind, at)
        return
      }
      case 'includegraphics': {
        const options = this.optional() ?? ''
        const path = this.arg(false, true).trim()
        if (path === '') return
        if (!this.images.includes(path)) this.images.push(path)
        sink.add({ type: 'image', path, width: imageWidth(options) })
        return
      }
      case 'graphicspath':
        for (const m of this.arg(true).matchAll(/\{([^{}]*)\}/g)) this.imageFolders.push(m[1] as string)
        return
      case 'input':
      case 'include':
      case 'subfile':
        this.input(withExtension(this.arg(false, true).trim(), 'tex'), at)
        return
      case 'href': {
        const href = this.arg(false, true).trim()
        sink.add({ type: 'link', href, anchor: null, children: this.inlineOf(this.arg(true)) })
        return
      }
      case 'url':
      case 'nolinkurl':
      case 'path': {
        const href = this.arg(false, true).trim()
        sink.add({
          type: 'link',
          href: name === 'url' ? href : null,
          anchor: null,
          children: [{ type: 'code', text: href }],
        })
        return
      }
      case 'hyperref': {
        const key = this.optional()
        const children = this.inlineOf(this.arg(true))
        sink.add({ type: 'link', href: null, anchor: key ? `label:${key.trim()}` : null, children })
        return
      }
      case 'verb': {
        const delimiter = r.next()
        let text = ''
        while (r.peek() !== '' && r.peek() !== delimiter && r.peek() !== '\n') text += r.next()
        if (r.peek() === delimiter) r.next()
        else this.error('\\verb has no closing delimiter on its line.', at)
        sink.add({ type: 'code', text })
        return
      }
      case 'lstinline':
      case 'mintinline': {
        this.optional()
        if (name === 'mintinline') this.arg()
        sink.add({ type: 'code', text: this.arg(false, true) })
        return
      }
      case 'textcolor':
      case 'colorbox':
      case 'fcolorbox':
        this.optional()
        this.arg()
        if (name === 'fcolorbox') this.arg()
        for (const c of this.inlineOf(this.arg(true))) sink.add(c)
        return
      case 'makebox':
      case 'framebox':
        this.optional()
        this.optional()
        for (const c of this.inlineOf(this.arg(true))) sink.add(c)
        return
      case 'parbox':
        this.optional()
        this.arg()
        for (const c of this.inlineOf(this.arg(true))) sink.add(c)
        return
      case 'resizebox':
      case 'scalebox':
      case 'rotatebox':
        this.optional()
        this.arg()
        if (name === 'resizebox') this.arg()
        return
      case 'multicolumn':
      case 'multirow':
        this.arg()
        this.optional()
        this.arg()
        for (const c of this.inlineOf(this.arg(true))) sink.add(c)
        return
      case 'texorpdfstring': {
        const tex = this.arg(true)
        this.arg(true)
        for (const c of this.inlineOf(tex)) sink.add(c)
        return
      }
      case 'ensuremath':
        sink.add({ type: 'math', tex: this.arg(true) })
        return
      case '(': {
        const raw = this.mathUntil('\\)', at)
        if (raw !== null) sink.add({ type: 'math', tex: raw.trim() })
        return
      }
      case '[': {
        const raw = this.mathUntil('\\]', at)
        if (raw !== null) sink.block(this.displayMath('displaymath', raw, at))
        return
      }
      case '\\':
      case 'newline':
      case 'linebreak':
        this.optional()
        if (!isBlank(sink.inl)) sink.add({ type: 'break' })
        return
      case 'par':
        sink.par()
        return
      case 'vskip':
      case 'hskip':
      case 'kern':
        r.match(DIMENSION)
        return
    }

    if (has(SYMBOLS, name)) {
      sink.text(SYMBOLS[name] as string)
      return
    }
    if (SILENT.has(name)) return
    if (has(SKIPPED, name)) {
      this.star()
      this.optional()
      for (let i = 0; i < (SKIPPED[name] as number); i++) {
        this.optional()
        this.arg(true)
      }
      return
    }
    const macro = this.macros.get(name)
    if (macro) {
      this.expandMacro(name, macro, at)
      return
    }
    // Not known here. A TeX engine may know it from a package; show what it wraps.
    if (!this.preamble) {
      this.warn(
        `\\${name} isn't known to the live preview. Its text is shown as written; the compiled PDF may differ.`,
        at,
      )
      this.optional()
    }
  }

  /** A comma-separated list of keys, as `\cite` and `\ref` take. */
  private keys(): string[] {
    return this.arg()
      .split(',')
      .map((k) => k.trim())
      .filter((k) => k !== '')
  }

  private input(name: string, at: Site) {
    const text = this.sources.inputs?.[name]
    if (text === undefined || text === null) {
      this.warn(`${name} wasn't found, so its text is missing from the preview.`, at)
      return
    }
    if (this.included.has(name) || this.r.depth > 40) {
      this.error(`${name} includes itself.`, at)
      return
    }
    this.included.add(name)
    // A file compiled on its own (`subfiles`) has a preamble of its own: keep only its body.
    const body = /\\begin\s*\{document\}([\s\S]*?)(?:\\end\s*\{document\}|$)/.exec(text)
    this.r.include(
      body ? `${'\n'.repeat(text.slice(0, body.index).split('\n').length - 1)}${body[1]}` : text,
      name,
    )
  }

  private caption(sink: Sink, text: Draft[], star: boolean, kind: string | null, at: Site) {
    const float = this.floats[this.floats.length - 1]
    if (!float) {
      const blocks: Block[] = [{ type: 'paragraph', children: text as Inline[], line: at.rootLine }]
      sink.block({ type: 'align', align: 'center', blocks, line: at.rootLine })
      return
    }
    if (kind !== null && has(FLOAT_NAMES, kind)) float.kind = kind as FloatKind
    float.caption = text as Inline[]
    if (star) return
    if (float.sub) {
      // Parts of a figure are lettered within it.
      const parent = this.floats.length - 2
      float.number = String.fromCharCode(
        96 + Math.min(26, this.step('subfloat', `${parent}:${this.floatSerial}`)),
      )
      float.anchor = `sub-u${++this.unnumbered}`
    } else {
      const scope = this.chapters ? String(this.sections[0]) : ''
      const n = this.step(float.kind, scope)
      float.number = scope && scope !== '0' ? `${scope}.${n}` : String(n)
      float.anchor = `${float.kind}-${float.number}`
    }
    this.current = { number: float.number, anchor: float.anchor, name: FLOAT_NAMES[float.kind] }
  }

  private bibliography(sink: Sink, at: Site) {
    this.bibBlock = {
      type: 'bibliography',
      title: this.chapters ? 'Bibliography' : 'References',
      entries: [],
      line: at.rootLine,
    }
    sink.block(this.bibBlock)
  }

  // ── Environments ──

  /** Reads an environment's content, remembering that it is open. */
  private within(sink: Sink, stop: Stop): Ended {
    this.open.push(stop.env as string)
    const ended = this.run(sink, stop)
    this.open.pop()
    return ended
  }

  private begin(env: string, sink: Sink, at: Site) {
    const r = this.r
    const base = env.replace(/\*$/, '')
    const inside = (): Sink => {
      const inner = this.sink()
      this.within(inner, { env, at, item: false })
      inner.closeAll()
      inner.par()
      return inner
    }

    const user = this.environments.get(env)
    if (user) {
      const args: string[] = []
      for (let i = 0; i < user.params; i++) args.push(this.arg(true))
      this.userEnvs.push(env)
      r.expand(user.begin.replace(/#([1-9])/g, (_m, d: string) => args[Number(d) - 1] ?? ''))
      return
    }
    if (MATH_ENVS.has(base)) {
      sink.block(this.displayMath(env, this.rawEnvironment(env, false, at), at))
      return
    }
    if (env === 'math') {
      sink.add({ type: 'math', tex: this.rawEnvironment(env, false, at).trim() })
      return
    }
    if (VERBATIM_ENVS.has(base)) {
      if (base !== 'verbatim') this.optional()
      if (base === 'minted') this.arg()
      const text = this.rawEnvironment(env, true, at)
        .replace(/^[ \t]*\n/, '')
        .replace(/\n[ \t]*$/, '')
      sink.block({ type: 'code', text, line: at.rootLine })
      return
    }
    if (env === 'comment') {
      this.rawEnvironment(env, true, at)
      return
    }
    if (has(ENGINE_ONLY, base)) {
      this.rawEnvironment(env, true, at)
      sink.block({
        type: 'placeholder',
        text: `${ENGINE_ONLY[base]}: drawn by TeX, so it shows in the compiled PDF only.`,
        line: at.rootLine,
      })
      return
    }
    if (TABLE_ENVS.has(base)) {
      this.optional()
      if (base === 'tabularx' || base === 'tabulary' || env === 'tabular*') this.arg()
      const spec = this.arg(true)
      sink.block(this.table(spec, this.rawEnvironment(env, false, at), at))
      return
    }

    switch (base) {
      case 'abstract':
        sink.block({ type: 'abstract', blocks: inside().blocks, line: at.rootLine })
        return
      case 'itemize':
      case 'enumerate':
      case 'description':
      case 'compactitem':
      case 'compactenum':
      case 'inparaenum': {
        this.optional()
        const ordered = base === 'enumerate' || base === 'compactenum' || base === 'inparaenum'
        const items: ListItem[] = []
        const stop: Stop = { env, at, item: true }
        // What comes before the first \item belongs to no item.
        let ended = this.within(this.sink(), stop)
        const outer = this.current
        while (ended === 'item') {
          const label = this.optional()
          const inner = this.sink()
          // A label on the item makes its place in the list a target.
          if (ordered && label === null)
            this.current = { number: String(items.length + 1), anchor: '', name: 'Item' }
          ended = this.within(inner, stop)
          inner.closeAll()
          inner.par()
          items.push({
            label: label === null ? null : (this.inlineOf(label) as Inline[]),
            blocks: inner.blocks,
          })
        }
        this.current = outer
        sink.block({
          type: 'list',
          ordered: ordered && items.every((i) => i.label === null),
          items,
          line: at.rootLine,
        })
        return
      }
      case 'quote':
      case 'quotation':
      case 'verse':
        sink.block({ type: 'quote', blocks: inside().blocks, line: at.rootLine })
        return
      case 'center':
      case 'flushleft':
      case 'flushright':
        sink.block({
          type: 'align',
          align: base === 'center' ? 'center' : base === 'flushleft' ? 'left' : 'right',
          blocks: inside().blocks,
          line: at.rootLine,
        })
        return
      case 'figure':
      case 'table':
      case 'wrapfigure':
      case 'wraptable':
      case 'subfigure':
      case 'subtable':
      case 'SCfigure':
      case 'sidewaysfigure':
      case 'sidewaystable':
      case 'algorithm':
      case 'listing': {
        this.optional()
        if (base.startsWith('wrap')) {
          this.optional()
          this.arg()
          this.optional()
          this.arg()
        } else if (base.startsWith('sub')) this.arg()
        const sub = base.startsWith('sub')
        if (!sub) this.floatSerial++
        const float: Extract<Block, { type: 'float' }> = {
          type: 'float',
          kind: /table/i.test(base) ? 'table' : base === 'algorithm' || base === 'listing' ? base : 'figure',
          sub,
          number: null,
          caption: null,
          anchor: null,
          blocks: [],
          line: at.rootLine,
        }
        const outer = this.current
        this.floats.push(float)
        float.blocks = inside().blocks
        this.floats.pop()
        this.current = outer
        sink.block(float)
        return
      }
      case 'thebibliography': {
        this.arg()
        const stop: Stop = { env, at, item: true }
        let ended = this.within(this.sink(), stop)
        while (ended === 'item') {
          const label = this.optional()
          const key = this.arg().trim()
          const inner = this.sink()
          ended = this.within(inner, stop)
          this.bibItems.push({ key, label, children: inner.inline() })
        }
        this.bibliography(sink, at)
        return
      }
      case 'frame': {
        this.optional()
        r.match(/[ \t]*/y)
        const title = r.peek() === '{' ? this.inlineOf(this.arg(true)) : null
        if (title && title.length > 0) sink.block(this.heading('section', true, title, at))
        for (const b of inside().blocks) sink.block(b)
        return
      }
      case 'proof': {
        const note = this.optional()
        sink.block({
          type: 'theorem',
          name: 'Proof',
          number: null,
          note: note === null ? null : (this.inlineOf(note) as Inline[]),
          anchor: `proof-u${++this.unnumbered}`,
          italic: false,
          proof: true,
          blocks: inside().blocks,
          line: at.rootLine,
        })
        return
      }
    }

    const theorem =
      this.theorems.get(env) ??
      (has(THEOREMS, base)
        ? {
            title: THEOREMS[base] as string,
            counter: base,
            within: null,
            numbered: !env.endsWith('*'),
            italic: !UPRIGHT_THEOREMS.has(base),
          }
        : null)
    if (theorem) {
      const note = this.optional()
      let number: string | null = null
      if (theorem.numbered) {
        const counter = this.theorems.get(theorem.counter) ?? theorem
        const scope =
          counter.within === 'section'
            ? this.sectionNumber(1)
            : counter.within === 'chapter'
              ? String(this.sections[0])
              : counter.within === 'subsection'
                ? this.sectionNumber(2)
                : ''
        const n = this.step(`theorem:${theorem.counter}`, scope)
        number = scope ? `${scope}.${n}` : String(n)
      }
      const anchor = `thm-${theorem.counter}-${number ?? `u${++this.unnumbered}`}`
      const outer = this.current
      this.current = { number: number ?? '', anchor, name: theorem.title }
      // A label right after \begin{theorem} names the theorem, so keep it current while reading the body.
      const blocks = inside().blocks
      this.current = outer
      sink.block({
        type: 'theorem',
        name: theorem.title,
        number,
        note: note === null ? null : (this.inlineOf(note) as Inline[]),
        anchor,
        italic: theorem.italic,
        proof: false,
        blocks,
        line: at.rootLine,
      })
      return
    }

    if (!TRANSPARENT.has(base)) {
      this.warn(
        `The ${env} environment isn't known to the live preview. Its content is shown as text; the compiled PDF may differ.`,
        at,
      )
    }
    if (base === 'minipage' || base === 'adjustbox' || base === 'multicols' || base === 'spacing') {
      this.optional()
      this.arg()
    } else if (base === 'resizebox') {
      this.arg()
      this.arg()
    } else if (base === 'columns' || base === 'column' || base === 'block') {
      this.optional()
      if (base !== 'columns') this.arg()
    }
    const inner = inside()
    for (const b of inner.blocks) sink.block(b)
  }

  private table(spec: string, raw: string, at: Site): Block {
    const aligns = columnAligns(spec)
    const rows: TableRow[] = []
    let rule = false
    let ruleBelow = false
    for (const piece of splitTop(raw, '\\\\')) {
      let text = piece.replace(/^\s*\[[^\]]*\]/, '')
      // Rules and spacing commands stand before the row they belong to.
      for (;;) {
        const m = TABLE_RULE.exec(text) ?? TABLE_SETUP.exec(text)
        if (!m) break
        if (/rule|hline/.test(m[1] as string)) rule = true
        text = text.slice(m[0].length)
      }
      if (text.trim() === '') continue
      const cells: TableCell[] = []
      let column = 0
      for (const cell of splitTop(text, '&')) {
        const multi =
          /^\s*\\multicolumn\s*\{\s*(\d+)\s*\}\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*\{([\s\S]*)\}\s*$/.exec(
            cell,
          )
        if (multi) {
          const span = Math.max(1, Number(multi[1]))
          cells.push({
            children: this.inlineOf(multi[3] as string) as Inline[],
            align: columnAligns(multi[2] as string)[0] ?? 'center',
            span,
          })
          column += span
        } else {
          cells.push({ children: this.inlineOf(cell) as Inline[], align: aligns[column] ?? 'left', span: 1 })
          column++
        }
      }
      rows.push({ cells, rule })
      rule = false
    }
    if (rule) ruleBelow = true
    return { type: 'table', rows, ruleBelow, line: at.rootLine }
  }

  // ── The whole document ──

  parse(): TexDoc {
    this.standalone = /\\documentclass(?![a-zA-Z])/.test(stripComments(this.source))
    const body = this.sink()
    if (this.standalone) {
      // The preamble defines things; whatever text it holds is not part of the document.
      this.preamble = true
      this.run(this.sink(), TEXT)
      if (this.preamble) {
        this.preamble = false
        this.error('There is no \\begin{document}.', { file: null, line: 1, rootLine: 1 })
      } else {
        this.run(body, TEXT)
        if (!this.done) {
          const end = this.r.site()
          this.error('There is no \\end{document}.', { ...end, file: null })
        }
      }
    } else this.run(body, TEXT)
    // Captions, labels and references are read again below, after the document has ended.
    this.done = false
    body.closeAll()
    body.par()
    for (const env of this.userEnvs) this.error(`\\begin{${env}} has no \\end{${env}}.`)

    const cites = this.finishBibliography()
    const resolve = (nodes: Draft[]): Inline[] => this.resolve(nodes, cites)
    const date =
      this.date === undefined ? [{ type: 'text' as const, text: this.sources.today ?? today() }] : this.date

    return {
      standalone: this.standalone,
      documentClass: this.documentClass,
      title: this.title ? resolve(this.title) : null,
      authors: this.authors.map(resolve),
      date: date && date.length > 0 ? resolve(date) : null,
      blocks: this.resolveBlocks(body.blocks, resolve),
      footnotes: this.footnotes.map(resolve),
      outline: this.outline,
      macros: this.mathMacros,
      images: this.images,
      imageFolders: this.imageFolders,
      labels: [...this.labels.keys()],
      citeKeys: [...cites.keys()],
      diagnostics: this.diagnostics,
    }
  }

  // ── References, once everything is known ──

  private authorYear(): boolean {
    if (this.natbibNumbers) return false
    const style = this.bibStyle.toLowerCase()
    if (
      /^(unsrt|plain|abbrv|alpha|ieeetr|ieeetran|acm|siam|numeric|ieee)/.test(style) &&
      !style.endsWith('nat')
    )
      return /authoryear/.test(style)
    if (/nat$|apa|chicago|harvard|authoryear|named|iclr|icml|acl|neurips|nips|aaai/.test(style)) return true
    for (const p of this.packages)
      if (/^(iclr|icml|neurips|nips|acl|emnlp|naacl|apacite|aaai)/i.test(p)) return true
    return this.packages.has('natbib') && style === ''
  }

  /** What each citation key shows, and the reference list, in the order the style gives it. */
  private finishBibliography(): Map<string, { label: string; author: string; year: string; anchor: string }> {
    const out = new Map<string, { label: string; author: string; year: string; anchor: string }>()
    const entries: BibItem[] = []
    const authorYear = this.authorYear()

    if (this.bibItems.length > 0) {
      this.bibItems.forEach((item, i) => {
        const anchor = `bib-${i + 1}`
        const label = item.label ? plainText(this.resolve(this.inlineOf(item.label), out)) : String(i + 1)
        // natbib writes author-year labels as "Author(Year)".
        const natbib = /^(.*?)\((\d{4}[a-z]?)\)/.exec(label)
        out.set(item.key, {
          label: natbib ? `${natbib[1]}, ${natbib[2]}` : label,
          author: natbib ? (natbib[1] as string).trim() : label,
          year: natbib ? (natbib[2] as string) : '',
          anchor,
        })
        entries.push({ label: natbib ? '' : `[${label}]`, anchor, children: [] })
      })
    } else {
      const database = new Map<string, BibEntry>()
      for (const file of this.bibFiles) {
        const text = this.sources.bibs?.[file]
        if (text === undefined || text === null) {
          this.warn(`${file} wasn't found, so its references are missing from the preview.`, {
            file: null,
            line: this.bibBlock?.line ?? 1,
            rootLine: null,
          })
          continue
        }
        for (const entry of parseBibtex(text)) if (!database.has(entry.key)) database.set(entry.key, entry)
      }
      let used = this.citeAll ? [...database.values()] : []
      if (!this.citeAll)
        for (const key of this.citeOrder) if (database.has(key)) used.push(database.get(key) as BibEntry)
      const style = this.bibStyle.toLowerCase()
      const inCiteOrder = /^(unsrt|ieee|acm-|numeric-comp|none)/.test(style) && !authorYear
      const sortKey = (e: BibEntry) =>
        `${bibNames(e.fields.author ?? e.fields.editor ?? '')
          .map((a) => texPlain(a.last).toLowerCase())
          .join(' ')}  ${e.fields.year ?? ''}  ${texPlain(e.fields.title ?? '').toLowerCase()}`
      if (!inCiteOrder) used = [...used].sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
      used.forEach((entry, i) => {
        const anchor = `bib-${i + 1}`
        const names = bibNames(entry.fields.author ?? entry.fields.editor ?? '')
        const last = names.map((a) => plainText(this.resolve(this.inlineOf(a.last), out)))
        const author =
          last.length === 0
            ? texPlain(entry.fields.title ?? entry.key)
            : last.length === 1
              ? (last[0] as string)
              : last.length === 2 && last[1] !== 'others'
                ? `${last[0]} and ${last[1]}`
                : `${last[0]} et al.`
        const year = entry.fields.year ?? /\d{4}/.exec(entry.fields.date ?? '')?.[0] ?? 'n.d.'
        out.set(entry.key, { label: authorYear ? `${author}, ${year}` : String(i + 1), author, year, anchor })
        entries.push({ label: authorYear ? '' : `[${i + 1}]`, anchor, children: [] })
      })
      // Entries are formatted once every label is known, so a `\cite` inside one resolves.
      used.forEach((entry, i) => {
        ;(entries[i] as BibItem).children = this.resolve(this.inlineOf(formatEntry(entry)), out)
      })
    }
    this.bibItems.forEach((item, i) => {
      ;(entries[i] as BibItem).children = this.resolve(item.children, out)
    })
    if (this.bibBlock) this.bibBlock.entries = entries
    return out
  }

  private resolve(
    nodes: Draft[],
    cites: Map<string, { label: string; author: string; year: string; anchor: string }>,
  ): Inline[] {
    const authorYear = this.authorYear()
    const text = (t: string): Inline => ({ type: 'text', text: t })
    const out: Inline[] = []
    for (const node of nodes) {
      if (node.type === 'styled') {
        out.push({ ...node, children: this.resolve(node.children, cites) })
      } else if (node.type === 'link') {
        const key = node.anchor?.startsWith('label:') ? node.anchor.slice(6) : null
        out.push({
          ...node,
          anchor: key === null ? node.anchor : (this.labels.get(key)?.anchor ?? null),
          children: this.resolve(node.children, cites),
        })
      } else if (node.type === 'math') {
        out.push({ type: 'math', tex: this.mathRefs(node.tex) })
      } else if (node.type === 'ref') {
        node.keys.forEach((key, i) => {
          if (i > 0) out.push(text(i === node.keys.length - 1 ? ' and ' : ', '))
          const label = this.labels.get(key)
          if (!label?.anchor) {
            // A part of a larger document refers to labels in the rest of it.
            if (this.standalone) this.warn(`The reference ${key} is undefined.`, node.site)
            out.push({ type: 'missing', text: '??' })
            return
          }
          const number =
            node.form === 'eqref' || (node.form !== 'ref' && label.name === 'Equation')
              ? `(${label.number})`
              : label.number
          const named = node.form === 'ref' || node.form === 'eqref' || !label.name
          const name = node.form === 'name' ? label.name.toLowerCase() : label.name
          out.push({
            type: 'link',
            href: null,
            anchor: label.anchor,
            children: [text(named ? number : `${name} ${number}`)],
          })
        })
      } else if (node.type === 'cite') {
        // natbib's \\cite is its \\citet; apalike and biblatex put the whole citation in parentheses.
        const textual = authorYear && !this.packages.has('biblatex') && !/^apa/i.test(this.bibStyle)
        const form: CiteForm = node.form === 'cite' ? (textual ? 't' : 'p') : node.form
        const parens = authorYear ? ['(', ')'] : ['[', ']']
        const wrapAll = form === 'p' || form === 'yearpar'
        if (wrapAll) out.push(text(parens[0] as string))
        if (node.pre) out.push(...this.resolve(node.pre, cites), text(' '))
        node.keys.forEach((key, i) => {
          if (i > 0) out.push(text(authorYear && form !== 't' ? '; ' : ', '))
          const cite = cites.get(key)
          if (!cite) {
            if (this.standalone) this.warn(`The citation ${key} is undefined.`, node.site)
            out.push({ type: 'missing', text: '?' })
            return
          }
          const link = (t: string): Inline => ({
            type: 'link',
            href: null,
            anchor: cite.anchor,
            children: [text(t)],
          })
          if (form === 'author') out.push(link(cite.author))
          else if (form === 'year' || form === 'yearpar') out.push(link(cite.year || cite.label))
          else if (form === 't') {
            out.push(text(`${cite.author} `))
            out.push(text(parens[0] as string), link(authorYear ? cite.year : cite.label))
            if (node.post && i === node.keys.length - 1)
              out.push(text(', '), ...this.resolve(node.post, cites))
            out.push(text(parens[1] as string))
          } else if (form === 'alt' && authorYear) out.push(link(`${cite.author} ${cite.year}`))
          else out.push(link(cite.label))
        })
        if (node.post && form !== 't') out.push(text(', '), ...this.resolve(node.post, cites))
        if (wrapAll) out.push(text(parens[1] as string))
      } else out.push(node)
    }
    return out
  }

  /** `\ref` and `\eqref` written inside math, as the numbers they stand for. */
  private mathRefs(tex: string): string {
    if (!tex.includes('ref{')) return tex
    return tex.replace(/\\(eq)?ref\s*\{([^}]*)\}/g, (_m, eq: string | undefined, key: string) => {
      const number = this.labels.get(key.trim())?.number || '??'
      return eq ? `(\\text{${number}})` : `\\text{${number}}`
    })
  }

  private resolveBlocks(blocks: Block[], resolve: (nodes: Draft[]) => Inline[]): Block[] {
    const inl = (nodes: Inline[] | null) => (nodes === null ? null : resolve(nodes as Draft[]))
    const all = (bs: Block[]) => this.resolveBlocks(bs, resolve)
    return blocks.map((b): Block => {
      switch (b.type) {
        case 'heading':
        case 'paragraph':
          return { ...b, children: resolve(b.children as Draft[]) }
        case 'math':
          return { ...b, tex: this.mathRefs(b.tex) }
        case 'list':
          return { ...b, items: b.items.map((i) => ({ label: inl(i.label), blocks: all(i.blocks) })) }
        case 'quote':
        case 'align':
        case 'abstract':
          return { ...b, blocks: all(b.blocks) }
        case 'float':
          return { ...b, caption: inl(b.caption), blocks: all(b.blocks) }
        case 'theorem':
          return { ...b, note: inl(b.note), blocks: all(b.blocks) }
        case 'table':
          return {
            ...b,
            rows: b.rows.map((row) => ({
              ...row,
              cells: row.cells.map((c) => ({ ...c, children: resolve(c.children as Draft[]) })),
            })),
          }
        default:
          return b
      }
    })
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

function today(): string {
  return new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
}

/** Splits at a separator that stands outside every brace group and every nested environment. */
function splitTop(text: string, separator: string | RegExp): string[] {
  const out: string[] = []
  let depth = 0
  let envs = 0
  let from = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (depth === 0 && envs === 0) {
      let length = 0
      if (typeof separator === 'string') {
        if (text.startsWith(separator, i)) length = separator.length
      } else {
        separator.lastIndex = i
        const m = separator.exec(text)
        if (m && m.index === i) length = m[0].length
      }
      if (length > 0) {
        out.push(text.slice(from, i))
        i += length - 1
        from = i + 1
        continue
      }
    }
    if (c === '\\') {
      if (text.startsWith('\\begin{', i)) envs++
      else if (text.startsWith('\\end{', i)) envs = Math.max(0, envs - 1)
      i++
    } else if (c === '{') depth++
    else if (c === '}') depth = Math.max(0, depth - 1)
  }
  out.push(text.slice(from))
  return out
}

/** `eqnarray` rows are written `a &=& b`; as an `align` row that is `a &= b`. */
function dropSecondAmpersand(row: string): string {
  const cells = splitTop(row, '&')
  if (cells.length < 3) return row
  return `${cells[0]}&${cells[1]}${cells.slice(2).join('&')}`
}

/** How each column of a `tabular` is aligned, from its column specification. */
export function columnAligns(spec: string): ('left' | 'center' | 'right')[] {
  const out: ('left' | 'center' | 'right')[] = []
  let text = spec
  // `*{3}{c}` repeats a specification.
  for (let i = 0; i < 8 && /\*\s*\{\d+\}/.test(text); i++) {
    text = text.replace(/\*\s*\{(\d+)\}\s*\{([^{}]*)\}/g, (_m, n: string, s: string) =>
      s.repeat(Math.min(50, Number(n))),
    )
  }
  let i = 0
  const skipGroup = () => {
    if (text[i] !== '{') return
    let depth = 0
    for (; i < text.length; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}' && --depth === 0) {
        i++
        return
      }
    }
  }
  while (i < text.length) {
    const c = text[i++] as string
    if (c === 'l' || c === 'X' || c === 'L') out.push('left')
    else if (c === 'c' || c === 'C') out.push('center')
    else if (c === 'r' || c === 'R') out.push('right')
    else if (c === 'p' || c === 'm' || c === 'b') {
      out.push('left')
      skipGroup()
    } else if (c === 'S' || c === 'd' || c === 'D') out.push('right')
    else if (c === '@' || c === '>' || c === '<' || c === '!') skipGroup()
  }
  return out
}

/** The width `\includegraphics` asks for, as a share of the text width; null when it names none. */
function imageWidth(options: string): number | null {
  const relative = /(?:^|,)\s*width\s*=\s*([\d.]*)\s*\\(?:linewidth|textwidth|columnwidth|hsize)/.exec(
    options,
  )
  if (relative) return clampShare(relative[1] === '' ? 1 : Number(relative[1]))
  const fixed = /(?:^|,)\s*width\s*=\s*([\d.]+)\s*(cm|mm|in|pt|em|ex|bp)/.exec(options)
  if (fixed) {
    const per: Record<string, number> = {
      cm: 1,
      mm: 0.1,
      in: 2.54,
      pt: 0.0351,
      bp: 0.0353,
      em: 0.42,
      ex: 0.18,
    }
    // A share of a 16 cm text block.
    return clampShare((Number(fixed[1]) * (per[fixed[2] as string] as number)) / 16)
  }
  const scale = /(?:^|,)\s*scale\s*=\s*([\d.]+)/.exec(options)
  return scale ? clampShare(Number(scale[1])) : null
}

const clampShare = (n: number) => (Number.isFinite(n) && n > 0 ? Math.min(1, Math.max(0.05, n)) : null)

/** A field's text without its TeX: enough to sort by and to fall back on. */
function texPlain(text: string): string {
  return text
    .replace(/\\[a-zA-Z]+\s*|\\./g, '')
    .replace(/[{}$]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Makes a field safe to read as LaTeX text: bare `&`, `_`, `#` and `%` are meant literally there. */
function field(text: string | undefined): string {
  if (!text) return ''
  if (text.includes('$')) return text.replace(/(^|[^\\])([&#%])/g, '$1\\$2')
  return text.replace(/(^|[^\\])([&_#%])/g, '$1\\$2')
}

/** One reference as LaTeX: authors, title, where it appeared, year, and a link. */
function formatEntry(entry: BibEntry): string {
  const f = entry.fields
  const names = bibNames(f.author ?? f.editor ?? '').map((a) =>
    a.last === 'others' ? 'et al.' : [a.first, a.last].filter(Boolean).join(' '),
  )
  let authors =
    names.length <= 2
      ? names.join(' and ')
      : `${names.slice(0, -1).join(', ')}${names[names.length - 1] === 'et al.' ? ' ' : ', and '}${names[names.length - 1]}`
  if (!f.author && f.editor && authors) authors += names.length > 1 ? ' (eds.)' : ' (ed.)'
  const parts: string[] = []
  if (authors) parts.push(field(authors))
  const title = field(f.title)
  const book = entry.type === 'book' || entry.type === 'phdthesis' || entry.type === 'mastersthesis'
  if (title) parts.push(book ? `\\emph{${title}}` : title)
  const where: string[] = []
  const venue = f.journal ?? f.journaltitle ?? f.booktitle
  if (venue) where.push(`${f.booktitle && !f.journal ? 'In ' : ''}\\emph{${field(venue)}}`)
  if (f.volume)
    where.push(
      `${field(f.volume)}${f.number ? `(${field(f.number)})` : ''}${f.pages ? `:${field(f.pages)}` : ''}`,
    )
  else if (f.pages) where.push(`pp. ${field(f.pages)}`)
  if (entry.type === 'phdthesis') where.push('PhD thesis')
  if (entry.type === 'mastersthesis') where.push("Master's thesis")
  if (entry.type === 'techreport') where.push(`Technical report${f.number ? ` ${field(f.number)}` : ''}`)
  const publisher = f.publisher ?? f.school ?? f.institution ?? f.organization
  if (publisher) where.push(field(publisher))
  if (f.howpublished && !f.howpublished.includes('\\url')) where.push(field(f.howpublished))
  if (f.eprint && /arxiv/i.test(`${f.archiveprefix ?? ''}${f.eprinttype ?? ''}${f.journal ?? ''}`) && !venue)
    where.push(`arXiv:${field(f.eprint)}`)
  const year = f.year ?? /\d{4}/.exec(f.date ?? '')?.[0]
  if (year) where.push(field(year))
  if (where.length > 0) parts.push(where.join(', '))
  let out = parts.map((p) => (/[.?!]$/.test(p) ? p : `${p}.`)).join(' ')
  const url = f.doi ? `https://doi.org/${f.doi.replace(/^https?:\/\/(dx\.)?doi\.org\//, '')}` : f.url
  if (url) out += ` \\url{${url}}`
  else if (f.howpublished?.includes('\\url')) out += ` ${f.howpublished}`
  return out
}

/** Reads a LaTeX source into the document the live preview draws. */
export function parseLatex(source: string, sources: LatexSources = {}): TexDoc {
  return new Parser(source, sources).parse()
}
