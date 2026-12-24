import {
  type InstalledPlugin,
  insertEntities,
  installedPlugins,
  installPlugin,
  isNewerVersion,
  MAX_PLUGIN_BYTES,
  mcpFingerprint,
  mcpSecrets,
  mcpValues,
  type Plugin,
  parsePlugin,
  pluginCatalog,
  pluginNeedsAgent,
  pluginPartId,
  pluginParts,
  pluginProblem,
  removePlugin,
  type State,
  samplePluginSource,
  skillsLoad,
} from '@astra/client'
import { Button, buttonClass, Eyebrow, Field, Spec, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useRef, useState } from 'react'
import { useAstraState, useClient, useHost } from '../context'
import { connectedAgents, roleName } from '../select'
import { HarnessSelect } from '../shared/agentPicker'
import { forgetMcpSecrets, mcpTarget } from './McpServers'
import { Cell, Gallery, Panel, Row, Rows, Section, Split, useTouch } from './toolkit/parts'

const count = (n: number, one: string) => (n === 0 ? null : `${n} ${one}${n === 1 ? '' : 's'}`)

/** "1 skill · 2 agent types". */
const partsLabel = (p: Pick<Plugin | InstalledPlugin, 'skills' | 'agentTypes' | 'mcpServers'>) =>
  [
    count(p.skills.length, 'skill'),
    count(p.agentTypes.length, 'agent type'),
    count(p.mcpServers.length, 'MCP server'),
  ]
    .filter(Boolean)
    .join(' · ') || 'Nothing left of it'

const byline = (p: Plugin) => [p.version, p.author ? `BY ${p.author}` : ''].filter(Boolean).join(' · ')

/** Reads a picked file as text (jsdom and older WebViews lack `Blob.text`). */
const fileText = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(file)
  })

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** What is open: an installed plugin as it is, or one to install (from the gallery, a file, or an update). */
type Open = { installed: string } | { review: Plugin; from: 'gallery' | 'file' }

/**
 * Plugins: a file that adds skills, agent types and MCP servers together. Everything in one is shown before it
 * is installed, since its text goes into every brief and its commands run where the agents do.
 */
