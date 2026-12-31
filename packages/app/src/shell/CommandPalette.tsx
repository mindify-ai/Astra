import { createNote, mayWriteNotes, noteTitle, orderedNotes, validDestination } from '@astra/client'
import { cx, Spec } from '@astra/ui'
import { useNavigate } from '@tanstack/react-router'
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useAstraState, useClient, useHost, usePlatform, useUi } from '../context'
import { features } from '../features'
import { currentMissionId, missionNo, missionRoute, missionStatus, orderedMissions } from '../select'
import { type SshApi, sshLive, sshStateLabel, sshStatusOf, useSsh } from '../shared/ssh'
import type { ToolId } from '../tools'
import { useUpdates } from '../updates'

interface Item {
  id: string
  group: 'Go to' | 'Missions' | 'Notes' | 'Needs you' | 'Repositories' | 'Remote' | 'Actions'
  label: string
  hint?: string
  keywords?: string
  run: () => void
}

/** ⌘K on macOS, Ctrl+K elsewhere. */
export const paletteShortcut = (mac: boolean) => (mac ? '⌘K' : 'CTRL K')

/** Header button that opens the palette (and shows its shortcut). */
export function PaletteButton() {
  const ui = useUi()
  const { platform } = usePlatform()
  return (
    <button
      type="button"
      aria-label="Command palette"
      aria-haspopup="dialog"
      title="Go to anything, run an action"
      onClick={() => ui.setPaletteOpen(true)}
      className="h-8 rounded-sm border border-line px-2 font-mono text-spec uppercase text-ink-muted hover:border-line-strong hover:text-ink"
    >
      {paletteShortcut(platform === 'mac' || platform === 'ios')}
    </button>
  )
}

/** A destination typed into the palette to add: `ssh user@host[:port]`, or anything with an `@`. */
export function paletteDestination(query: string): string | null {
  const q = query.trim()
  const prefixed = /^ssh\s+/i.test(q)
  const d = q.replace(/^ssh\s+/i, '').trim()
  if (!d || (!prefixed && !d.includes('@')) || !validDestination(d)) return null
  return d
}

/** The Remote group: connect, disconnect, switch and add SSH hosts from anywhere. */
function remoteItems(ssh: SshApi, query: string, manage: () => void): Item[] {
  const out: Item[] = []
  const active = ssh.hosts.filter((h) => sshLive(sshStatusOf(ssh, h.alias).state))
  for (const h of ssh.hosts) {
    const a = h.alias
    const st = sshStatusOf(ssh, a)
    const keywords = `ssh remote host ${a}`
    const state = sshStateLabel[st.state].label.toUpperCase()
    if (sshLive(st.state)) {
      out.push({
        id: `ssh-off-${a}`,
        group: 'Remote',
        label: `Disconnect ${a}`,
        hint: state,
        keywords,
        run: () => ssh.disconnect(a, false),
      })
      if (st.state === 'connected')
        out.push({
          id: `ssh-stop-${a}`,
          group: 'Remote',
          label: `Stop astrad on ${a}`,
          hint: state,
          keywords: `${keywords} disconnect`,
          run: () => ssh.disconnect(a, true),
        })
      continue
    }
    const other = ssh.single ? active.find((x) => x.alias !== a) : undefined
    out.push({
      id: `ssh-on-${a}`,
      group: 'Remote',
      label: other ? `Switch to ${a}` : `Connect to ${a}`,
      hint: other
        ? `DISCONNECTS ${other.alias.toUpperCase()}`
        : st.state === 'error'
          ? state
          : h.source === 'config'
            ? 'SSH CONFIG'
            : 'ADDED',
      keywords: `${keywords} connect`,
      run: () => ssh.connect(a),
    })
  }
  // Connections that are not saved hosts (codespaces): disconnect them from here too.
  for (const st of Object.values(ssh.statuses)) {
    const a = st.alias
    if (!sshLive(st.state) || ssh.hosts.some((h) => h.alias === a)) continue
    const state = sshStateLabel[st.state].label.toUpperCase()
    const keywords = `ssh remote host codespace ${a}`
    out.push({
      id: `ssh-off-${a}`,
      group: 'Remote',
      label: `Disconnect ${a}`,
      hint: state,
      keywords,
      run: () => ssh.disconnect(a, false),
    })
    if (st.state === 'connected')
      out.push({
        id: `ssh-stop-${a}`,
        group: 'Remote',
        label: `Stop astrad on ${a}`,
        hint: state,
        keywords: `${keywords} disconnect`,
        run: () => ssh.disconnect(a, true),
      })
  }
  const d = paletteDestination(query)
  // `ssh build` is looking for build-box, not adding a host called build.
  if (d && !ssh.hosts.some((h) => h.alias.includes(d)))
    out.push({
      id: 'ssh-add',
      group: 'Remote',
      label: `Add SSH host: ${d}`,
      hint: 'ADD AND CONNECT',
      keywords: 'ssh remote host new',
      run: () => ssh.addAndConnect(d),
    })
  out.push({
    id: 'remotes',
    group: 'Remote',
    label: 'Manage remote hosts',
    keywords: 'ssh remote server host astrad codespace codespaces github',
    run: manage,
  })
  return out
}

