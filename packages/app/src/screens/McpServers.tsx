import {
  type AgentSecretsHost,
  agentSecretEnvVar,
  deleteMcpServer,
  formatCommandLine,
  isPresetTransport,
  MCP_REGISTRY_HOST,
  type McpPreset,
  type McpRegistry,
  type McpServer,
  type McpTransport,
  MIN_REGISTRY_QUERY,
  mcpFingerprint,
  mcpPresetGroups,
  mcpPresets,
  mcpSecretName,
  mcpSecrets,
  mcpServerProblem,
  mcpValues,
  OfficialMcpRegistry,
  parseCommandLine,
  type RegistryResults,
  type RegistryServer,
  type State,
  saveMcpServer,
  setMcpServerEnabled,
  takesMcpServers,
  unfilled,
} from '@astra/client'
import { Button, Eyebrow, Field, Select, Spec, Status, TextInput } from '@astra/ui'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { useAstraState, useClient, useHost } from '../context'
import { connectedAgents, mcpServers as serversOf } from '../select'
import { FromPlugin } from '../shared/fromPlugin'
import { type Desk, NEW } from './toolkit/desk'
import {
  Cell,
  EditorActions,
  Gallery,
  OutLink,
  Panel,
  Row,
  Rows,
  Section,
  Split,
  Toolbar,
  useTouch,
} from './toolkit/parts'

/** One variable (stdio) or header (http) as typed. A secret's `value` is what was typed here, never saved in an op. */
interface ValueDraft {
  key: number
  name: string
  secret: boolean
  value: string
}

export interface McpDraft {
  name: string
  type: McpTransport['type']
  commandLine: string
  url: string
  values: ValueDraft[]
}

let nextKey = 0
const blankValue = (): ValueDraft => ({ key: nextKey++, name: '', secret: true, value: '' })
const blank: McpDraft = { name: '', type: 'stdio', commandLine: '', url: '', values: [] }

const toTransport = (d: McpDraft): McpTransport => {
  const values = d.values
    .filter((v) => v.name.trim() !== '' || v.value !== '')
    .map((v) => ({ name: v.name.trim(), value: v.secret ? null : v.value }))
  if (d.type === 'http') return { type: 'http', url: d.url.trim(), headers: values }
  return { type: 'stdio', ...parseCommandLine(d.commandLine), env: values }
}

const toDraft = (m: Pick<McpServer, 'name' | 'transport'>): McpDraft => ({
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

const same = (a: McpDraft, b: McpDraft) => {
  const text = (d: McpDraft) =>
    JSON.stringify([d.name, d.type, d.commandLine, d.url, d.values.map((v) => [v.name, v.secret, v.value])])
  return text(a) === text(b)
}

/** What a server runs or where it is, on one line. */
export const mcpTarget = (t: McpTransport) =>
  t.type === 'stdio' ? formatCommandLine(t.command, t.args) : t.url
/** Forgets the values this machine keeps for a transport's secrets. */
export async function forgetMcpSecrets(secrets: AgentSecretsHost | undefined, t: McpTransport) {
  if (!secrets) return
  for (const name of mcpSecrets(t)) await secrets.set(mcpSecretName(t, name), '')
}
const reach = (t: McpTransport) => (t.type === 'stdio' ? 'COMMAND' : 'HTTP')

const names = new Intl.ListFormat('en', { type: 'conjunction' })

const presetKey = (p: McpPreset) => `preset:${p.presetId}`
const foundKey = (r: RegistryServer) => `registry:${r.id}`

const matches = (query: string, ...texts: string[]) => {
  const text = texts.join(' ').toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word))
}

/** Where a draft came from, when it wasn't written by hand. */
interface Source {
  label: string
  title: string
  description: string
  publisher: ReactNode
  note?: string
  url: string | null
  /** Parts of the command or URL that must be filled in before it can be saved. */
  fill: string[]
  optional: string[]
  /** Published by someone Astra doesn't know. */
  unknown?: boolean
}