export function PluginsTab({ intro }: { intro: ReactNode }) {
  const s = useAstraState()
  const host = useHost()
  const touch = useTouch()
  const list = installedPlugins(s)
  const input = useRef<HTMLInputElement>(null)
  const [chosen, setChosen] = useState<Open | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const openFile = async (file: File) => {
    try {
      if (file.size > MAX_PLUGIN_BYTES) throw new Error(`it is over ${MAX_PLUGIN_BYTES / 1000} KB`)
      const review = parsePlugin(await fileText(file))
      setError(null)
      setChosen({ review, from: 'file' })
    } catch (e) {
      setChosen(null)
      setError(`Could not open ${file.name}: ${message(e)}`)
    }
  }
  const copySample = async () => {
    try {
      if (host.copy) await host.copy(samplePluginSource)
      else await navigator.clipboard.writeText(samplePluginSource)
      setCopied(true)
    } catch {
      setError('Could not copy the sample file')
    }
  }

  const installed = (id: string) => list.find((p) => p.id === id)
  const exists = chosen !== null && ('review' in chosen || !!installed(chosen.installed))
  // What is open: what the person chose, or else their first plugin, or the first there is to add.
  const fallback: Open | null = list[0]
    ? { installed: list[0].id }
    : pluginCatalog[0]
      ? { review: pluginCatalog[0], from: 'gallery' }
      : null
  const open = exists ? chosen : fallback
  /** What the list marks. A phone has nothing open until it is tapped. */
  const marked = touch && !exists ? null : open
  const own = open && 'installed' in open ? installed(open.installed) : undefined
  const review = open && 'review' in open ? open.review : undefined
  const label = review?.name ?? own?.plugin?.name ?? own?.id ?? 'Plugin'
  const size = touch ? 'touch' : 'md'

  return (
    <Split
      open={exists}
      onClose={() => setChosen(null)}
      panelLabel={label}
      panel={
        review ? (
          <ReviewPanel
            key={`review ${review.id} ${review.version}`}
            plugin={review}
            installed={installed(review.id)}
            onDone={() => setChosen({ installed: review.id })}
          />
        ) : own ? (
          <InstalledPanel
            key={`installed ${own.id}`}
            installed={own}
            onReview={(p) => setChosen({ review: p, from: 'gallery' })}
            onRemoved={() => setChosen(null)}
          />
        ) : null
      }
    >
      {intro}
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="m-0 min-w-0 flex-[1_1_320px] text-ink-muted">
          A plugin adds skills, agent types and MCP servers in one step, and takes them away in one step.
        </p>
        <Button variant="outline" size={size} onClick={() => input.current?.click()}>
          Open plugin file
        </Button>
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          aria-label="Plugin file"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void openFile(file)
          }}
        />
      </div>
      {error ? (
        <div role="alert">
          <Status tone="danger">{error}</Status>
        </div>
      ) : null}
      <Section id="your-plugins" title="In your workspace">
        <Rows>
          {list.map((p) => (
            <Row
              key={p.id}
              name={p.plugin?.name ?? p.id}
              tag={p.plugin ? <Spec>{p.plugin.version}</Spec> : null}
              detail={<Spec>{partsLabel(p)}</Spec>}
              status={<PluginStatus installed={p} />}
              selected={!!marked && 'installed' in marked && marked.installed === p.id}
              onSelect={() => setChosen({ installed: p.id })}
              enabled={null}
            />
          ))}
        </Rows>
        {list.length === 0 ? <p className="m-0 text-ink-muted">No plugins yet.</p> : null}
      </Section>
      <Section id="plugin-gallery" title="Comes with Astra">
        <Gallery label="Comes with Astra">
          {pluginCatalog.map((p) => (
            <Cell
              key={p.id}
              name={p.name}
              description={p.description}
              meta={byline(p)}
              selected={
                !!marked && 'review' in marked && marked.from === 'gallery' && marked.review.id === p.id
              }
              onSelect={() =>
                setChosen(installed(p.id) ? { installed: p.id } : { review: p, from: 'gallery' })
              }
              added={!!installed(p.id)}
              action={{ label: 'Review', onClick: () => setChosen({ review: p, from: 'gallery' }) }}
            />
          ))}
        </Gallery>
      </Section>
      <Section id="plugin-make" title="Make your own">
        <p className="m-0 text-ink-muted">
          A plugin is one JSON file. Start from a copy of Release notes: change its id, name and contents,
          save it, then open it here.
        </p>
        <Button variant="outline" size={size} className="self-start" onClick={() => void copySample()}>
          {copied ? 'Copied' : 'Copy sample file'}
        </Button>
      </Section>
    </Split>
  )
}

/** The version that comes with Astra, when it is newer than the one installed. */
const updateFor = (p: InstalledPlugin): Plugin | null => {
  const latest = pluginCatalog.find((c) => c.id === p.id)
  return latest && p.plugin && isNewerVersion(latest.version, p.plugin.version) ? latest : null
}

function PluginStatus({ installed: p }: { installed: InstalledPlugin }) {
  if (!p.plugin) return <Status tone="danger">Its record can't be read</Status>
  if (updateFor(p)) return <Status tone="needsYou">Update available</Status>
  if (p.changed) return <Status tone="needsYou">Changed since installed</Status>
  return <Status tone="success">Installed</Status>
}

/** What a new version does to a part, compared with what is installed. */
function partChange(s: State, plugin: Plugin, updating: boolean) {
  return (kind: 'skill' | 'agentType' | 'mcpServer', part: Plugin['mcpServers'][number] | { id: string }) => {
    if (!updating) return null
    const id = pluginPartId(plugin.id, kind, part.id)
    if (kind === 'mcpServer') {
      const now = s.mcpServers[id]
      if (!now) return 'New'
      return 'transport' in part && mcpFingerprint(now.transport) !== mcpFingerprint(part.transport)
        ? 'Runs something else now'
        : null
    }
    return (kind === 'skill' ? s.skills[id] : s.agentTypes[id]) ? null : 'New'
  }
}

