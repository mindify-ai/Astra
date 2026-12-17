import type { KernelEvent, KernelHost, KernelSpec } from '@astra/client'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { addMessage, emptyOutputs, outputsJson } from '../src/preview/notebook/execution'
import {
  type CellUpdate,
  closeKernel,
  closeKernels,
  kernelFor,
  NotebookKernel,
  pickKernel,
} from '../src/preview/notebook/kernel'
import { openNotebook, setExecution, viewOf, writeNotebook } from '../src/preview/notebook/notebook'
import { Preview } from '../src/preview/Preview'

/** A small notebook as Jupyter writes it: sorted keys, one-space indent, a trailing newline. */
const jupyter = (cells: unknown[]) =>
  `${JSON.stringify(
    {
      cells,
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python', version: '3.11.2' },
      },
      nbformat: 4,
      nbformat_minor: 5,
    },
    null,
    1,
  )}\n`

const code = (source: string[], outputs: unknown[] = [], count: number | null = null, id = 'c1') => ({
  cell_type: 'code',
  execution_count: count,
  id,
  metadata: {},
  outputs,
  source,
})

const small = () =>
  jupyter([
    { cell_type: 'markdown', id: 'm1', metadata: {}, source: ['# Title'] },
    code(['x = 1.0\n', 'print(x)'], [{ name: 'stdout', output_type: 'stream', text: ['old\n'] }], 7),
    code(['x * 2'], [], null, 'c2'),
  ])

const spec = (over: Partial<KernelSpec>): KernelSpec => ({
  id: 'env:/work/.venv/bin/python',
  label: 'Python 3.12 (.venv)',
  language: 'python',
  name: null,
  detail: '/work/.venv/bin/python',
  source: 'project',
  available: true,
  hint: null,
  ...over,
})

const venv = spec({})
const system = spec({
  id: 'env:/usr/bin/python3',
  label: 'Python 3.11 (/usr/bin/python3)',
  detail: '/usr/bin/python3',
  source: 'machine',
})
const rKernel = spec({
  id: 'spec:/k/ir',
  label: 'R',
  language: 'r',
  name: 'ir',
  detail: '/k/ir',
  source: 'installed',
})

interface FakeSession {
  kernel: string
  root: string
  path: string
  emit: (event: KernelEvent) => void
  executed: { request: string; code: string }[]
  interrupts: number
  restarts: number
  closed: boolean
}

/** A kernel host that records what it is asked and lets a test speak as the kernel. */
function fakeHost(kernels: KernelSpec[] = [venv, system]) {
  const sessions: FakeSession[] = []
  let looked = 0
  const host: KernelHost = {
    kernels: async () => {
      looked++
      return kernels
    },
    start: async ({ root, path, kernel, onEvent }) => {
      const session: FakeSession = {
        kernel,
        root,
        path,
        emit: onEvent,
        executed: [],
        interrupts: 0,
        restarts: 0,
        closed: false,
      }
      sessions.push(session)
      return {
        execute: (request, source) => session.executed.push({ request, code: source }),
        interrupt: () => {
          session.interrupts++
        },
        restart: () => {
          session.restarts++
        },
        close: () => {
          session.closed = true
        },
      }
    },
  }
  return { host, sessions, looked: () => looked }
}

const ready = (s: FakeSession) =>
  s.emit({ type: 'ready', language: 'python', version: '3.12.4', displayName: 'Python 3 (ipykernel)' })
const iopub = (s: FakeSession, request: string | null, msgType: string, content: Record<string, unknown>) =>
  s.emit({ type: 'iopub', request, msgType, content })
const status = (s: FakeSession, request: string | null, state: 'busy' | 'idle') =>
  iopub(s, request, 'status', { execution_state: state })

/** The kernel's side of one run that prints and returns. */
function answer(s: FakeSession, request: string, count: number, printed: string, result?: string) {
  status(s, request, 'busy')
  iopub(s, request, 'execute_input', { execution_count: count })
  if (printed) iopub(s, request, 'stream', { name: 'stdout', text: printed })
  if (result !== undefined) {
    iopub(s, request, 'execute_result', {
      data: { 'text/plain': result },
      metadata: {},
      execution_count: count,
    })
  }
  status(s, request, 'idle')
  s.emit({ type: 'reply', request, status: 'ok', executionCount: count })
}

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  closeKernels('/work')
})

