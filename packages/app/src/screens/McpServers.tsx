import {
  type AgentSecretsHost,
  agentSecretEnvVar,
  deleteMcpServer,
  formatCommandLine,
  type McpServer,
  type McpTransport,
  mcpFingerprint,
  mcpSecretName,
  mcpSecrets,
  mcpServerProblem,
  mcpValues,
  parseCommandLine,
  type State,
  saveMcpServer,
  setMcpServerEnabled,
  takesMcpServers,
} from '@astra/client'
import { Button, Eyebrow, Field, Select, Spec, Status, TextInput } from '@astra/ui'
import { useEffect, useState } from 'react'
import { useAstraState, useClient, useHost } from '../context'
import { connectedAgents, mcpServers as serversOf } from '../select'
import { Check } from '../shared/check'

/** One variable (stdio) or header (http) as typed. A secret's `value` is what was typed here, never saved in an op. */
interface ValueDraft {
  key: number
  name: string
  secret: boolean
  value: string
}

interface Draft {
  id?: string
  name: string
  type: McpTransport['type']
  commandLine: string
  url: string
  values: ValueDraft[]
}

let nextKey = 0
const blankValue = (): ValueDraft => ({ key: nextKey++, name: '', secret: true, value: '' })

const toTransport = (d: Draft): McpTransport => {
  const values = d.values
    .filter((v) => v.name.trim() !== '' || v.value !== '')
    .map((v) => ({ name: v.name.trim(), value: v.secret ? null : v.value }))
  if (d.type === 'http') return { type: 'http', url: d.url.trim(), headers: values }
  return { type: 'stdio', ...parseCommandLine(d.commandLine), env: values }
}

const toDraft = (m: McpServer): Draft => ({
  id: m.id,
  name: m.name,
  type: m.transport.type,
  commandLine: m.transport.type === 'stdio' ? formatCommandLine(m.transport.command, m.transport.args) : '',
  url: m.transport.type === 'http' ? m.transport.url : '',
  values: mcpValues(m.transport).map((v) => ({
    key: nextKey++,
    name: v.name,
    secret: v.value === null,
    value: v.value ?? '',
  })),
})

/** What a server runs or where it is, on one line. */
const target = (t: McpTransport) => (t.type === 'stdio' ? formatCommandLine(t.command, t.args) : t.url)

/**
 * For each server, the secrets this machine's keychain has no value for (the desktop app only; elsewhere it
 * is empty, since a browser or phone can't see a runner node's secrets).
 */
function useMissingSecrets(
  servers: State['mcpServers'],
  secrets: AgentSecretsHost | undefined,
  saved: number,
): Record<string, string[]> {
  const [missing, setMissing] = useState<Record<string, string[]>>({})
  // `saved` counts the secrets typed here: checking again after each one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `saved` is the re-check trigger
  useEffect(() => {
    if (!secrets) return
    let live = true
    void (async () => {
      const out: Record<string, string[]> = {}
      for (const server of Object.values(servers)) {
        const without: string[] = []
        for (const name of mcpSecrets(server.transport)) {
          const has = await secrets.has(mcpSecretName(server.transport, name)).catch(() => true)
          if (!has) without.push(name)
        }
        if (without.length > 0) out[server.id] = without
      }
      if (live) setMissing(out)
    })()
    return () => {
      live = false
    }
  }, [servers, secrets, saved])
  return missing
}

/**
 * MCP servers the workspace offers its agents. Shared with the workspace; each runner node hands the enabled
 * ones to the agent sessions it starts over ACP. Secret values are typed per machine and never synced.
 */
