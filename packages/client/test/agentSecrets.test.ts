import { describe, expect, it } from 'vitest'
import { viorantEndpointProblem } from '../src'

describe('viorantEndpointProblem (mirrors the runner node check)', () => {
  it('accepts hosts under agents.viorant.io', () => {
    for (const ok of [
      'https://agent-1.agents.viorant.io',
      'https://agent-1.agents.viorant.io/',
      'https://AGENT-1.Agents.Viorant.IO',
      'https://agent-1.agents.viorant.io:443',
      'https://a.b.agents.viorant.io/base',
    ]) {
      expect(viorantEndpointProblem(ok), ok).toBeNull()
    }
  })

  it('refuses anything else', () => {
    for (const bad of [
      'http://agent-1.agents.viorant.io',
      'https://agents.viorant.io',
      'https://agent-1.agents.viorant.io.evil.com',
      'https://evilagents.viorant.io',
      'https://agent-1.agents.viorant.io.',
      'https://evil.com/agent-1.agents.viorant.io',
      'https://user:pw@agent-1.agents.viorant.io',
      'https://agent-1.agents.viorant.io@evil.com',
      'https://agent-1.agents.viorant.io:8443',
      'https://agent-1.agents.viorant.io/?x=1',
      // An empty query or fragment: `URL` reports both as '', but the runner node refuses them.
      'https://agent-1.agents.viorant.io/?',
      'https://agent-1.agents.viorant.io/#',
      'https://127.0.0.1',
      'not a url',
      '',
    ]) {
      expect(viorantEndpointProblem(bad), bad).not.toBeNull()
    }
  })
})
