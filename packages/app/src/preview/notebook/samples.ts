import { toBase64 } from '@astra/client'
import { convergencePlot } from '../prose/samples'

/**
 * A notebook for the web demo's editor, written the way Jupyter writes one (sorted keys, one-space indent,
 * source as lists of lines), so the notebook view has every kind of cell and output to show: Markdown with
 * math, code with its execution counts, text, a table, a figure, a warning and an error with its traceback.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

const lines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

const sorted = (o: { [key: string]: Json }) =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)))

let ids = 0
const id = () => `a1b2c3${(++ids).toString(16).padStart(2, '0')}`

const markdown = (source: string) =>
  sorted({ cell_type: 'markdown', id: id(), metadata: {}, source: lines(source) })

const code = (count: number | null, source: string, outputs: Json[] = []) =>
  sorted({
    cell_type: 'code',
    execution_count: count,
    id: id(),
    metadata: {},
    outputs,
    source: lines(source),
  })

const stream = (name: 'stdout' | 'stderr', text: string) =>
  sorted({ name, output_type: 'stream', text: lines(text) })

const result = (count: number, data: { [mime: string]: Json }) =>
  sorted({ data, execution_count: count, metadata: {}, output_type: 'execute_result' })

const ESC = '\u001b'

const table = `<div>
<style scoped>
    .dataframe tbody tr th:only-of-type { vertical-align: middle; }
</style>
<table border="1" class="dataframe">
  <thead>
    <tr style="text-align: right;"><th></th><th>step</th><th>plain</th><th>momentum</th></tr>
  </thead>
  <tbody>
    <tr><th>0</th><td>0</td><td>1.000000</td><td>1.000000</td></tr>
    <tr><th>1</th><td>10</td><td>0.348678</td><td>0.107374</td></tr>
    <tr><th>2</th><td>20</td><td>0.121577</td><td>0.011529</td></tr>
    <tr><th>3</th><td>40</td><td>0.014781</td><td>0.000133</td></tr>
    <tr><th>4</th><td>80</td><td>0.000218</td><td>0.000000</td></tr>
  </tbody>
</table>
</div>`

const tablePlain = `   step     plain  momentum
0     0  1.000000  1.000000
1    10  0.348678  0.107374
2    20  0.121577  0.011529
3    40  0.014781  0.000133
4    80  0.000218  0.000000`

const traceback = [
  `${ESC}[0;31m---------------------------------------------------------------------------${ESC}[0m`,
  `${ESC}[0;31mValueError${ESC}[0m                                Traceback (most recent call last)`,
  `Cell ${ESC}[0;32mIn[6], line 1${ESC}[0m\n${ESC}[0;32m----> 1${ESC}[0m rate(kappa${ESC}[38;5;241m=${ESC}[39m${ESC}[38;5;241m0.5${ESC}[39m)`,
  `Cell ${ESC}[0;32mIn[2], line 3${ESC}[0m, in ${ESC}[0;36mrate${ESC}[0;34m(kappa)${ESC}[0m\n${ESC}[1;32m      2${ESC}[0m ${ESC}[38;5;28;01mif${ESC}[39;00m kappa ${ESC}[38;5;241m<${ESC}[39m ${ESC}[38;5;241m1${ESC}[39m:\n${ESC}[0;32m----> 3${ESC}[0m     ${ESC}[38;5;28;01mraise${ESC}[39;00m ${ESC}[38;5;167;01mValueError${ESC}[39;00m(${ESC}[38;5;124m"${ESC}[39m${ESC}[38;5;124mthe condition number is at least 1${ESC}[39m${ESC}[38;5;124m"${ESC}[39m)`,
  `${ESC}[0;31mValueError${ESC}[0m: the condition number is at least 1`,
]

/** The notebook's text, as Jupyter would save it. */
export function convergenceNotebook(): string {
  ids = 0
  const figure = toBase64(convergencePlot())
  const notebook = sorted({
    cells: [
      markdown(
        '# Gradient descent on a quadratic\n\nHow fast does the error shrink? For a quadratic with condition number $\\kappa$, plain gradient descent contracts the error by\n\n$$\\rho = \\frac{\\kappa - 1}{\\kappa + 1}$$\n\neach step, and heavy-ball momentum by about $1 - 2/\\sqrt{\\kappa}$.',
      ),
      markdown('## Setup'),
      code(
        1,
        'import numpy as np\nimport pandas as pd\nimport matplotlib.pyplot as plt\n\nnp.random.seed(7)',
      ),
      code(
        2,
        'def rate(kappa: float) -> float:\n    """The contraction factor of plain gradient descent."""\n    if kappa < 1:\n        raise ValueError("the condition number is at least 1")\n    return (kappa - 1) / (kappa + 1)\n\nkappa = 19.0\nprint(f"kappa = {kappa:.0f}, rate = {rate(kappa):.3f}")',
        [stream('stdout', 'kappa = 19, rate = 0.900\n')],
      ),
      markdown('## Results\n\nThe error after each step, starting from 1:'),
      code(
        3,
        'steps = np.array([0, 10, 20, 40, 80])\ntable = pd.DataFrame({\n    "step": steps,\n    "plain": rate(kappa) ** steps,\n    "momentum": (1 - 2 / np.sqrt(kappa)) ** (2 * steps),\n})\ntable',
        [result(3, { 'text/html': lines(table), 'text/plain': lines(tablePlain) })],
      ),
      code(
        4,
        'fig, ax = plt.subplots(figsize=(7.2, 4.2))\nax.semilogy(table.step, table.plain, "o-", label="plain")\nax.semilogy(table.step, table.momentum, "s-", label="momentum")\nax.legend()\nplt.show()',
        [
          stream(
            'stderr',
            '/tmp/ipykernel_4821/2211.py:3: RuntimeWarning: divide by zero encountered in log10\n  ax.semilogy(table.step, table.momentum, "s-", label="momentum")\n',
          ),
          sorted({
            data: { 'image/png': figure, 'text/plain': ['<Figure size 720x420 with 1 Axes>'] },
            metadata: {},
            output_type: 'display_data',
          }),
        ],
      ),
      markdown(
        'Momentum reaches $10^{-4}$ in about a quarter of the steps.\n\n| Method | Steps to $10^{-4}$ |\n| --- | ---: |\n| Plain | 88 |\n| Momentum | 21 |',
      ),
      code(5, 'rate(kappa=1.0)', [result(5, { 'text/plain': ['0.0'] })]),
      code(6, 'rate(kappa=0.5)', [
        sorted({
          ename: 'ValueError',
          evalue: 'the condition number is at least 1',
          output_type: 'error',
          traceback,
        }),
      ]),
      markdown('## Next\n\n- [ ] Try Nesterov momentum\n- [x] Check the rate against the paper'),
      code(null, '# A step size that adapts to the curvature'),
    ],
    metadata: sorted({
      kernelspec: { display_name: 'Python 3 (ipykernel)', language: 'python', name: 'python3' },
      language_info: sorted({
        codemirror_mode: { name: 'ipython', version: 3 },
        file_extension: '.py',
        mimetype: 'text/x-python',
        name: 'python',
        nbconvert_exporter: 'python',
        pygments_lexer: 'ipython3',
        version: '3.12.4',
      }),
    }),
    nbformat: 4,
    nbformat_minor: 5,
  })
  return `${JSON.stringify(notebook, null, 1)}\n`
}