describe('a run’s outputs', () => {
  it('are stored the way Jupyter stores them', () => {
    const run = emptyOutputs()
    expect(addMessage(run, 'status', { execution_state: 'busy' })).toBe(false)
    expect(addMessage(run, 'stream', { name: 'stdout', text: 'a\nb' })).toBe(true)
    expect(addMessage(run, 'stream', { name: 'stdout', text: 'c\n' })).toBe(true)
    expect(addMessage(run, 'stream', { name: 'stderr', text: 'warn\n' })).toBe(true)
    expect(addMessage(run, 'stream', { name: 'stdout', text: '' })).toBe(false)
    addMessage(run, 'display_data', {
      metadata: { 'image/png': { width: 2, height: 1 } },
      data: { 'text/plain': '<Figure>', 'image/png': 'iVBOR\n', 'application/json': { b: 1, a: [2] } },
      transient: { display_id: 'd1' },
    })
    addMessage(run, 'execute_result', { execution_count: 3, data: { 'text/plain': '42' }, metadata: {} })
    addMessage(run, 'error', { ename: 'ValueError', evalue: 'no', traceback: ['line 1', 'line 2'] })
    const outputs = outputsJson(run)
    expect(outputs).toEqual([
      { name: 'stdout', output_type: 'stream', text: ['a\n', 'bc\n'] },
      { name: 'stderr', output_type: 'stream', text: ['warn\n'] },
      {
        data: { 'application/json': { a: [2], b: 1 }, 'image/png': ['iVBOR\n'], 'text/plain': ['<Figure>'] },
        metadata: { 'image/png': { height: 1, width: 2 } },
        output_type: 'display_data',
      },
      { data: { 'text/plain': ['42'] }, execution_count: 3, metadata: {}, output_type: 'execute_result' },
      { ename: 'ValueError', evalue: 'no', output_type: 'error', traceback: ['line 1', 'line 2'] },
    ])
    // Keys in Jupyter's order (sorted), so a notebook run here diffs cleanly against one run there.
    expect(JSON.stringify(outputs[2])).toBe(
      '{"data":{"application/json":{"a":[2],"b":1},"image/png":["iVBOR\\n"],"text/plain":["<Figure>"]},"metadata":{"image/png":{"height":1,"width":2}},"output_type":"display_data"}',
    )
    // An output that didn't change is the same object the next time: its view isn't drawn again.
    addMessage(run, 'stream', { name: 'stdout', text: 'more\n' })
    const again = outputsJson(run)
    expect(again[0]).toBe(outputs[0])
    expect(again[2]).toBe(outputs[2])
    expect(again).toHaveLength(6)
  })

  it('are cleared and updated in place when the kernel says so', () => {
    const run = emptyOutputs()
    addMessage(run, 'stream', { name: 'stdout', text: '10%\n' })
    // clear_output(wait=True): the old output stays until the next one arrives.
    expect(addMessage(run, 'clear_output', { wait: true })).toBe(false)
    expect(outputsJson(run)).toHaveLength(1)
    addMessage(run, 'stream', { name: 'stdout', text: '20%\n' })
    expect(outputsJson(run)).toEqual([{ name: 'stdout', output_type: 'stream', text: ['20%\n'] }])
    expect(addMessage(run, 'clear_output', { wait: false })).toBe(true)
    expect(outputsJson(run)).toEqual([])
    expect(addMessage(run, 'clear_output', {})).toBe(false)

    addMessage(run, 'display_data', { data: { 'text/plain': 'one' }, transient: { display_id: 'p' } })
    addMessage(run, 'display_data', { data: { 'text/plain': 'other' } })
    expect(
      addMessage(run, 'update_display_data', {
        data: { 'text/plain': 'two' },
        transient: { display_id: 'p' },
      }),
    ).toBe(true)
    expect(
      addMessage(run, 'update_display_data', { data: { 'text/plain': 'x' }, transient: { display_id: 'q' } }),
    ).toBe(false)
    expect(outputsJson(run).map((o) => (o as { data: unknown }).data)).toEqual([
      { 'text/plain': ['two'] },
      { 'text/plain': ['other'] },
    ])
  })

  it('are written into their cell only, in the file’s own layout', () => {
    const text = small()
    const nb = openNotebook(text)
    const key = (nb.cells[2] as { key: string }).key
    const run = emptyOutputs()
    addMessage(run, 'execute_result', { execution_count: 4, data: { 'text/plain': '2.0' }, metadata: {} })
    const next = setExecution(nb, key, 4, outputsJson(run))
    const written = writeNotebook(next)
    const cells = JSON.parse(written.text).cells
    expect(cells[2]).toMatchObject({
      execution_count: 4,
      outputs: [
        { data: { 'text/plain': ['2.0'] }, execution_count: 4, metadata: {}, output_type: 'execute_result' },
      ],
    })
    // What Jupyter would have written for the same run: only that cell differs from the file.
    const expected = jupyter([
      { cell_type: 'markdown', id: 'm1', metadata: {}, source: ['# Title'] },
      code(['x = 1.0\n', 'print(x)'], [{ name: 'stdout', output_type: 'stream', text: ['old\n'] }], 7),
      code(
        ['x * 2'],
        [
          {
            data: { 'text/plain': ['2.0'] },
            execution_count: 4,
            metadata: {},
            output_type: 'execute_result',
          },
        ],
        4,
        'c2',
      ),
    ])
    expect(written.text).toBe(expected)
    // The same result again changes nothing; a Markdown cell has nothing to set.
    expect(setExecution(next, key, 4, outputsJson(run))).toBe(next)
    expect(setExecution(nb, (nb.cells[0] as { key: string }).key, 1, [])).toBe(nb)
  })
})

