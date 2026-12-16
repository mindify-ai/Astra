import { zlibSync } from 'fflate'

/**
 * A short paper and a page of notes for the web demo's editor, so the Markdown and LaTeX previews have
 * something to typeset: a document with an included section, a bibliography, a table, a figure and math.
 */

const paper = String.raw`\documentclass[11pt]{article}
\usepackage{amsmath,amssymb,amsthm}
\usepackage{graphicx}
\usepackage{booktabs}
\usepackage{hyperref}

\newcommand{\R}{\mathbb{R}}
\newcommand{\norm}[1]{\left\lVert #1 \right\rVert}
\newtheorem{theorem}{Theorem}[section]
\newtheorem{lemma}[theorem]{Lemma}

\title{How Fast Does Gradient Descent Converge on a Quadratic?}
\author{Ada Byron \and Leonhard Euler}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
We work through the textbook case: gradient descent on a strongly convex quadratic. The error shrinks by a
fixed factor each step, and that factor depends only on the condition number. A momentum term improves the
factor from $1 - 1/\kappa$ to about $1 - 2/\sqrt{\kappa}$.
\end{abstract}

\tableofcontents

\section{Setting}\label{sec:setting}

Let $A \in \R^{n \times n}$ be symmetric with eigenvalues in $[\mu, L]$, where $0 < \mu \le L$, and let
\begin{equation}\label{eq:objective}
  f(x) = \tfrac{1}{2}\, x^{\top} A x - b^{\top} x .
\end{equation}
The minimiser $x^\star$ solves $A x^\star = b$, and $\kappa = L / \mu$ is the \emph{condition number}.
Background is in \cite{boyd2004,nesterov2004}.

\input{sections/method}

\section{Numbers}\label{sec:numbers}

Table~\ref{tab:rates} compares the three methods for $\kappa = 100$, and Figure~\ref{fig:convergence} plots
the error bounds. The last column is the number of steps that shrink the bound by a factor of $10^{6}$.

\begin{table}[h]
  \centering
  \caption{Contraction per step for $\kappa = 100$.}\label{tab:rates}
  \begin{tabular}{lcr}
    \toprule
    Method & Factor per step & Steps for $10^{-6}$ \\
    \midrule
    Step $1/L$ & $1 - 1/\kappa = 0.990$ & 1375 \\
    Step $2/(L+\mu)$ & $(\kappa-1)/(\kappa+1) \approx 0.980$ & 691 \\
    Heavy ball \cite{polyak1964} & $(\sqrt{\kappa}-1)/(\sqrt{\kappa}+1) \approx 0.818$ & 69 \\
    \bottomrule
  \end{tabular}
\end{table}

\begin{figure}[h]
  \centering
  \includegraphics[width=0.8\linewidth]{figures/convergence}
  \caption{Error bound against the step count, on a logarithmic axis. From the top: step $1/L$, step
  $2/(L+\mu)$, and heavy ball.}\label{fig:convergence}
\end{figure}

\section{Remarks}

\begin{itemize}
  \item The bound in Theorem~\ref{thm:rate} is tight: start from an eigenvector for the eigenvalue $\mu$.
  \item The heavy-ball factor is asymptotic\footnote{The iteration matrix is not symmetric, so its norm can
  exceed its spectral radius for the first few steps.}; the other two hold at every step.
\end{itemize}

\bibliographystyle{plain}
\bibliography{refs}

\end{document}
`

const method = String.raw`% !TEX root = ../paper.tex
\section{Gradient descent}\label{sec:method}

Gradient descent with step $\alpha > 0$ iterates $x_{k+1} = x_k - \alpha \nabla f(x_k)$. For the
quadratic~\eqref{eq:objective} the error obeys a linear recursion:
\begin{align}
  x_{k+1} - x^\star &= x_k - x^\star - \alpha \left( A x_k - b \right) \nonumber \\
                    &= (I - \alpha A)(x_k - x^\star). \label{eq:recursion}
\end{align}

\begin{theorem}[Linear rate]\label{thm:rate}
With $\alpha = 1/L$, every iterate satisfies
\[
  \norm{x_k - x^\star} \le \left(1 - \frac{1}{\kappa}\right)^{k} \norm{x_0 - x^\star}.
\]
\end{theorem}

\begin{proof}
The eigenvalues of $I - A/L$ are $1 - \lambda_i / L$ with $\lambda_i \in [\mu, L]$, so they lie in
$[0,\, 1 - \mu/L]$. The matrix is symmetric, hence $\norm{I - A/L} = 1 - 1/\kappa$, and the claim follows
from~\eqref{eq:recursion} by induction on $k$.
\end{proof}

The step $\alpha = 2/(L+\mu)$ balances the two ends of the spectrum and gives the factor
$(\kappa - 1)/(\kappa + 1)$, the best a fixed step can do.
`

