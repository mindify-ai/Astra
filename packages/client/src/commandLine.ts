/**
 * An agent's command line as typed on the Connect screen: words split on whitespace, with single or double
 * quotes keeping spaces in one word (`my-agent --name "two words"`). Empty words are never produced, so a stray
 * space can't become an empty argument.
 */
export function parseCommandLine(text: string): { command: string; args: string[] } {
  const words: string[] = []
  let word = ''
  let inWord = false
  let quote: '"' | "'" | null = null
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = null
      else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      inWord = true
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word)
      word = ''
      inWord = false
    } else {
      word += c
      inWord = true
    }
  }
  if (inWord) words.push(word)
  const [command = '', ...args] = words.filter((w) => w !== '')
  return { command, args }
}

/** The command line for `command args`, quoting words with spaces so `parseCommandLine` reads it back. */
export function formatCommandLine(command: string, args: string[]): string {
  return [command, ...args]
    .filter((w, i) => i === 0 || w !== '')
    .map((w) => (/[\s"']/.test(w) ? (w.includes('"') ? `'${w}'` : `"${w}"`) : w))
    .join(' ')
    .trim()
}

/**
 * Whether `command args` starts an Agent Client Protocol server (`opencode acp`, `gemini --experimental-acp`,
 * a `*-acp` bridge). The runner node uses the same rule (`speaks_acp` in astra-runtime) to run such a command as
 * ACP even when it was saved as a plain command.
 */
export function speaksAcp(command: string, args: string[]): boolean {
  const program = (command.trim().split(/[\\/]/).pop() ?? '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
  const words = args.map((a) => a.trim()).filter(Boolean)
  return (
    program.endsWith('-acp') ||
    (program === 'opencode' && words[0] === 'acp') ||
    words.some((a) => a === '--acp' || a === '--experimental-acp')
  )
}

/** Vendor CLIs that open a full-screen terminal app when run bare, and the ACP server to run in their place. */
const TERMINAL_APPS = new Map<string, { name: string; server: string; args: string[] }>([
  ['codex', { name: 'Codex', server: 'codex-acp', args: [] }],
  ['claude', { name: 'Claude Code', server: 'claude-agent-acp', args: [] }],
  ['gemini', { name: 'Gemini CLI', server: 'gemini', args: ['--experimental-acp'] }],
])

/**
 * The ACP server to run for `command args` when it is a vendor's terminal app started bare (`codex`, `claude`,
 * `gemini`), with the app's name. Agents run without a terminal, so `codex` on its own stops with "stdin is
 * not a terminal". The runner node applies the same rule (`acp_server_for` in astra-runtime). Null for anything
 * else, including a terminal app given arguments, which may be a one-shot mode (`codex exec`).
 */
export function acpServerFor(
  command: string,
  args: string[],
): { app: string; command: string; args: string[] } | null {
  if (args.some((a) => a.trim() !== '')) return null
  const program = (command.trim().split(/[\\/]/).pop() ?? '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
  const known = TERMINAL_APPS.get(program)
  if (!known) return null
  // `gemini` is its own ACP server: keep the path it was set up with.
  return {
    app: known.name,
    command: known.server === program ? command.trim() : known.server,
    args: [...known.args],
  }
}
