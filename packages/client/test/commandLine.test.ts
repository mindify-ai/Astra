import { describe, expect, it } from 'vitest'
import { formatCommandLine, parseCommandLine, speaksAcp } from '../src/commandLine'

describe('agent command lines', () => {
  it('never makes an empty argument out of stray spaces', () => {
    expect(parseCommandLine('opencode acp ')).toEqual({ command: 'opencode', args: ['acp'] })
    expect(parseCommandLine('  opencode   acp')).toEqual({ command: 'opencode', args: ['acp'] })
    expect(parseCommandLine('')).toEqual({ command: '', args: [] })
  })

  it('keeps quoted words together and reads its own output back', () => {
    const parsed = parseCommandLine(`my-agent --name "two words" 'it"s'`)
    expect(parsed).toEqual({ command: 'my-agent', args: ['--name', 'two words', 'it"s'] })
    expect(parseCommandLine(formatCommandLine(parsed.command, parsed.args))).toEqual(parsed)
    expect(formatCommandLine('opencode', ['acp', ''])).toBe('opencode acp')
  })

  it('knows an ACP server by its command line', () => {
    expect(speaksAcp('opencode', ['acp'])).toBe(true)
    expect(speaksAcp('/Users/me/.opencode/bin/opencode', ['acp'])).toBe(true)
    expect(speaksAcp('gemini', ['--experimental-acp'])).toBe(true)
    expect(speaksAcp('codex-acp', [])).toBe(true)
    expect(speaksAcp('opencode', ['run'])).toBe(false)
    expect(speaksAcp('python', ['agent.py', 'acp'])).toBe(false)
  })
})