describe('choosing a kernel', () => {
  it('prefers the project’s environment, then this machine’s Python', () => {
    expect(pickKernel([venv, system, rKernel], { name: 'python3', language: 'python' })).toBe(venv.id)
    expect(pickKernel([system, rKernel], { name: 'python3', language: 'python' })).toBe(system.id)
    expect(pickKernel([spec({ available: false }), system], { name: null, language: 'python' })).toBe(
      system.id,
    )
    expect(pickKernel([], { name: 'python3', language: 'python' })).toBeNull()
    expect(pickKernel([rKernel], null)).toBeNull()
  })

  it('follows the kernel a notebook names, and its language', () => {
    const named = spec({ id: 'spec:/k/lab', label: 'Lab', name: 'lab', source: 'installed' })
    expect(pickKernel([venv, named], { name: 'lab', language: 'python' })).toBe(named.id)
    expect(pickKernel([venv, rKernel], { name: 'ir', language: 'r' })).toBe(rKernel.id)
    expect(pickKernel([venv, rKernel], { name: 'r-4.3', language: 'R' })).toBe(rKernel.id)
    // An R notebook is not offered Python.
    expect(pickKernel([venv], { name: 'ir', language: 'r' })).toBeNull()
  })
})

describe('a notebook’s kernel', () => {
  const collect = (kernel: NotebookKernel) => {
    const updates: CellUpdate[] = []
    kernel.attach((batch) => updates.push(...batch))
    return updates
  }

  it('starts on the first run, queues cells in order and reports what each gives', async () => {
    const { host, sessions } = fakeHost()
    const kernel = new NotebookKernel(host, '/work', 'nb/a.ipynb')
    const updates = collect(kernel)
    kernel.load({ name: 'python3', language: 'python' })
    await tick(0)
    expect(kernel.getSnapshot().choice).toBe(venv.id)
    expect(kernel.getSnapshot().status).toBe('off')

    kernel.run([
      { key: 'k1', id: 'c1', code: 'print(1)' },
      { key: 'k2', id: 'c2', code: '   \n' },
      { key: 'k3', id: 'c3', code: 'x' },
    ])
    expect(kernel.getSnapshot().status).toBe('starting')
    expect([...kernel.getSnapshot().runs]).toEqual([
      ['k1', 'queued'],
      ['k3', 'queued'],
    ])
    await tick()
    const s = sessions[0] as FakeSession
    expect(s).toMatchObject({ kernel: venv.id, root: '/work', path: 'nb/a.ipynb' })
    expect(s.executed.map((e) => e.code)).toEqual(['print(1)', 'x'])
    // Every cell asked for is cleared, the empty one too.
    expect(updates.map((u) => [u.key, u.executionCount, u.outputs.length])).toEqual([
      ['k1', null, 0],
      ['k2', null, 0],
      ['k3', null, 0],
    ])
    // A cell that is already waiting isn't queued twice.
    kernel.run([{ key: 'k1', id: 'c1', code: 'print(1)' }])
    expect(s.executed).toHaveLength(2)

    ready(s)
    expect(kernel.getSnapshot()).toMatchObject({ status: 'idle', info: { language: 'python' } })
    updates.length = 0
    const [first, second] = s.executed.map((e) => e.request) as [string, string]
    status(s, first, 'busy')
    iopub(s, first, 'execute_input', { execution_count: 1 })
    expect(kernel.getSnapshot().status).toBe('busy')
    expect(kernel.getSnapshot().runs.get('k1')).toBe('running')
    iopub(s, first, 'stream', { name: 'stdout', text: '1\n' })
    await tick()
    expect(updates.at(-1)).toMatchObject({
      key: 'k1',
      executionCount: 1,
      outputs: [{ name: 'stdout', output_type: 'stream', text: ['1\n'] }],
    })
    status(s, first, 'idle')
    s.emit({ type: 'reply', request: first, status: 'ok', executionCount: 1 })
    expect([...kernel.getSnapshot().runs.keys()]).toEqual(['k3'])

    answer(s, second, 2, '', '5')
    await tick()
    expect(kernel.getSnapshot().runs.size).toBe(0)
    expect(kernel.getSnapshot().status).toBe('idle')
    expect(updates.at(-1)).toMatchObject({ key: 'k3', executionCount: 2 })
    expect(updates.at(-1)?.outputs).toHaveLength(1)
  })

  it('ends the runs an error stops, and waits for late outputs after a reply', async () => {
    const { host, sessions } = fakeHost()
    const kernel = new NotebookKernel(host, '/work', 'nb/a.ipynb')
    const updates = collect(kernel)
    kernel.load({ name: null, language: 'python' })
    await tick(0)
    kernel.run([
      { key: 'k1', id: null, code: '1/0' },
      { key: 'k2', id: null, code: 'print(2)' },
    ])
    await tick()
    const s = sessions[0] as FakeSession
    ready(s)
    const [first, second] = s.executed.map((e) => e.request) as [string, string]
    status(s, first, 'busy')
    iopub(s, first, 'execute_input', { execution_count: 1 })
    // The reply overtakes the traceback, which travels on another channel.
    s.emit({ type: 'reply', request: first, status: 'error', executionCount: 1 })
    expect(kernel.getSnapshot().runs.has('k1')).toBe(true)
    iopub(s, first, 'error', { ename: 'ZeroDivisionError', evalue: 'division by zero', traceback: ['tb'] })
    status(s, first, 'idle')
    expect(kernel.getSnapshot().runs.has('k1')).toBe(false)
    s.emit({ type: 'reply', request: second, status: 'aborted', executionCount: null })
    expect(kernel.getSnapshot().runs.size).toBe(0)
    await tick()
    const last = (key: string) => updates.filter((u) => u.key === key).at(-1)
    expect(last('k1')?.outputs).toEqual([
      { ename: 'ZeroDivisionError', evalue: 'division by zero', output_type: 'error', traceback: ['tb'] },
    ])
    expect(last('k2')).toMatchObject({ executionCount: null, outputs: [] })
  })

  it('interrupts, restarts and shuts down', async () => {
    const { host, sessions } = fakeHost()
    const kernel = new NotebookKernel(host, '/work', 'nb/a.ipynb')
    collect(kernel)
    kernel.load({ name: null, language: 'python' })
    await tick(0)
    kernel.interrupt()
    kernel.run([{ key: 'k1', id: null, code: 'while True: pass' }])
    await tick()
    const s = sessions[0] as FakeSession
    ready(s)
    status(s, s.executed[0]?.request ?? null, 'busy')
    kernel.interrupt()
    expect(s.interrupts).toBe(1)

    // A restart drops what was queued; what is run next waits for the new kernel.
    kernel.restart()
    expect(s.restarts).toBe(1)
    expect(kernel.getSnapshot()).toMatchObject({ status: 'restarting' })
    expect(kernel.getSnapshot().runs.size).toBe(0)
    kernel.run([{ key: 'k2', id: null, code: 'x' }])
    // What the old kernel still says is not about the new one.
    status(s, s.executed[0]?.request ?? null, 'idle')
    s.emit({ type: 'state', state: 'restarting' })
    expect(kernel.getSnapshot().status).toBe('restarting')
    expect([...kernel.getSnapshot().runs.keys()]).toEqual(['k2'])
    ready(s)
    expect(kernel.getSnapshot().status).toBe('idle')
    expect(s.executed.map((e) => e.code)).toEqual(['while True: pass', 'x'])

    kernel.shutdown()
    expect(s.closed).toBe(true)
    expect(kernel.getSnapshot()).toMatchObject({ status: 'off', error: null })
    // Its last words arrive after it was let go.
    s.emit({ type: 'exit', code: 0, stderr: '' })
    expect(kernel.getSnapshot().error).toBeNull()

    // The next run starts a new one.
    kernel.run([{ key: 'k3', id: null, code: 'y' }])
    await tick()
    expect(sessions).toHaveLength(2)
    expect(sessions[1]?.executed.map((e) => e.code)).toEqual(['y'])
  })

  it('says why a kernel stopped or couldn’t start, and runs again after it died', async () => {
    const { host, sessions } = fakeHost()
    const kernel = new NotebookKernel(host, '/work', 'nb/a.ipynb')
    kernel.load({ name: null, language: 'python' })
    await tick(0)
    await kernel.start()
    const first = sessions[0] as FakeSession
    first.emit({ type: 'failed', reason: 'noKernel', message: "No module named 'ipykernel'" })
    first.emit({ type: 'exit', code: 3, stderr: '' })
    expect(kernel.getSnapshot().status).toBe('off')
    expect(kernel.getSnapshot().error).toMatch(/no ipykernel.*pip install ipykernel/)

    await kernel.start()
    const second = sessions[1] as FakeSession
    ready(second)
    kernel.run([{ key: 'k1', id: null, code: 'import os; os._exit(1)' }])
    second.emit({ type: 'state', state: 'dead', message: 'The kernel stopped.' })
    expect(kernel.getSnapshot()).toMatchObject({ status: 'dead', error: 'The kernel stopped.' })
    expect(kernel.getSnapshot().runs.size).toBe(0)
    // Running a cell on a dead kernel restarts it first.
    kernel.run([{ key: 'k2', id: null, code: 'x' }])
    expect(second.restarts).toBe(1)
    expect(second.executed.at(-1)?.code).toBe('x')

    second.emit({ type: 'exit', code: 1, stderr: 'warning: noise\nFatal Python error: Aborted\n' })
    expect(kernel.getSnapshot()).toMatchObject({
      status: 'off',
      error: 'The kernel stopped unexpectedly. Fatal Python error: Aborted',
    })

    // A host that can't start anything says so.
    const broken: KernelHost = {
      kernels: async () => [venv],
      start: async () => {
        throw new Error('That Python environment is no longer there.')
      },
    }
    const other = new NotebookKernel(broken, '/work', 'nb/b.ipynb')
    other.load({ name: null, language: 'python' })
    await tick(0)
    other.run([{ key: 'k1', id: null, code: 'x' }])
    await tick()
    expect(other.getSnapshot()).toMatchObject({
      status: 'off',
      error: 'That Python environment is no longer there.',
    })
    expect(other.getSnapshot().runs.size).toBe(0)
  })

  it('keeps what a run gives while no view is showing, and changes kernel on request', async () => {
    const { host, sessions, looked } = fakeHost()
    const kernel = kernelFor(host, '/work', 'nb/a.ipynb')
    expect(kernelFor(host, '/work', 'nb/a.ipynb')).toBe(kernel)
    kernel.load({ name: null, language: 'python' })
    kernel.load({ name: null, language: 'python' })
    await tick(0)
    expect(looked()).toBe(1)
    kernel.run([{ key: 'k1', id: 'c1', code: 'print(1)' }])
    await tick()
    const s = sessions[0] as FakeSession
    ready(s)
    answer(s, s.executed[0]?.request as string, 1, 'late\n')
    await tick()
    // Nothing was listening: the result is waiting for the view.
    const updates: CellUpdate[] = []
    const detach = kernel.attach((batch) => updates.push(...batch))
    await tick()
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ key: 'k1', id: 'c1', executionCount: 1 })
    detach()

    // Another kernel: the running one is shut down and the chosen one started in its place.
    kernel.choose(system.id)
    expect(s.closed).toBe(true)
    await tick()
    expect(sessions[1]?.kernel).toBe(system.id)
    kernel.refresh()
    await tick(0)
    expect(looked()).toBe(2)
    expect(kernel.getSnapshot().choice).toBe(system.id)

    closeKernel('/work', 'nb/a.ipynb')
    expect(sessions[1]?.closed).toBe(true)
    expect(kernelFor(host, '/work', 'nb/a.ipynb')).not.toBe(kernel)
  })
})