/** Palette items that belong to an optional tool (Settings, "Features"). */
const paletteTools: Readonly<Record<string, ToolId>> = {
  control: 'missionControl',
  board: 'board',
  git: 'git',
  code: 'code',
  browser: 'code',
  'workbench-chat': 'code',
  'mini-browser': 'miniBrowser',
  terminal: 'terminal',
  robotics: 'robotics',
  gpu: 'gpu',
  thermal: 'thermal',
  notes: 'notes',
  'new-note': 'notes',
}

/** Every term of the query must appear; label prefixes rank first. Lower is better, null is no match. */
function score(item: Item, terms: string[]): number | null {
  if (terms.length === 0) return 0
  const label = item.label.toLowerCase()
  const hay = `${label} ${item.group} ${item.hint ?? ''} ${item.keywords ?? ''}`.toLowerCase()
  if (!terms.every((t) => hay.includes(t))) return null
  const first = terms[0] ?? ''
  return label.startsWith(first) ? 0 : label.includes(first) ? 1 : 2
}

/** Quick navigation and actions, opened with ⌘K / Ctrl+K from anywhere. */
export function CommandPalette() {
  const ui = useUi()
  const host = useHost()
  const s = useAstraState()
  const client = useClient()
  const ssh = useSsh()
  const updates = useUpdates()
  const { platform, layout } = usePlatform()
  const navigate = useNavigate()
  const ref = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const listId = useId()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const { paletteOpen: open, paletteSeed, setPaletteOpen } = ui
  // Reset the query as the palette opens, during render, so its first paint already shows the seed's results.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setQuery(paletteSeed)
      setIndex(0)
    }
  }
  const mac = platform === 'mac' || platform === 'ios'

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'k' || e.altKey || e.shiftKey) return
      const mod = mac ? e.metaKey : e.ctrlKey
      if (!mod) return
      // Ctrl+K is "kill line" in a shell: leave it to the terminal when it has focus.
      if (!mac && (e.target as HTMLElement | null)?.closest?.('.xterm')) return
      e.preventDefault()
      setPaletteOpen(!open)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mac, open, setPaletteOpen])

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      d.showModal?.()
      input.current?.focus()
    }
    if (!open && d.open) d.close?.()
  }, [open])

  const close = () => setPaletteOpen(false)

  const items = useMemo<Item[]>(() => {
    const go = (to: string, params?: Record<string, string>, search?: Record<string, string>) => () =>
      void navigate({ to, params, search } as Parameters<typeof navigate>[0])
    const out: Item[] = []
    const current = currentMissionId(s, ui.lastMissionId)
    const cm = current ? s.missions[current] : undefined
    const goal = query.trim()
    // A destination to add as an SSH host is not a mission goal.
    if (goal && !(ssh && paletteDestination(goal)))
      out.push({
        id: 'start',
        group: 'Actions',
        label: `Start a mission: ${goal}`,
        keywords: 'new mission goal',
        run: go('/missions/new', undefined, { goal }),
      })
    out.push(
      { id: 'home', group: 'Go to', label: 'Home', keywords: 'start', run: go('/') },
      {
        id: 'new',
        group: 'Go to',
        label: 'New mission',
        keywords: 'launch create',
        run: go('/missions/new'),
      },
      {
        id: 'control',
        group: 'Go to',
        label: 'Mission Control',
        keywords: 'commander ask status radar activity tickets astra agent overview',
        run: go('/control'),
      },
      { id: 'board', group: 'Go to', label: 'Board', keywords: 'tasks kanban', run: go('/board') },
      {
        id: 'git',
        group: 'Go to',
        label: 'Git',
        keywords: 'version branch pull request pr merge conflict tag',
        run: go('/git'),
      },
      {
        id: 'agents',
        group: 'Go to',
        label: 'Connect agents',
        keywords: 'claude codex gemini setup',
        run: go('/setup/agents'),
      },
      {
        id: 'skills',
        group: 'Go to',
        label: 'Skills',
        keywords: 'instructions brief gallery presets devkits seckits labkits design security research add',
        run: go('/skills'),
      },
      {
        id: 'mcp',
        group: 'Go to',
        label: 'MCP servers',
        keywords: 'model context protocol tools registry gallery presets github playwright context7 add',
        run: go('/skills', undefined, { tab: 'mcp' }),
      },
      {
        id: 'plugins',
        group: 'Go to',
        label: 'Plugins',
        keywords: 'extensions add-ons install skills agent types mcp servers bundle',
        run: go('/skills', undefined, { tab: 'plugins' }),
      },
      { id: 'repos', group: 'Go to', label: 'Repositories', keywords: 'folder repo', run: go('/setup/repo') },
      {
        id: 'robotics',
        group: 'Go to',
        label: 'Robotics',
        keywords: 'robot simulation simulator urdf mjcf mujoco isaac gazebo train policy',
        run: go('/robotics'),
      },
      {
        id: 'gpu',
        group: 'Go to',
        label: 'GPU compute',
        keywords: 'rent cloud machine lambda glows train attach instance',
        run: go('/gpu'),
      },
      {
        id: 'features',
        group: 'Go to',
        label: 'Turn features on or off',
        keywords:
          'settings tools enable disable show hide mission control board git code terminal browser robotics gpu thermal',
        run: () => void navigate({ to: '/settings', hash: 'features' }),
      },
      {
        id: 'settings',
        group: 'Go to',
        label: 'Settings',
        keywords: 'preferences account config theme appearance telemetry privacy usage data',
        hint: mac ? '⌘,' : 'CTRL+,',
        run: go('/settings'),
      },
      {
        id: 'guide',
        group: 'Go to',
        label: 'Getting started guide',
        keywords: 'tutorial onboarding help learn tour how steps',
        run: go('/guide'),
      },
      ...(host.usage
        ? [
            {
              id: 'usage',
              group: 'Go to' as const,
              label: 'Usage of Astra',
              keywords: 'admin dashboard analytics people active retention missions metrics',
              run: go('/usage'),
            },
          ]
        : []),
      {
        id: 'code',
        group: 'Go to',
        label: 'Open code editor',
        keywords: 'files source edit explorer',
        run: go('/code'),
      },
      {
        id: 'notes',
        group: 'Go to',
        label: 'Notes',
        keywords: 'ideas docs documents pages wiki write plan spec',
        run: go('/notes'),
      },
      {
        id: 'thermal',
        group: 'Go to',
        label: 'Thermal design',
        keywords: 'fluid heat simulation cfd flow temperature lighten lightweight heat sink physics',
        run: go('/thermal'),
      },
    )
    if (cm) {
      const p = { missionId: cm.id }
      out.push(
        { id: 'thread', group: 'Go to', label: `Thread · ${cm.title}`, run: go('/missions/$missionId', p) },
        { id: 'map', group: 'Go to', label: `Map · ${cm.title}`, run: go('/missions/$missionId/map', p) },
      )
    }
    for (const a of Object.values(s.approvals)) {
      if (a.state !== 'pending') continue
      const m = s.missions[a.missionId]
      out.push({
        id: `ap-${a.id}`,
        group: 'Needs you',
        label: a.prompt,
        hint: m ? missionNo(m) : undefined,
        keywords: 'approve deny approval',
        run: go('/missions/$missionId', { missionId: a.missionId }),
      })
    }
    for (const m of orderedMissions(s)) {
      out.push({
        id: `m-${m.id}`,
        group: 'Missions',
        label: m.title,
        hint: `${missionNo(m)} · ${missionStatus[m.status].label}`,
        keywords: m.goal,
        run: go(missionRoute(s, m), { missionId: m.id }),
      })
    }
    if (ui.tools.notes) {
      if (mayWriteNotes(s))
        out.push({
          id: 'new-note',
          group: 'Actions',
          label: 'New note',
          keywords: 'create write idea doc document page',
          run: () =>
            void createNote(client).then((id) => navigate({ to: '/notes/$noteId', params: { noteId: id } })),
        })
      for (const n of orderedNotes(s))
        out.push({
          id: `n-${n.id}`,
          group: 'Notes',
          label: noteTitle(n),
          keywords: 'note idea doc',
          run: go('/notes/$noteId', { noteId: n.id }),
        })
    }
    for (const r of Object.values(s.repositories)) {
      out.push({
        id: `r-${r.id}`,
        group: 'Repositories',
        label: `Switch to ${r.name}`,
        hint: r.id === ui.repoId ? 'CURRENT' : r.source.toUpperCase(),
        keywords: r.path ?? undefined,
        run: () => ui.setRepoId(r.id),
      })
    }
    if (ssh && ui.tools.remotes) out.push(...remoteItems(ssh, query, go('/remotes')))
    if (updates.supported && !updates.unavailable && !updates.installing)
      out.push(
        updates.update
          ? {
              id: 'update',
              group: 'Actions',
              label:
                updates.kind === 'reload' || updates.update.version === updates.update.currentVersion
                  ? 'Update Astra to the new version'
                  : `Update Astra to ${updates.update.version}`,
              hint: updates.kind === 'reload' ? 'RELOAD' : 'RESTARTS',
              keywords: 'update upgrade new version release install',
              run: () => updates.install('palette'),
            }
          : {
              id: 'check-updates',
              group: 'Actions',
              label: 'Check for updates',
              keywords: 'update upgrade new version release',
              run: () => {
                updates.check(true)
                void navigate({ to: '/settings', hash: 'about' })
              },
            },
      )
    if (host.terminal)
      out.push({
        id: 'terminal',
        group: 'Actions',
        label: ui.terminalOpen ? 'Hide terminal' : 'Open terminal',
        hint: 'CTRL `',
        keywords: 'shell console',
        run: () => ui.setTerminalOpen(!ui.terminalOpen),
      })
    if (ui.zoom) {
      const { level, step } = ui.zoom
      const zooms = [
        { step: 'in', label: 'Zoom in', key: '+' },
        { step: 'out', label: 'Zoom out', key: '-' },
        { step: 'reset', label: `Actual size (now ${Math.round(level * 100)}%)`, key: '0' },
      ] as const
      for (const z of zooms)
        out.push({
          id: `zoom-${z.step}`,
          group: 'Actions',
          label: z.label,
          hint: mac ? `⌘${z.key}` : `CTRL ${z.key}`,
          keywords: 'zoom scale bigger smaller larger text size reset',
          run: () => step(z.step),
        })
    }
    if (layout === 'desktop')
      out.push({
        id: 'mini-browser',
        group: 'Actions',
        label: ui.miniBrowserOpen ? 'Hide mini browser' : 'Open mini browser',
        keywords: 'preview localhost web page floating window picture',
        run: () => ui.setMiniBrowserOpen(!ui.miniBrowserOpen),
      })
    out.push(
      {
        id: 'browser',
        group: 'Actions',
        label: 'Open browser beside the code',
        keywords: 'preview localhost web page workbench layout dock',
        run: () => {
          ui.setLayout((l) => ({ ...l, browser: { ...l.browser, open: true } }))
          go('/code')()
        },
      },
      {
        id: 'browser-isolated',
        group: 'Actions',
        label: ui.browserIsolated ? 'Turn off the isolated sandbox' : 'Turn on the isolated sandbox',
        hint: ui.browserIsolated ? 'ISOLATED' : undefined,
        keywords: 'browser sandbox isolate private cookies storage security',
        run: () => ui.setBrowserIsolated(!ui.browserIsolated),
      },
    )
    if (cm)
      out.push(
        {
          id: 'side',
          group: 'Actions',
          label: `Side chat · ${cm.title}`,
          keywords: 'btw question ask aside',
          run: () => {
            ui.setSideOpen(true)
            go('/missions/$missionId', { missionId: cm.id })()
          },
        },
        {
          id: 'workbench-chat',
          group: 'Actions',
          label: 'Code with the chat beside it',
          keywords: 'layout workbench split thread editor',
          run: () => {
            ui.setLayout((l) => ({ ...l, chat: { ...l.chat, open: true } }))
            go('/code')()
          },
        },
      )
    if (cm && features.share)
      out.push({
        id: 'share',
        group: 'Actions',
        label: `Share ${missionNo(cm)}`,
        keywords: 'people invite members',
        run: () => ui.openShare(cm.id),
      })
    if (host.account && !host.account.person)
      out.push({
        id: 'signin',
        group: 'Actions',
        label: 'Sign in to sync',
        keywords: 'github account relay server team',
        run: () => void navigate({ to: '/signin' }),
      })
    if (host.github?.login) {
      const github = host.github
      out.push({
        id: 'github-repos',
        group: 'Actions',
        label: 'Clone a GitHub repository',
        keywords: 'github clone repository repo',
        run: () => void navigate({ to: '/setup/repo', search: { source: 'github' } }),
      })
      out.push({
        id: 'github-signout',
        group: 'Actions',
        label: `Sign out of GitHub (@${github.login})`,
        keywords: 'github account',
        run: () => void github.signOut().then(() => location.reload()),
      })
    }
    if (host.signOut) out.push({ id: 'signout', group: 'Actions', label: 'Sign out', run: host.signOut })
    // Tools turned off in Settings ("Features") leave the palette.
    return out.filter((item) => {
      const tool = paletteTools[item.id]
      return !tool || ui.tools[tool]
    })
  }, [s, ui, host, ssh, updates, layout, query, navigate, mac, client])

  const results = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    const scored = items
      .map((item, i) => ({
        item,
        i,
        sc: item.id === 'start' ? 3 : item.id === 'ssh-add' ? 2.5 : score(item, terms),
      }))
      .filter((x): x is { item: Item; i: number; sc: number } => x.sc !== null)
    if (terms.length > 0) scored.sort((a, b) => a.sc - b.sc || a.i - b.i)
    return scored.map((x) => x.item).slice(0, 50)
  }, [items, query])

  const active = Math.min(index, Math.max(results.length - 1, 0))
  const run = (item: Item | undefined) => {
    if (!item) return
    close()
    item.run()
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setIndex((active + 1) % Math.max(results.length, 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setIndex((active - 1 + results.length) % Math.max(results.length, 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(results[active])
    }
  }

  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [active, listId])

  let lastGroup = ''
  return (
    <dialog
      ref={ref}
      aria-label="Command palette"
      onClose={close}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close()
      }}
      className="mx-auto mt-[12vh] mb-auto w-[640px] max-w-[calc(100vw-32px)] border-0 bg-transparent p-0 text-ink backdrop:bg-scrim"
    >
      {open ? (
        <div className="flex max-h-[min(560px,70vh)] flex-col rounded-sm border border-line-strong bg-surface-overlay shadow-lg">
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results.length ? `${listId}-${active}` : undefined}
            aria-label="Search missions, screens and actions"
            placeholder="Go to a mission, screen or action. Type a goal to start a mission."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setIndex(0)
            }}
            onKeyDown={onKeyDown}
            className="h-12 shrink-0 border-0 border-b border-line bg-transparent px-4 text-body text-ink outline-none placeholder:text-ink-muted"
          />
          <div id={listId} role="listbox" aria-label="Results" className="min-h-0 overflow-y-auto py-1">
            {results.length === 0 ? (
              <p className="m-0 px-4 py-3 text-ink-muted">Nothing matches.</p>
            ) : (
              results.map((item, i) => {
                const header = item.group !== lastGroup ? item.group : null
                lastGroup = item.group
                return (
                  <div key={item.id}>
                    {header ? <Spec className="block px-4 pt-3 pb-1">{header}</Spec> : null}
                    <div
                      id={`${listId}-${i}`}
                      role="option"
                      aria-selected={i === active}
                      tabIndex={-1}
                      onMouseMove={() => i !== active && setIndex(i)}
                      onClick={() => run(item)}
                      onKeyDown={() => {}}
                      className={cx(
                        'mx-1 flex cursor-pointer items-center gap-3 rounded-sm px-3 py-2',
                        i === active ? 'bg-signal-soft text-ink' : 'text-ink',
                      )}
                    >
                      <span className="min-w-0 grow truncate">{item.label}</span>
                      {item.hint ? <Spec className="shrink-0">{item.hint}</Spec> : null}
                    </div>
                  </div>
                )
              })
            )}
          </div>
          <Spec className="flex shrink-0 gap-4 border-t border-line px-4 py-2">
            <span>↑↓ MOVE</span>
            <span>↵ OPEN</span>
            <span>ESC CLOSE</span>
          </Spec>
        </div>
      ) : null}
    </dialog>
  )
}