const presetSource = (p: McpPreset): Source => ({
  label: 'Suggested server',
  title: p.title,
  description: p.description,
  publisher: `BY ${p.publisher}`,
  note: p.note,
  url: p.docs,
  fill: [],
  optional: [],
})
const registrySource = (r: RegistryServer): Source => ({
  label: 'From the MCP Registry',
  title: r.title,
  description: r.description,
  publisher: [r.publisher.known ? `BY ${r.publisher.known}` : null, r.publisher.verified, r.version]
    .filter(Boolean)
    .join(' · '),
  url: r.url,
  fill: r.fill,
  optional: r.optional,
  unknown: r.publisher.known === null,
})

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

type Search =
  | { state: 'idle' }
  | { state: 'searching' }
  | { state: 'done'; results: RegistryResults }
  | { state: 'failed'; why: string }

/** Searches the registry once a person stops typing; an answer to words since changed is thrown away. */
function useRegistrySearch(registry: McpRegistry, query: string): [Search, () => void] {
  const [search, setSearch] = useState<Search>({ state: 'idle' })
  const [tries, setTries] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tries` is the retry trigger
  useEffect(() => {
    if (query.length < MIN_REGISTRY_QUERY) {
      setSearch({ state: 'idle' })
      return
    }
    setSearch({ state: 'searching' })
    const abort = new AbortController()
    const timer = setTimeout(() => {
      registry.search(query, abort.signal).then(
        (results) => {
          if (!abort.signal.aborted) setSearch({ state: 'done', results })
        },
        (e: unknown) => {
          if (!abort.signal.aborted)
            setSearch({ state: 'failed', why: e instanceof Error ? e.message : String(e) })
        },
      )
    }, 300)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [registry, query, tries])
  return [search, () => setTries((n) => n + 1)]
}

/**
 * MCP servers the workspace offers its agents. Shared with the workspace; each runner node hands the enabled
 * ones to the agent sessions it starts over ACP. Secret values are typed per machine and never synced.
 */
export function McpServersTab({
  intro,
  desk,
  found,
  onFound,
}: {
  intro: ReactNode
  desk: Desk<McpDraft>
  /** The registry servers that were opened: their drafts outlive the search that found them. */
  found: Readonly<Record<string, RegistryServer>>
  onFound: (server: RegistryServer) => void
}) {
  const s = useAstraState()
  const client = useClient()
  const host = useHost()
  const secrets = host.agentSecrets
  const registry = useMemo(() => host.mcpRegistry ?? new OfficialMcpRegistry(), [host.mcpRegistry])
  const touch = useTouch()
  const list = serversOf(s)
  const [query, setQuery] = useState('')
  const [strangers, setStrangers] = useState(false)
  const [savedId, setSavedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saves, setSaves] = useState(0)
  const missing = useMissingSecrets(s.mcpServers, secrets, saves)
  const words = query.trim()
  const [search, retry] = useRegistrySearch(registry, words)
  const { drafts } = desk

  const chosen = desk.selected
  const exists =
    chosen !== null &&
    (chosen === NEW ||
      !!s.mcpServers[chosen] ||
      !!found[chosen] ||
      mcpPresets.some((p) => presetKey(p) === chosen))
  const first = mcpPresets[0]
  const selected = exists ? chosen : (list[0]?.id ?? (first ? presetKey(first) : NEW))
  /** What the list marks. A phone has nothing open until it is tapped. */
  const marked = touch && !exists ? null : selected
  const server = s.mcpServers[selected]
  const preset = mcpPresets.find((p) => presetKey(p) === selected)
  const result = found[selected]
  const source = preset ? presetSource(preset) : result ? registrySource(result) : undefined

  // What the form opens with. Kept while the server is the same, so its rows keep their keys.
  const initial = useMemo(() => {
    if (server) return toDraft(server)
    if (preset) return toDraft(preset)
    if (result?.transport) return toDraft({ name: result.name, transport: result.transport })
    return blank
  }, [server, preset, result])

  const select = (key: string | null) => {
    setError(null)
    desk.select(key)
  }
  const openPreset = (p: McpPreset) =>
    select(list.find((m) => isPresetTransport(p, m.transport))?.id ?? presetKey(p))
  const openResult = (r: RegistryServer) => {
    onFound(r)
    select(foundKey(r))
  }

  const save = async (draft: McpDraft) => {
    const transport = toTransport(draft)
    const before = server?.transport
    if (secrets) {
      try {
        for (const v of draft.values)
          if (v.secret && v.name.trim() && v.value.trim())
            await secrets.set(mcpSecretName(transport, v.name), v.value)
        // A changed command, URL or value gives its secrets new names: the old values are of no use now.
        if (before && mcpFingerprint(before) !== mcpFingerprint(transport))
          await forgetMcpSecrets(secrets, before)
      } catch (e) {
        setError(`Could not save the value: ${e instanceof Error ? e.message : String(e)}`)
        return
      }
    }
    const id = await saveMcpServer(client, { id: server?.id, name: draft.name, transport })
    desk.drop(selected)
    select(id)
    setSavedId(id)
    setSaves((n) => n + 1)
  }

  const remove = async (m: McpServer) => {
    desk.drop(m.id)
    select(null)
    await forgetMcpSecrets(secrets, m.transport).catch(() => {})
    await deleteMcpServer(client, m.id)
  }

  /** Straight from the gallery, when there is nothing to fill in; otherwise the form opens to say what is missing. */
  const add = async (p: McpPreset) => {
    if (mcpSecrets(p.transport).length > 0 || mcpServerProblem(p, list)) return openPreset(p)
    const id = await saveMcpServer(client, { name: p.name, transport: p.transport })
    select(id)
    setSavedId(id)
  }

  const mine = list.filter((m) => !words || matches(words, m.name, mcpTarget(m.transport)))
  const groups = mcpPresetGroups
    .map((g) => ({
      ...g,
      presets: mcpPresets.filter(
        (p) => p.group === g.id && (!words || matches(words, p.title, p.publisher, p.description, g.label)),
      ),
    }))
    .filter((g) => g.presets.length > 0)
  const fresh = drafts[NEW]
  // What the gallery already shows is not shown again as a find.
  const known =
    search.state === 'done'
      ? search.results.known.filter(
          ({ transport: t }) => !t || !groups.some((g) => g.presets.some((p) => isPresetTransport(p, t))),
        )
      : []

  const agents = connectedAgents(s)
  const takers = agents.filter(takesMcpServers).map((a) => a.name)
  const others = agents.filter((a) => !takesMcpServers(a)).map((a) => a.name)

  const serverStatus = (m: McpServer) => {
    const without = missing[m.id] ?? []
    if (!m.enabled) return <Status tone="idle">Off</Status>
    if (without.length > 0) return <Status tone="needsYou">Needs {without.join(', ')} on this machine</Status>
    return <Status tone="success">On</Status>
  }

  const results = (servers: RegistryServer[], label: string) => (
    <Gallery label={label}>
      {servers.map((r) => {
        const own =
          r.transport && list.find((m) => r.transport && mcpTarget(m.transport) === mcpTarget(r.transport))
        return (
          <Cell
            key={r.id}
            name={r.title}
            description={r.description}
            meta={r.publisher.known ? `BY ${r.publisher.known}` : r.publisher.verified}
            selected={marked === foundKey(r)}
            onSelect={() => (own ? select(own.id) : openResult(r))}
            added={!!own}
            action={{ label: 'Review', onClick: () => openResult(r) }}
          />
        )
      })}
    </Gallery>
  )

  return (
    <Split
      open={desk.selected !== null && exists}
      onClose={() => select(null)}
      panelLabel={source?.title ?? server?.name ?? 'New MCP server'}
      panel={
        result && !result.transport ? (
          <Unreachable key={selected} source={registrySource(result)} why={result.why} />
        ) : (
          <McpEditor
            key={selected}
            server={server}
            source={source}
            initial={initial}
            draft={drafts[selected]}
            others={list.filter((o) => o.id !== server?.id)}
            secrets={!!secrets}
            status={server ? serverStatus(server) : null}
            saved={savedId === selected}
            error={error}
            onEdit={(d) => {
              setSavedId(null)
              setError(null)
              if (same(d, initial) && selected !== NEW) desk.drop(selected)
              else desk.edit(selected, d)
            }}
            onDiscard={() => {
              desk.drop(selected)
              if (selected === NEW) select(null)
            }}
            onSave={save}
            onDelete={server ? () => void remove(server) : undefined}
          />
        )
      }
    >
      {intro}
      <div className="flex flex-col gap-2">
        <Toolbar
          label="Search MCP servers"
          placeholder="Search your servers, the gallery and the MCP Registry"
          query={query}
          onQuery={(q) => {
            setQuery(q)
            setStrangers(false)
          }}
          action="New MCP server"
          onAction={() => select(NEW)}
        />
        <p className="m-0 text-[13px] leading-5 text-ink-muted">
          What you type here is also searched for at {MCP_REGISTRY_HOST}.
        </p>
      </div>

      <Section id="your-servers" title="In your workspace">
        {takers.length > 0 ? (
          <p className="m-0 text-ink-muted">
            Given to {names.format(takers)} when a session starts.
            {others.length > 0
              ? ` ${names.format(others)} ${others.length === 1 ? 'does' : 'do'} not take MCP servers.`
              : ''}
          </p>
        ) : (
          <p className="m-0">
            <Status tone="needsYou">
              No connected agent takes MCP servers: connect one that speaks the Agent Client Protocol
            </Status>
          </p>
        )}
        <Rows>
          {fresh ? (
            <Row
              name={fresh.name.trim() || 'New MCP server'}
              status={<Status tone="needsYou">Not saved</Status>}
              selected={marked === NEW}
              onSelect={() => select(NEW)}
              enabled={null}
            />
          ) : null}
          {mine.map((m) => {
            const secretNames = mcpSecrets(m.transport)
            return (
              <Row
                key={m.id}
                name={m.name}
                tag={
                  <>
                    <Spec>{reach(m.transport)}</Spec>
                    <FromPlugin id={m.id} />
                  </>
                }
                detail={
                  <>
                    <span className="truncate font-mono text-[13px] leading-5 text-ink-muted">
                      {mcpTarget(m.transport)}
                    </span>
                    {secretNames.length > 0 && !secrets ? (
                      <Spec>NEEDS {secretNames.join(', ')} ON EACH RUNNER NODE</Spec>
                    ) : null}
                  </>
                }
                status={drafts[m.id] ? <Status tone="needsYou">Not saved</Status> : serverStatus(m)}
                selected={marked === m.id}
                onSelect={() => select(m.id)}
                enabled={m.enabled}
                onEnabled={(on) => void setMcpServerEnabled(client, m.id, on)}
              />
            )
          })}
        </Rows>
        {mine.length === 0 && !fresh ? (
          <p className="m-0 text-ink-muted">
            {list.length === 0
              ? 'No MCP servers yet. Add one from the gallery, search for one, or enter your own.'
              : `None of your servers match “${words}”.`}
          </p>
        ) : null}
        <p className="m-0 text-[13px] leading-5 text-ink-muted">
          Anyone in the workspace can add a server. It runs where the agent runs, with the agent’s access.
        </p>
      </Section>

      <Section id="mcp-gallery" title="Gallery">
        <div className="flex flex-col gap-8">
          {groups.map((g) => (
            <section key={g.id} aria-labelledby={`mcp-${g.id}`} className="flex flex-col gap-3">
              <h3 id={`mcp-${g.id}`} className="m-0 text-heading">
                {g.label}
              </h3>
              <Gallery label={g.label}>
                {g.presets.map((p) => {
                  const needs = mcpSecrets(p.transport).length > 0
                  return (
                    <Cell
                      key={p.presetId}
                      name={p.title}
                      description={p.description}
                      meta={needs ? `${p.publisher} · KEY` : p.publisher}
                      selected={marked === presetKey(p)}
                      onSelect={() => openPreset(p)}
                      added={list.some((m) => isPresetTransport(p, m.transport))}
                      action={{ label: needs ? 'Set up' : 'Add', onClick: () => void add(p) }}
                    />
                  )
                })}
              </Gallery>
            </section>
          ))}
          {groups.length === 0 ? (
            <p className="m-0 text-ink-muted">Nothing in the gallery matches “{words}”.</p>
          ) : null}
        </div>
      </Section>

      {search.state === 'idle' ? null : (
        <Section
          id="mcp-registry"
          title="From the MCP Registry"
          aside={
            <span role="status">
              {search.state === 'searching' ? <Status tone="working">Searching</Status> : null}
            </span>
          }
        >
          {search.state === 'failed' ? (
            <div className="flex flex-wrap items-center gap-4">
              <Status tone="danger">{search.why}</Status>
              <Button variant="text" size="sm" onClick={retry}>
                Try again
              </Button>
            </div>
          ) : null}
          {search.state === 'done' ? (
            <>
              {known.length > 0 ? (
                results(known, 'From publishers Astra knows')
              ) : (
                <p className="m-0 text-ink-muted">Nothing more for “{words}” from a publisher Astra knows.</p>
              )}
              {search.results.others.length === 0 ? null : strangers ? (
                <>
                  <p className="m-0 pt-3 text-ink-muted">
                    Anyone can publish to the registry. It checked that these publishers hold the address
                    shown, not that their servers are safe, or what their names suggest.
                  </p>
                  {results(search.results.others, 'From other publishers')}
                </>
              ) : (
                <Button variant="text" size="sm" className="self-start" onClick={() => setStrangers(true)}>
                  Show {search.results.others.length} from publishers Astra does not know
                </Button>
              )}
              {search.results.more ? <Spec>THE REGISTRY HAS MORE: ADD A WORD TO NARROW IT DOWN</Spec> : null}
            </>
          ) : null}
        </Section>
      )}
    </Split>
  )
}

function About({ source }: { source: Source }) {
  return (
    <div className="flex flex-col gap-3 border-b border-line pb-5">
      <p className="m-0 text-ink-muted">{source.description}</p>
      <p className="m-0 flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <Spec className="wrap-anywhere">{source.publisher}</Spec>
        {source.url ? <OutLink href={source.url}>Documentation</OutLink> : null}
      </p>
      {source.unknown ? (
        <Status tone="needsYou">
          Astra does not know this publisher: read its source before you save it
        </Status>
      ) : null}
      {source.note ? <p className="m-0 text-[13px] leading-5 wrap-anywhere">{source.note}</p> : null}
      {source.optional.length > 0 ? (
        <p className="m-0 text-[13px] leading-5 text-ink-muted wrap-anywhere">
          It can also take {names.format(source.optional)}.
        </p>
      ) : null}
    </div>
  )
}

/** A registry server Astra has no way to start or reach. */
function Unreachable({ source, why }: { source: Source; why: string | null }) {
  return (
    <Panel
      eyebrow={source.label}
      title={source.title}
      footer={<Status tone="danger">{why ?? 'Astra cannot reach this server'}</Status>}
    >
      <About source={source} />
    </Panel>
  )
}

function McpEditor({
  server,
  source,
  initial,
  draft,
  others,
  secrets,
  status,
  saved,
  error,
  onEdit,
  onDiscard,
  onSave,
  onDelete,
}: {
  /** Absent for one not saved yet. */
  server: McpServer | undefined
  source: Source | undefined
  initial: McpDraft
  /** What was typed and not saved. */
  draft: McpDraft | undefined
  others: McpServer[]
  /** Whether this machine keeps secrets: the desktop app does, a browser or phone does not. */
  secrets: boolean
  status: ReactNode
  saved: boolean
  error: string | null
  onEdit: (draft: McpDraft) => void
  onDiscard: () => void
  onSave: (draft: McpDraft) => Promise<void>
  onDelete?: () => void
}) {
  const size = useTouch() ? 'touch' : 'md'
  const value = draft ?? initial
  const transport = toTransport(value)
  const left = unfilled(transport, source?.fill ?? [])
  const problem = mcpServerProblem({ name: value.name, transport }, others)
  const blocked = problem ?? (left ? `Replace ${left} with your own` : null)
  const started = !!(value.name || value.commandLine || value.url)
  const ready = !blocked && (!server || !!draft)
  const setValue = (key: number, change: Partial<ValueDraft>) =>
    onEdit({ ...value, values: value.values.map((v) => (v.key === key ? { ...v, ...change } : v)) })
  return (
    <Panel
      eyebrow={source?.label ?? (server ? 'MCP server' : 'New MCP server')}
      title={source?.title ?? (value.name.trim() || 'Untitled server')}
      status={status}
      form={{
        label: server ? 'Edit MCP server' : 'New MCP server',
        onSubmit: () => {
          if (ready) void onSave(value)
        },
      }}
      footer={
        <>
          {error ? <Status tone="danger">{error}</Status> : null}
          {blocked && started ? <Status tone="needsYou">{blocked}</Status> : null}
          <EditorActions
            save={source ? 'Add to workspace' : 'Save server'}
            canSave={ready}
            dirty={!!draft}
            onDiscard={onDiscard}
            discard={source ? 'Start over' : 'Discard'}
            name={server?.name ?? ''}
            onDelete={onDelete}
            saved={saved}
          />
        </>
      }
    >
      {source ? <About source={source} /> : null}
      <Field label="Name">
        {(id) => (
          <TextInput
            id={id}
            size={size}
            value={value.name}
            placeholder="github"
            onChange={(e) => onEdit({ ...value, name: e.target.value })}
          />
        )}
      </Field>
      <Field label="Reached by">
        {(id) => (
          <Select
            id={id}
            size={size}
            value={value.type}
            onChange={(e) => onEdit({ ...value, type: e.target.value as McpTransport['type'] })}
          >
            <option value="stdio">A command the agent starts</option>
            <option value="http">A URL (streamable HTTP)</option>
          </Select>
        )}
      </Field>
      {value.type === 'stdio' ? (
        <Field label="Command">
          {(id) => (
            <TextInput
              id={id}
              size={size}
              mono
              value={value.commandLine}
              placeholder="npx -y @playwright/mcp@latest"
              onChange={(e) => onEdit({ ...value, commandLine: e.target.value })}
            />
          )}
        </Field>
      ) : (
        <Field label="URL">
          {(id) => (
            <TextInput
              id={id}
              size={size}
              mono
              value={value.url}
              placeholder="https://mcp.example.com/mcp"
              onChange={(e) => onEdit({ ...value, url: e.target.value })}
            />
          )}
        </Field>
      )}
      <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
        <legend className="p-0 pb-1.5">
          <Eyebrow>{value.type === 'stdio' ? 'Environment variables' : 'Headers'}</Eyebrow>
        </legend>
        {value.values.map((v, i) => {
          const n = i + 1
          return (
            <div key={v.key} className="flex flex-col gap-2 border-l border-line pl-3">
              <div className="flex items-center gap-2">
                <TextInput
                  aria-label={`Name ${n}`}
                  size={size}
                  mono
                  className="min-w-0 flex-[1_1_120px]"
                  value={v.name}
                  placeholder={value.type === 'stdio' ? 'GITHUB_TOKEN' : 'Authorization'}
                  onChange={(e) => setValue(v.key, { name: e.target.value })}
                />
                <Select
                  aria-label={`Kind ${n}`}
                  size={size}
                  className="w-32 shrink-0"
                  value={v.secret ? 'secret' : 'plain'}
                  onChange={(e) => setValue(v.key, { secret: e.target.value === 'secret', value: '' })}
                >
                  <option value="secret">Secret</option>
                  <option value="plain">Plain value</option>
                </Select>
              </div>
              <div className="flex items-center justify-between gap-2">
                {v.secret && !secrets ? (
                  <Spec className="min-w-0 grow wrap-anywhere">
                    {v.name.trim()
                      ? `SET ${agentSecretEnvVar(mcpSecretName(transport, v.name))} ON THE RUNNER NODE`
                      : 'KEPT ON EACH RUNNER NODE'}
                  </Spec>
                ) : (
                  <TextInput
                    aria-label={`Value ${n}`}
                    size={size}
                    mono
                    className="min-w-0 grow"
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
                  size={size === 'touch' ? 'touchSm' : 'sm'}
                  className="-mr-2 px-2!"
                  aria-label={`Remove ${v.name.trim() || `row ${n}`}`}
                  onClick={() => onEdit({ ...value, values: value.values.filter((o) => o.key !== v.key) })}
                >
                  Remove
                </Button>
              </div>
            </div>
          )
        })}
        <Button
          variant="text"
          size={size === 'touch' ? 'touchSm' : 'sm'}
          className="-ml-4 self-start"
          onClick={() => onEdit({ ...value, values: [...value.values, blankValue()] })}
        >
          + Add {value.type === 'stdio' ? 'variable' : 'header'}
        </Button>
      </fieldset>
      <p className="m-0 text-[13px] leading-5 text-ink-muted">
        A secret is never synced: each runner node keeps its own value, tied to this exact{' '}
        {value.type === 'stdio' ? 'command' : 'URL'}. Change the server and the value has to be typed again.
        {value.type === 'http'
          ? ' Astra sends the headers above; it cannot sign in to a server through the browser.'
          : ''}
      </p>
    </Panel>
  )
}
