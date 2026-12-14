import { describe, expect, it } from 'vitest'
import fixture from '../../../fixtures/agent-reply-conformance.json'
import { replyText, runEvents } from '../src'

describe('a hosted agent run reply', () => {
  it('reads run events as the runner node does (fixtures/agent-reply-conformance.json)', () => {
    expect(fixture.cases.length).toBeGreaterThan(0)
    for (const c of fixture.cases) expect(runEvents(c.body), c.name).toEqual(c.reply)
  })

  it('leaves any other message body as it is', () => {
    expect(replyText('Routing is 12% faster.')).toBe('Routing is 12% faster.')
    expect(replyText('{"kind":"run.started"}\n{"kind":"run.completed","final_output":"Done."}')).toBe('Done.')
  })
})