/** An installed plugin: what it added, and the way to take all of it away again. */
function InstalledPanel({
  installed: p,
  onReview,
  onRemoved,
}: {
  installed: InstalledPlugin
  onReview: (plugin: Plugin) => void
  onRemoved: () => void
}) {
  const client = useClient()
  const secrets = useHost().agentSecrets
  const size = useTouch() ? 'touch' : 'md'
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = p.plugin?.name ?? p.id
  const next = updateFor(p) ?? (p.changed ? p.plugin : null)
  const takes = p.mcpServers.flatMap((m) => mcpSecrets(m.transport))

  const remove = async () => {
    try {
      for (const m of p.mcpServers) await forgetMcpSecrets(secrets, m.transport).catch(() => {})
      await removePlugin(client, p.id)
      onRemoved()
    } catch (e) {
      setError(`Could not remove it: ${message(e)}`)
    }
  }

  return (
    <Panel
      eyebrow="Plugin"
      title={name}
      status={<PluginStatus installed={p} />}
      footer={
        confirming ? (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <Button variant="outline" size={size} className="max-w-full" onClick={() => void remove()}>
              <span className="truncate">Remove {name}</span>
            </Button>
            <Button variant="text" size={size} onClick={() => setConfirming(false)}>
              Keep
            </Button>
            <span className="basis-full text-[13px] leading-5 text-ink-muted">
              Everything it added goes, for everyone in the workspace.
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            {next ? (
              <Button size={size} onClick={() => onReview(next)}>
                {next === p.plugin ? 'Review and restore' : `Review ${next.version}`}
              </Button>
            ) : null}
            <Button
              variant="text"
              size={size}
              className={next ? undefined : '-ml-4'}
              aria-label={`Remove ${name}`}
              onClick={() => setConfirming(true)}
            >
              Remove
            </Button>
          </div>
        )
      }
    >
      {p.plugin ? (
        <>
          <Spec>{byline(p.plugin)}</Spec>
          {p.plugin.description ? <p className="m-0 text-ink-muted">{p.plugin.description}</p> : null}
        </>
      ) : (
        <p className="m-0 text-ink-muted">
          What it added still works. Remove it, or open its file again to repair it.
        </p>
      )}
      {takes.length > 0 ? (
        <div className="flex flex-col items-start gap-1">
          <p className="m-0">
            It takes {takes.join(', ')}, typed on each machine that runs agents and never synced.
          </p>
          <Link to="/skills" search={{ tab: 'mcp' }} className={buttonClass('text', 'sm', '-ml-3')}>
            Open MCP servers
          </Link>
        </div>
      ) : null}
      {p.plugin ? <Contents plugin={p.plugin} /> : null}
      {error ? (
        <div role="alert">
          <Status tone="danger">{error}</Status>
        </div>
      ) : null}
    </Panel>
  )
}

/** A plugin to install or update to, in full, with the button that does it. */
function ReviewPanel({
  plugin,
  installed,
  onDone,
}: {
  plugin: Plugin
  installed: InstalledPlugin | undefined
  onDone: () => void
}) {
  const s = useAstraState()
  const client = useClient()
  const secrets = useHost().agentSecrets
  const size = useTouch() ? 'touch' : 'md'
  const connected = connectedAgents(s)
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const agentId = picked ?? connected[0]?.id ?? ''
  const needsAgent = pluginNeedsAgent(s, plugin)
  const problem =
    pluginProblem(s, plugin) ??
    (needsAgent && !agentId ? 'Connect an agent first, for its agent types to run on.' : null)
  const next = pluginParts(s, plugin, agentId)
  const kept = new Set(next.map((e) => e.id))
  const dropped = installed
    ? [...installed.skills, ...installed.agentTypes, ...installed.mcpServers].filter((e) => !kept.has(e.id))
    : []
  // Skills share one budget in every brief: say now which ones would no longer fit.
  const already = new Set(skillsLoad(s).leftOut.map((k) => k.id))
  const leftOut = skillsLoad(insertEntities(s, next)).leftOut.filter((k) => !already.has(k.id))
  const was = installed?.plugin?.version
  const action = !installed ? 'Install' : was === plugin.version ? 'Reinstall' : 'Replace'

  const install = async () => {
    setBusy(true)
    setError(null)
    try {
      const before = installed?.mcpServers ?? []
      await installPlugin(client, plugin, { agentId })
      // A server that is gone or runs something else now has no use for the values kept for the old one.
      const now = client.getState().mcpServers
      for (const m of before) {
        const after = now[m.id]
        if (!after || mcpFingerprint(after.transport) !== mcpFingerprint(m.transport))
          await forgetMcpSecrets(secrets, m.transport).catch(() => {})
      }
      onDone()
    } catch (e) {
      setError(message(e))
      setBusy(false)
    }
  }

  return (
    <Panel
      eyebrow={installed ? 'Installed plugin' : 'Plugin to install'}
      title={plugin.name}
      footer={
        <>
          {problem ? <Status tone="needsYou">{problem}</Status> : null}
          {error ? (
            <div role="alert">
              <Status tone="danger">{error}</Status>
            </div>
          ) : null}
          <Button
            size={size}
            className="self-start"
            disabled={!!problem || busy}
            onClick={() => void install()}
          >
            {action} plugin
          </Button>
          <span className="text-[13px] leading-5 text-ink-muted">
            Read it first. Astra doesn't check who wrote a plugin file.
          </span>
        </>
      }
    >
      <Spec>
        {byline(plugin)}
        {was && was !== plugin.version ? ` · REPLACES ${was}` : ''}
      </Spec>
      {plugin.description ? <p className="m-0 text-ink-muted">{plugin.description}</p> : null}
      {dropped.length > 0 ? (
        <p className="m-0">This version removes {dropped.map((e) => e.name).join(', ')}.</p>
      ) : null}
      {installed?.changed ? (
        <Status tone="needsYou">Edits made to its parts here are replaced with the plugin's own</Status>
      ) : null}
      {leftOut.length > 0 ? (
        <Status tone="needsYou">
          The brief has no room for {leftOut.map((k) => k.name).join(', ')}: turn another skill off first
        </Status>
      ) : null}
      <Contents plugin={plugin} change={partChange(s, plugin, !!installed)} />
      {needsAgent && connected.length > 0 ? (
        <Field label="Its agent types run on">
          {(id) => <HarnessSelect s={s} id={id} value={agentId} onChange={setPicked} />}
        </Field>
      ) : null}
    </Panel>
  )
}