/** The notebook view with its text held like the editor holds it, and a kernel to run on. */
function Harness({
  host,
  onText,
  initial = small(),
}: {
  host?: KernelHost
  onText?: (text: string) => void
  initial?: string
}) {
  const [text, setText] = useState(initial)
  return (
    <div className="flex h-[800px]">
      <Preview
        path="nb/demo.ipynb"
        text={text}
        onChange={(next) => {
          setText(next)
          onText?.(next)
        }}
        repository={{
          files: { list: async () => [], read: async () => '', write: async () => {} },
          root: '/work',
          epoch: 0,
          kernel: host,
        }}
      />
    </div>
  )
}

// The notebook view is loaded on first use. Load it before the tests, so that no test's wait includes the import:
// on a slow machine that alone takes longer than the second a test waits for the cells.
beforeAll(async () => {
  await import('../src/preview/notebook/NotebookView')
}, 60_000)

const cellsList = () => screen.findByRole('list', { name: 'Cells' })
const scroller = async () => (await cellsList()).parentElement?.parentElement as HTMLElement
const items = () => [...screen.getByRole('list', { name: 'Cells' }).children] as HTMLElement[]

describe('running a notebook', () => {
  it('runs the selected cell, shows it waiting, and writes what it gives into the file', async () => {
    const user = userEvent.setup()
    const { host, sessions } = fakeHost()
    const texts: string[] = []
    render(<Harness host={host} onText={(t) => texts.push(t)} />)
    const pane = await scroller()
    expect(await screen.findByRole('combobox', { name: 'Kernel' })).toBeTruthy()
    expect((screen.getByRole('combobox', { name: 'Kernel' }) as HTMLSelectElement).value).toBe(venv.id)
    expect(screen.getAllByText('KERNEL OFF').length).toBeGreaterThan(0)
    // A Markdown cell has nothing to run.
    expect(
      (screen.getByRole('button', { name: 'Run the selected cell (⇧ENTER)' }) as HTMLButtonElement).disabled,
    ).toBe(true)

    act(() => pane.focus())
    fireEvent.keyDown(pane, { key: 'ArrowDown' })
    await user.click(screen.getByRole('button', { name: 'Run the selected cell (⇧ENTER)' }))
    // The old output goes at once, and the cell shows it is waiting.
    expect(screen.queryByText('old', { selector: 'pre' })).toBeNull()
    expect(items()[1]?.textContent).toContain('[*]:')
    expect(items()[1]?.getAttribute('aria-label')).toBe('Cell 2, Code, queued')
    await waitFor(() => expect(sessions).toHaveLength(1))
    const s = sessions[0] as FakeSession
    await waitFor(() => expect(s.executed).toHaveLength(1))
    expect(s.executed[0]?.code).toBe('x = 1.0\nprint(x)')
    expect(s.path).toBe('nb/demo.ipynb')

    act(() => {
      ready(s)
      answer(s, s.executed[0]?.request as string, 1, '1.0\n')
    })
    expect(await screen.findByText('1.0', { selector: 'pre' })).toBeTruthy()
    expect(items()[1]?.textContent).toContain('[1]:')
    expect(screen.getAllByText('KERNEL IDLE').length).toBeGreaterThan(0)
    const cells = JSON.parse(texts.at(-1) as string).cells
    expect(cells[1]).toMatchObject({
      execution_count: 1,
      outputs: [{ name: 'stdout', output_type: 'stream', text: ['1.0\n'] }],
    })
    // Only that cell changed in the file.
    expect(texts.at(-1)).toBe(
      small().replace('"execution_count": 7', '"execution_count": 1').replace('"old\\n"', '"1.0\\n"'),
    )

    // Undo takes the run back: the old output and count return.
    fireEvent.keyDown(pane, { key: 'z' })
    expect(texts.at(-1)).toBe(small())
  })

  it('runs with Jupyter’s keys, from command mode and from a cell’s editor', async () => {
    const { host, sessions } = fakeHost()
    const texts: string[] = []
    render(<Harness host={host} onText={(t) => texts.push(t)} />)
    const pane = await scroller()
    await screen.findByRole('combobox', { name: 'Kernel' })
    act(() => pane.focus())
    fireEvent.keyDown(pane, { key: 'ArrowDown' })
    // ⇧ENTER runs and moves on.
    fireEvent.keyDown(pane, { key: 'Enter', shiftKey: true })
    expect(items()[2]?.getAttribute('aria-current')).toBe('true')
    // ⌘ENTER runs in place.
    fireEvent.keyDown(pane, { key: 'Enter', metaKey: true })
    expect(items()[2]?.getAttribute('aria-current')).toBe('true')
    await waitFor(() =>
      expect(sessions[0]?.executed.map((e) => e.code)).toEqual(['x = 1.0\nprint(x)', 'x * 2']),
    )
    const s = sessions[0] as FakeSession
    act(() => {
      ready(s)
      answer(s, s.executed[0]?.request as string, 1, '1.0\n')
      answer(s, s.executed[1]?.request as string, 2, '', '2.0')
    })
    expect(await screen.findByText('2.0', { selector: 'pre' })).toBeTruthy()

    // In a cell's editor: ⇧ENTER runs what was typed and, past the last cell, adds one to write in.
    fireEvent.keyDown(pane, { key: 'Enter' })
    const content = await screen.findByLabelText('Cell 3 (Code)')
    const { EditorView } = await import('@codemirror/view')
    const view = EditorView.findFromDOM(content)
    if (!view) throw new Error('no cell editor')
    act(() => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: ' + 1' } })
    })
    fireEvent.keyDown(content, { key: 'Enter', shiftKey: true })
    await waitFor(() => expect(s.executed.at(-1)?.code).toBe('x * 2 + 1'))
    expect(items()).toHaveLength(4)
    expect(await screen.findByLabelText('Cell 4 (Code)')).toBeTruthy()
  })

  it('runs every cell, interrupts, and restarts after a second press', async () => {
    const user = userEvent.setup()
    const { host, sessions } = fakeHost()
    render(<Harness host={host} />)
    const pane = await scroller()
    await screen.findByRole('combobox', { name: 'Kernel' })
    const interrupt = screen.getByRole('button', { name: 'Interrupt the kernel (I I)' }) as HTMLButtonElement
    expect(interrupt.disabled).toBe(true)

    await user.click(screen.getByRole('button', { name: 'Run every cell' }))
    await waitFor(() => expect(sessions[0]?.executed).toHaveLength(2))
    const s = sessions[0] as FakeSession
    act(() => {
      ready(s)
      status(s, s.executed[0]?.request as string, 'busy')
      iopub(s, s.executed[0]?.request as string, 'execute_input', { execution_count: 1 })
    })
    expect(screen.getAllByText('KERNEL BUSY').length).toBeGreaterThan(0)
    expect(items()[1]?.getAttribute('aria-label')).toBe('Cell 2, Code, running')
    expect(items()[2]?.getAttribute('aria-label')).toBe('Cell 3, Code, queued')
    await user.click(interrupt)
    expect(s.interrupts).toBe(1)
    // I I from the keyboard does the same.
    act(() => pane.focus())
    fireEvent.keyDown(pane, { key: 'i' })
    fireEvent.keyDown(pane, { key: 'i' })
    expect(s.interrupts).toBe(2)

    // A restart loses the kernel's memory: the first press only arms it.
    await user.click(screen.getByRole('button', { name: 'Restart the kernel (0 0)' }))
    expect(s.restarts).toBe(0)
    await user.click(screen.getByRole('button', { name: 'Restart the kernel now: its variables are lost' }))
    expect(s.restarts).toBe(1)
    expect(screen.getAllByText('KERNEL RESTARTING').length).toBeGreaterThan(0)
    expect(items()[1]?.getAttribute('aria-label')).toBe('Cell 2, Code, run 1')
    act(() => ready(s))

    await user.click(screen.getByRole('button', { name: 'Restart the kernel and run every cell' }))
    expect(s.restarts).toBe(2)
    expect(s.executed).toHaveLength(4)

    await user.click(screen.getByRole('button', { name: 'Shut the kernel down' }))
    expect(s.closed).toBe(true)
    expect(screen.getAllByText('KERNEL OFF').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Start the chosen kernel' })).toBeTruthy()
  })

  it('keeps its kernel and its cells while another tab shows', async () => {
    const user = userEvent.setup()
    const { host, sessions } = fakeHost()
    const texts: string[] = []
    const first = render(<Harness host={host} onText={(t) => texts.push(t)} />)
    const pane = await scroller()
    await screen.findByRole('combobox', { name: 'Kernel' })
    act(() => pane.focus())
    fireEvent.keyDown(pane, { key: 'ArrowDown' })
    await user.click(screen.getByRole('button', { name: 'Run the selected cell (⇧ENTER)' }))
    await waitFor(() => expect(sessions[0]?.executed).toHaveLength(1))
    const s = sessions[0] as FakeSession
    act(() => ready(s))
    const cleared = texts.at(-1) as string
    first.unmount()
    expect(s.closed).toBe(false)

    // The run finishes while the tab is away; the tab comes back with the text it left.
    answer(s, s.executed[0]?.request as string, 1, 'while away\n')
    await tick()
    const later: string[] = []
    render(<Harness host={host} initial={cleared} onText={(t) => later.push(t)} />)
    expect(await screen.findByText('while away', { selector: 'pre' })).toBeTruthy()
    expect(JSON.parse(later.at(-1) as string).cells[1].execution_count).toBe(1)
    expect(screen.getAllByText('KERNEL IDLE').length).toBeGreaterThan(0)
    expect(sessions).toHaveLength(1)
  })

  it('says what to install when there is no kernel, and offers none without a host', async () => {
    const user = userEvent.setup()
    const unready = spec({
      available: false,
      hint: '.venv has no ipykernel. Install it in that environment, then refresh.',
    })
    const found: KernelSpec[] = []
    const host: KernelHost = {
      kernels: async () => [...found],
      start: async () => {
        throw new Error('not here')
      },
    }
    const first = render(<Harness host={host} />)
    await cellsList()
    expect(await screen.findByText(/No Jupyter kernel was found/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Start the kernel' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    found.push(unready)
    await user.click(screen.getByRole('button', { name: 'Look for kernels again' }))
    expect(await screen.findByText(/\.venv has no ipykernel/)).toBeTruthy()
    const select = screen.getByRole('combobox', { name: 'Kernel' })
    expect((within(select).getByText(/not ready/) as HTMLOptionElement).disabled).toBe(true)
    first.unmount()
    closeKernels('/work')

    // The web and phones have no kernel: the notebook shows as it was saved.
    render(<Harness />)
    await cellsList()
    expect(screen.queryByRole('combobox', { name: 'Kernel' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Run every cell' })).toBeNull()
    expect(screen.getByText(/Cells run in the desktop app/)).toBeTruthy()
    expect(viewOf(openNotebook(small()).cells[1] as never).executionCount).toBe(7)
  })
})
