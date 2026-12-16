/**
 * The outputs of one run of a cell, built up from the kernel's messages (Jupyter's messaging protocol) into
 * what nbformat stores. They are written the way Jupyter writes them, so a notebook run here and one run in
 * Jupyter differ only in what the code printed: keys sorted, text as a list of lines, consecutive writes to
 * the same stream joined.
 */
import { type Json, type JsonObject, joinText, splitLines } from './notebook'

type Working =
  | { kind: 'stream'; name: string; text: string; json: JsonObject | null }
  | { kind: 'output'; json: JsonObject; displayId: string | null }

export interface RunOutputs {
  items: Working[]
  /** `clear_output(wait=True)` was asked: the outputs go when the next one arrives. */
  clearNext: boolean
}

export const emptyOutputs = (): RunOutputs => ({ items: [], clearNext: false })

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** A value from the kernel as JSON with its keys sorted, the way Jupyter writes a notebook. */
function sorted(value: unknown): Json {
  if (Array.isArray(value)) return value.map(sorted)
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort(compare)
        .map((k) => [k, sorted(value[k])]),
    )
  }
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return value
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const isJsonMime = (mime: string) => mime === 'application/json' || mime.endsWith('+json')

/** A MIME bundle as nbformat stores it: text as a list of lines, JSON as it is. */
function bundle(data: unknown): JsonObject {
  const out: JsonObject = {}
  if (!isObject(data)) return out
  for (const mime of Object.keys(data).sort(compare)) {
    const value = data[mime]
    out[mime] = typeof value === 'string' && !isJsonMime(mime) ? splitLines(value) : sorted(value)
  }
  return out
}

const metadata = (value: unknown): JsonObject => (isObject(value) ? (sorted(value) as JsonObject) : {})

function settle(run: RunOutputs) {
  if (!run.clearNext) return
  run.items = []
  run.clearNext = false
}

/**
 * Takes in one of the kernel's messages for this run. Returns whether the outputs changed (a message that
 * isn't an output, or changes nothing, doesn't).
 */
export function addMessage(run: RunOutputs, msgType: string, content: Record<string, unknown>): boolean {
  switch (msgType) {
    case 'stream': {
      const text = joinText(content.text)
      if (text === '') return false
      const name = typeof content.name === 'string' ? content.name : 'stdout'
      settle(run)
      const last = run.items[run.items.length - 1]
      if (last?.kind === 'stream' && last.name === name) {
        last.text += text
        last.json = null
      } else run.items.push({ kind: 'stream', name, text, json: null })
      return true
    }
    case 'display_data':
    case 'execute_result': {
      settle(run)
      const json: JsonObject = { data: bundle(content.data) }
      if (msgType === 'execute_result') {
        json.execution_count = typeof content.execution_count === 'number' ? content.execution_count : null
      }
      json.metadata = metadata(content.metadata)
      json.output_type = msgType
      const transient = isObject(content.transient) ? content.transient : {}
      const displayId = typeof transient.display_id === 'string' ? transient.display_id : null
      run.items.push({ kind: 'output', json, displayId })
      return true
    }
    case 'update_display_data': {
      const transient = isObject(content.transient) ? content.transient : {}
      const displayId = typeof transient.display_id === 'string' ? transient.display_id : null
      if (displayId === null) return false
      let changed = false
      for (const item of run.items) {
        if (item.kind !== 'output' || item.displayId !== displayId) continue
        item.json = { ...item.json, data: bundle(content.data), metadata: metadata(content.metadata) }
        changed = true
      }
      return changed
    }
    case 'error': {
      settle(run)
      run.items.push({
        kind: 'output',
        displayId: null,
        json: {
          ename: typeof content.ename === 'string' ? content.ename : 'Error',
          evalue: typeof content.evalue === 'string' ? content.evalue : '',
          output_type: 'error',
          traceback: Array.isArray(content.traceback)
            ? content.traceback.map((line) => (typeof line === 'string' ? line : ''))
            : [],
        },
      })
      return true
    }
    case 'clear_output': {
      if (content.wait === true) {
        run.clearNext = true
        return false
      }
      const had = run.items.length > 0
      run.items = []
      run.clearNext = false
      return had
    }
    default:
      return false
  }
}

/** The outputs as nbformat stores them. An output that didn't change is the same object as last time. */
export function outputsJson(run: RunOutputs): Json[] {
  return run.items.map((item) => {
    if (item.kind === 'output') return item.json
    item.json ??= { name: item.name, output_type: 'stream', text: splitLines(item.text) }
    return item.json
  })
}
