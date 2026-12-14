import { describe, expect, it } from 'vitest'
import { astraHostedEndpoint, viorantEndpointProblem } from '../src'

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

describe('astraHostedEndpoint (mirrors the runner node)', () => {
  it("is true only for Astra's own agents", () => {
    for (const yes of [
      'https://agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io',
      'https://agent-13053616-635f-4ed1-ba43-27da2baf91aa.agents.viorant.io/',
      ' https://AGENT-3D956C05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io ',
    ])
      expect(astraHostedEndpoint(yes), yes).toBe(true)
    for (const no of [
      'https://agent-1234.agents.viorant.io',
      'http://agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io',
      'https://agent-3d956c05-15b0-4a75-b32a-a059ed97fb54.agents.viorant.io.evil.example',
      '',
    ])
      expect(astraHostedEndpoint(no), no).toBe(false)
  })
})