export function McpServersSection() {
  const s = useAstraState()
  const client = useClient()
  const secrets = useHost().agentSecrets
  const list = serversOf(s)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(0)
  const missing = useMissingSecrets(s.mcpServers, secrets, saved)
  const takers = connectedAgents(s)
    .filter(takesMcpServers)
    .map((a) => a.name)

  const transport = draft ? toTransport(draft) : null
  const problem =
    draft && transport
      ? mcpServerProblem(
          { name: draft.name, transport },
          list.filter((o) => o.id !== draft.id),
        )
      : null

  const setValue = (key: number, change: Partial<ValueDraft>) =>
    draft &&
    setDraft({ ...draft, values: draft.values.map((v) => (v.key === key ? { ...v, ...change } : v)) })

  /** Forgets the values this machine keeps for a transport's secrets. */
  const forget = async (t: McpTransport) => {
    if (!secrets) return
    for (const name of mcpSecrets(t)) await secrets.set(mcpSecretName(t, name), '')
  }

  const save = async () => {
    if (!draft || !transport || problem) return
    const before = draft.id ? s.mcpServers[draft.id]?.transport : undefined
    if (secrets) {
      try {
        for (const v of draft.values)
          if (v.secret && v.name.trim() && v.value.trim())
            await secrets.set(mcpSecretName(transport, v.name), v.value)
        // A changed command, URL or value gives its secrets new names: the old values are of no use now.
        if (before && mcpFingerprint(before) !== mcpFingerprint(transport)) await forget(before)
      } catch (e) {
        setError(`Could not save the value: ${e instanceof Error ? e.message : String(e)}`)
        return
      }
    }
    await saveMcpServer(client, { id: draft.id, name: draft.name, transport })
    setError(null)
    setDraft(null)
    setSaved((n) => n + 1)
  }

  const remove = async (m: McpServer) => {
    setConfirming(null)
    await forget(m.transport).catch(() => {})
    await deleteMcpServer(client, m.id)
  }

  return (
    <section aria-labelledby="mcp-servers" className="flex flex-col gap-2">
      <div className="flex items-center justify-between px-3">
        <Eyebrow as="h2" id="mcp-servers">
          MCP servers
        </Eyebrow>
        {draft ? null : (
          <Button
            variant="text"
            size="sm"
            onClick={() => {
              setError(null)
              setDraft({ name: '', type: 'stdio', commandLine: '', url: '', values: [] })
            }}
          >
            + New MCP server
          </Button>
        )}
      </div>
      <p className="m-0 px-3 text-ink-muted">
        Tools for your agents over the Model Context Protocol. A session gets the servers that are on when it
        starts, on agents that speak the Agent Client Protocol
        {takers.length > 0 ? `: ${takers.join(', ')}.` : '; none is connected yet.'} LangGraph, Viorant, plain
        commands and the built-in agent do not take MCP servers.
      </p>
      <div className="border-t border-line">
        {list.map((m) => {
          const without = missing[m.id] ?? []
          const secretNames = mcpSecrets(m.transport)
          return (
            <div
              key={m.id}
              className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-3 py-2"
            >
              <div className="flex min-w-0 flex-[1_1_280px] flex-col">
                <span className="flex flex-wrap items-baseline gap-x-3">
                  <Check checked={m.enabled} onChange={(on) => void setMcpServerEnabled(client, m.id, on)}>
                    <b className="font-medium">{m.name}</b>
                  </Check>
                  <Spec>{m.transport.type === 'stdio' ? 'COMMAND' : 'HTTP'}</Spec>
                </span>
                <span className="truncate pl-6 font-mono text-[13px] text-ink-muted">
                  {target(m.transport)}
                </span>
                {secretNames.length > 0 && !secrets ? (
                  <Spec className="pl-6">NEEDS {secretNames.join(', ')} ON EACH RUNNER NODE</Spec>
                ) : null}
              </div>
              {!m.enabled ? (
                <Status tone="idle">Off</Status>
              ) : without.length > 0 ? (
                <Status tone="needsYou">Needs {without.join(', ')} on this machine</Status>
              ) : (
                <Status tone="success">On</Status>
              )}
              <div className="flex gap-1">
                <Button
                  variant="text"
                  size="sm"
                  aria-label={`Edit ${m.name}`}
                  onClick={() => {
                    setError(null)
                    setDraft(toDraft(m))
                  }}
                >
                  Edit
                </Button>
                {confirming === m.id ? (
                  <>
                    <Button variant="outline" size="sm" onClick={() => void remove(m)}>
                      Delete {m.name}
                    </Button>
                    <Button variant="text" size="sm" onClick={() => setConfirming(null)}>
                      Keep
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="text"
                    size="sm"
                    aria-label={`Delete ${m.name}`}
                    onClick={() => setConfirming(m.id)}
                  >
                    Delete
                  </Button>
                )}
              </div>
            </div>
          )
        })}
        {list.length === 0 && !draft ? (
          <p className="m-0 border-b border-line-subtle px-3 py-3 text-ink-muted">No MCP servers yet.</p>
        ) : null}
      </div>
      {draft && transport ? (
        <form
          aria-label={draft.id ? 'Edit MCP server' : 'New MCP server'}
          className="flex flex-col gap-3 border border-line bg-surface-raised p-4"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <div className="flex flex-wrap gap-3">
            <Field label="Name" className="flex-[1_1_180px]">
              {(id) => (
                <TextInput
                  id={id}
                  value={draft.name}
                  placeholder="github"
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              )}
            </Field>
            <Field label="Reached by" className="flex-[1_1_220px]">
              {(id) => (
                <Select
                  id={id}
                  value={draft.type}
                  onChange={(e) => setDraft({ ...draft, type: e.target.value as McpTransport['type'] })}
                >
                  <option value="stdio">A command the agent starts</option>
                  <option value="http">A URL (streamable HTTP)</option>
                </Select>
              )}
            </Field>
          </div>
          {draft.type === 'stdio' ? (
            <Field label="Command">
              {(id) => (
                <TextInput
                  id={id}
                  mono
                  value={draft.commandLine}
                  placeholder="npx -y @modelcontextprotocol/server-github"
                  onChange={(e) => setDraft({ ...draft, commandLine: e.target.value })}
                />
              )}
            </Field>
          ) : (
            <Field label="URL">
              {(id) => (
                <TextInput
                  id={id}
                  mono
                  value={draft.url}
                  placeholder="https://mcp.example.com/mcp"
                  onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                />
              )}
            </Field>
          )}
          <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
            <legend className="p-0 text-[13px] leading-5 text-ink-muted">
              {draft.type === 'stdio' ? 'Environment variables' : 'Headers'}
            </legend>
            {draft.values.map((v, i) => {
              const n = i + 1
              return (
                <div key={v.key} className="flex flex-wrap items-center gap-2">
                  <TextInput
                    aria-label={`Name ${n}`}
                    mono
                    className="flex-[1_1_160px]"
                    value={v.name}
                    placeholder={draft.type === 'stdio' ? 'GITHUB_TOKEN' : 'Authorization'}
                    onChange={(e) => setValue(v.key, { name: e.target.value })}
                  />
                  <Select
                    aria-label={`Kind ${n}`}
                    className="flex-[0_1_150px]"
                    value={v.secret ? 'secret' : 'plain'}
                    onChange={(e) => setValue(v.key, { secret: e.target.value === 'secret', value: '' })}
                  >
                    <option value="secret">Secret</option>
                    <option value="plain">Plain value</option>
                  </Select>
                  {v.secret && !secrets ? (
                    <Spec className="flex-[2_1_200px]">
                      {v.name.trim()
                        ? `SET ${agentSecretEnvVar(mcpSecretName(transport, v.name))} ON THE RUNNER NODE`
                        : 'KEPT ON EACH RUNNER NODE'}
                    </Spec>
                  ) : (
                    <TextInput
                      aria-label={`Value ${n}`}
                      mono
                      className="flex-[2_1_200px]"
                      type={v.secret ? 'password' : 'text'}
                      autoComplete="off"
                      spellCheck={false}
                      value={v.value}
                      placeholder={v.secret ? 'Kept on this machine only' : 'Shared with the workspace'}
                      onChange={(e) => setValue(v.key, { value: e.target.value })}
                    />
                  )}
                  <Button
                    variant="text"
                    size="sm"
                    aria-label={`Remove ${v.name.trim() || `row ${n}`}`}
                    onClick={() =>
                      setDraft({ ...draft, values: draft.values.filter((o) => o.key !== v.key) })
                    }
                  >
                    Remove
                  </Button>
                </div>
              )
            })}
            <Button
              variant="text"
              size="sm"
              className="self-start"
              onClick={() => setDraft({ ...draft, values: [...draft.values, blankValue()] })}
            >
              + Add {draft.type === 'stdio' ? 'variable' : 'header'}
            </Button>
          </fieldset>
          <Spec as="p" className="m-0">
            A secret is never synced: each runner node keeps its own value, tied to this exact{' '}
            {draft.type === 'stdio' ? 'command' : 'URL'}. Change the server and the value has to be typed
            again.
          </Spec>
          {error ? <Status tone="danger">{error}</Status> : null}
          {problem && (draft.name || draft.commandLine || draft.url) ? (
            <Status tone="needsYou">{problem}</Status>
          ) : null}
          <div className="flex gap-3">
            <Button type="submit" disabled={!!problem}>
              Save MCP server
            </Button>
            <Button variant="outline" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      <Spec as="p" className="m-0 px-3">
        ANYONE IN THE WORKSPACE CAN ADD A SERVER. IT RUNS WHERE THE AGENT RUNS, WITH THE AGENT'S ACCESS.
      </Spec>
    </section>
  )
}