const refs = `@book{boyd2004,
  author    = {Boyd, Stephen and Vandenberghe, Lieven},
  title     = {Convex Optimization},
  publisher = {Cambridge University Press},
  year      = {2004}
}

@book{nesterov2004,
  author    = {Nesterov, Yurii},
  title     = {Introductory Lectures on Convex Optimization: A Basic Course},
  publisher = {Kluwer Academic Publishers},
  year      = {2004}
}

@article{polyak1964,
  author  = {Polyak, Boris T.},
  title   = {Some methods of speeding up the convergence of iteration methods},
  journal = {USSR Computational Mathematics and Mathematical Physics},
  volume  = {4},
  number  = {5},
  pages   = {1--17},
  year    = {1964}
}
`

const TICKS = '```'

const notes = `---
title: Writing notes
status: draft
---

# Writing in Astra

Markdown and LaTeX files open with their source on the left and the rendered page on the right. The page
follows what you type. **CODE**, **SPLIT** and **PREVIEW** in the status bar choose what shows.

## What renders

- GitHub-flavoured Markdown: tables, task lists, ~~strikethrough~~ and footnotes[^1]
- Math, inline like $e^{i\\pi} + 1 = 0$ and on its own line
- Code with highlighting
- Pictures from the repository

$$
\\lVert x_k - x^\\star \\rVert \\le \\left(1 - \\frac{1}{\\kappa}\\right)^{k} \\lVert x_0 - x^\\star \\rVert
$$

## Checklist

- [x] Draft the method section
- [x] Add the table of rates
- [ ] Replace the bound plot with measured runs

| Method       | Factor per step | Steps for 10⁻⁶ |
| ------------ | :-------------: | -------------: |
| Step 1/L     |      0.990      |           1375 |
| Step 2/(L+μ) |      0.980      |            691 |
| Heavy ball   |      0.818      |             69 |

## The step count

${TICKS}python
import math

def steps(factor: float, shrink: float = 1e-6) -> int:
    """Steps until the error bound has shrunk by \`shrink\`."""
    return math.ceil(math.log(shrink) / math.log(factor))

print(steps(0.99))  # 1375
${TICKS}

![Error bound against the step count](figures/convergence.png)

The paper itself is in [paper.tex](paper.tex): open it to see LaTeX typeset the same way. See
[what renders](#what-renders) for the list above.

[^1]: Like this one.
`

// ── The figure: three straight lines on a logarithmic axis, as a PNG ───────

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const b of bytes) c = (crcTable[(c ^ b) & 0xff] as number) ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

/** An RGB image as a PNG file. */
function png(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 2, 0, 0, 0], 8)
  const rows = new Uint8Array((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    rows.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1)
  }
  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', header),
    chunk('IDAT', zlibSync(rows)),
    chunk('IEND', new Uint8Array(0)),
  ]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** The convergence figure as a PNG: the paper, the notes and the notebook all show it. */
export function convergencePlot(): Uint8Array {
  const [w, h] = [720, 420]
  const rgb = new Uint8Array(w * h * 3).fill(255)
  const dot = (x: number, y: number, colour: readonly [number, number, number], r: number) => {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const [px, py] = [Math.round(x) + dx, Math.round(y) + dy]
        if (px < 0 || py < 0 || px >= w || py >= h || dx * dx + dy * dy > r * r + 1) continue
        rgb.set(colour, (py * w + px) * 3)
      }
    }
  }
  const line = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    colour: readonly [number, number, number],
    r = 0,
  ) => {
    const steps = Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)))
    for (let i = 0; i <= steps; i++)
      dot(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, colour, r)
  }
  const box = { left: 60, right: w - 30, top: 30, bottom: h - 50 }
  const grey = [205, 205, 205] as const
  // One grid line per decade of error (1 down to 1e-6) and per 250 steps (0 to 1500).
  for (let d = 0; d <= 6; d++) {
    const y = box.top + ((box.bottom - box.top) * d) / 6
    line(box.left, y, box.right, y, grey)
  }
  for (let s = 0; s <= 6; s++) {
    const x = box.left + ((box.right - box.left) * s) / 6
    line(x, box.top, x, box.bottom, grey)
  }
  const ink = [40, 40, 40] as const
  line(box.left, box.top, box.left, box.bottom, ink, 1)
  line(box.left, box.bottom, box.right, box.bottom, ink, 1)
  const curves: [number, readonly [number, number, number]][] = [
    [0.99, [200, 80, 60]],
    [99 / 101, [70, 110, 200]],
    [9 / 11, [50, 150, 100]],
  ]
  for (const [factor, colour] of curves) {
    // The bound is factor^k: on a logarithmic axis, a straight line that stops at the plot's floor.
    const reach = Math.min(1500, (-6 * Math.LN10) / Math.log(factor))
    const depth = (-reach * Math.log(factor)) / Math.LN10
    line(
      box.left,
      box.top,
      box.left + ((box.right - box.left) * reach) / 1500,
      box.top + ((box.bottom - box.top) * depth) / 6,
      colour,
      2,
    )
  }
  return png(w, h, rgb)
}

/** The text samples, by path. */
export function proseSampleFiles(): Record<string, string> {
  return {
    'writing/notes.md': notes,
    'writing/paper.tex': paper,
    'writing/sections/method.tex': method,
    'writing/refs.bib': refs,
  }
}

/** The figure both samples show. */
export function proseSampleBinaryFiles(): Record<string, Uint8Array> {
  return { 'writing/figures/convergence.png': convergencePlot() }
}
