import type { LogLine } from './types'

/** What a hosted agent's run says: the answer, and what the agent did on the way. */
export interface AgentReply {
  text: string
  log: LogLine[]
}

/** What a run's event stream says when it has no final output. */
export const NO_ANSWER = 'The run ended without an answer.'

type RunEvent = Record<string, unknown>

/** The JSON objects in `body`, with only JSON whitespace (or nothing) between them; null for anything else. */
function jsonObjects(body: string): RunEvent[] | null {
  const out: RunEvent[] = []
  let i = 0
  for (;;) {
    while (i < body.length && ' \t\n\r'.includes(body.charAt(i))) i++
    if (i >= body.length) return out
    if (body.charAt(i) !== '{') return null
    const start = i
    let depth = 0
    let inString = false
    for (; i < body.length; i++) {
      const c = body.charAt(i)
      if (inString) {
        if (c === '\\') i++
        else if (c === '"') inString = false
      } else if (c === '"') inString = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) break
    }
    if (depth !== 0) return null
    i++
    try {
      out.push(JSON.parse(body.slice(start, i)) as RunEvent)
    } catch {
      return null
    }
  }
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

/** A tool as people read it: `server__tool` is `tool (server)`. */
function toolLabel(name: string): string {
  const at = name.indexOf('__')
  return at > 0 && at + 2 < name.length ? `${name.slice(at + 2)} (${name.slice(0, at)})` : name
}

/** The log line an event stands for, if any. */
function eventLine(event: RunEvent): LogLine | null {
  const tool = text(event.tool_name)
  switch (event.kind) {
    case 'task.tool_call':
      return tool ? { verb: 'call', target: toolLabel(tool) } : null
    case 'task.tool_result': {
      if (event.ok !== false || !tool) return null
      const reason = text(event.reason)
      return { verb: 'failed', target: reason ? `${toolLabel(tool)}: ${reason}` : toolLabel(tool) }
    }
    case 'memory.loaded': {
      const docs: unknown[] = Array.isArray(event.docs) ? event.docs : []
      const names = docs.flatMap((d) => text((d as { name?: unknown } | null)?.name) ?? [])
      return names.length > 0 ? { verb: 'memory', target: names.join(', ') } : null
    }
    default:
      return null
  }
}

/**
 * A reply that is a run's event stream: two or more JSON objects, each with a string `kind`, with only
 * whitespace (or nothing) between them. The text is the last non-blank `final_output` (else `NO_ANSWER`); tool
 * calls, failed tool results and loaded memory become log lines. Null for any other body.
 *
 * The runner node reads a hosted agent's reply this way before it writes the message
 * (`crates/astra-runtime/src/adapters/viorant.rs`, `run_events`); `fixtures/agent-reply-conformance.json` pins
 * both. Clients use it for messages a runner wrote before it did, which hold the stream itself.
 */
export function runEvents(body: string): AgentReply | null {
  const events = jsonObjects(body)
  if (!events || events.length < 2 || events.some((e) => typeof e.kind !== 'string')) return null
  let answer = NO_ANSWER
  for (let i = events.length - 1; i >= 0; i--) {
    const out = events[i]?.final_output
    if (typeof out === 'string' && out.trim() !== '') {
      answer = out
      break
    }
  }
  return { text: answer, log: events.flatMap((e) => eventLine(e) ?? []) }
}

/** A message body as people read it: a run's final output when the body is its event stream. */
export function replyText(body: string): string {
  return runEvents(body)?.text ?? body
}
