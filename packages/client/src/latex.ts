/** A TeX engine installed on this machine. */
export interface LatexEngine {
  /** `latexmk`, `tectonic`, `pdflatex`, `xelatex` or `lualatex`. */
  id: string
  label: string
  /** The first line the engine prints for `--version`; null when it wouldn't say. */
  version: string | null
}

export interface LatexDiagnostic {
  severity: 'error' | 'warning'
  message: string
  /** Relative to the repository, with `/`; null with a line means the compiled file, null without one means unknown. */
  file: string | null
  line: number | null
}

/** One compile. TeX carries on past most errors, so a build can have both a PDF and errors. */
export interface LatexBuild {
  /** A PDF was produced. */
  ok: boolean
  /** The engine that ran, and the TeX program it used (`pdflatex`, `xelatex`, `lualatex`, `tectonic`). */
  engine: string
  program: string
  durationMs: number
  /** The PDF, when there is one. */
  pdf: Uint8Array | null
  diagnostics: LatexDiagnostic[]
  /** The end of the engine's log. */
  log: string
  /** The build ran out of time and was stopped. */
  timedOut: boolean
}

/**
 * Compiles LaTeX with a TeX engine on this machine, for the code editor. The desktop shell provides it: the
 * engine runs with shell escape off, reads the repository and writes only to a build folder outside it.
 * Absent on the web and on phones, where the editor's own live preview is all there is.
 */
export interface LatexHost {
  /** The engines found, best first; empty when none is installed. */
  engines(): Promise<LatexEngine[]>
  /**
   * Compiles `path` (a `.tex` file in the repository at `root`) as it is on disk. `engine` picks one of
   * `engines()`; null takes the best. Rejects when nothing could be built at all (no engine, not a TeX file);
   * a build that ran and failed resolves with `ok: false` and says why in `diagnostics`.
   */
  compile(root: string, path: string, engine: string | null): Promise<LatexBuild>
}