/** Everything a plugin holds: commands first, since they run on a machine. */
function Contents({ plugin, change }: { plugin: Plugin; change?: ReturnType<typeof partChange> }) {
  return (
    <>
      {plugin.mcpServers.length > 0 ? (
        <Part title="MCP servers" note="Each one runs where the agent runs, with the agent's access.">
          {plugin.mcpServers.map((m) => (
            <li key={m.id} className="flex flex-col gap-0.5 border-b border-line-subtle py-2">
              <PartName name={m.name} change={change?.('mcpServer', m) ?? null} />
              <code className="font-mono text-[13px] break-all">{mcpTarget(m.transport)}</code>
              {mcpValues(m.transport).map((v, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list, and names may repeat
                <code key={i} className="font-mono text-[13px] break-all text-ink-muted">
                  {v.value === null ? `${v.name}: a secret you type on each machine` : `${v.name}=${v.value}`}
                </code>
              ))}
            </li>
          ))}
        </Part>
      ) : null}
      {plugin.skills.length > 0 ? (
        <Part title="Skills" note="These go into every agent's brief.">
          {plugin.skills.map((k) => (
            <TextPart
              key={k.id}
              name={k.name}
              change={change?.('skill', k) ?? null}
              description={k.description}
              text={k.instructions}
            />
          ))}
        </Part>
      ) : null}
      {plugin.agentTypes.length > 0 ? (
        <Part title="Agent types" note="Pick one when you add an agent to a mission.">
          {plugin.agentTypes.map((t) => (
            <TextPart
              key={t.id}
              name={t.name}
              change={change?.('agentType', t) ?? null}
              description={roleName[t.role]}
              text={t.instructions}
            />
          ))}
        </Part>
      ) : null}
    </>
  )
}

function Part({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <Eyebrow as="h3">{title}</Eyebrow>
      {note ? <p className="m-0 text-[13px] text-ink-muted">{note}</p> : null}
      <ul className="m-0 list-none border-t border-line p-0">{children}</ul>
    </div>
  )
}

function PartName({ name, change }: { name: string; change: string | null }) {
  return (
    <span className="flex flex-wrap items-baseline gap-x-3">
      <b className="font-medium">{name}</b>
      {change ? <Spec>{change}</Spec> : null}
    </span>
  )
}

function TextPart({
  name,
  change,
  description,
  text,
}: {
  name: string
  change: string | null
  description: string
  text: string
}) {
  return (
    <li className="flex flex-col gap-0.5 border-b border-line-subtle py-2">
      <PartName name={name} change={change} />
      {description ? <span className="text-[13px] text-ink-muted">{description}</span> : null}
      <details>
        <summary className="cursor-pointer text-[13px] text-ink-muted hover:text-ink">
          Read the instructions
        </summary>
        <p className="m-0 pt-2 text-[13px] whitespace-pre-wrap">{text}</p>
      </details>
    </li>
  )
}
