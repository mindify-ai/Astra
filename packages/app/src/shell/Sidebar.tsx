// The desktop's one way around: where you are in the repository, what is waiting on you, and every mission a click
// away. It folds to a rail of icons. On macOS it carries the window's controls, as the system's own apps do.

import { createNote, type Mission, mayWriteNotes, noteTitle, orderedNotes, type State } from '@astra/client'
import {
  Avatar,
  BoardIcon,
  buttonClass,
  ChevronDownIcon,
  ChipIcon,
  CodeIcon,
  cx,
  Dot,
  Eyebrow,
  GitBranchIcon,
  GlobeIcon,
  GpuIcon,
  HomeIcon,
  LogoMark,
  NoteIcon,
  PlugIcon,
  PlusIcon,
  RadarIcon,
  ResizeHandle,
  RobotIcon,
  SearchIcon,
  Select,
  ServerIcon,
  SettingsIcon,
  SidebarIcon,
  Spec,
  SpecStatus,
  ThermalIcon,
  type Tone,
  useResizable,
  WindowControls,
} from '@astra/ui'
import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import { type ReactNode, useState } from 'react'
import { useAstraState, useClient, useConnectivity, useHost, usePlatform, useUi } from '../context'
import { useNeedsYou } from '../needsYou'
import { readStored, writeStored } from '../preferences'
import { missionAgents, missionNo, missionRoute, missionStatus, orderedMissions, roleName } from '../select'
import { Check } from '../shared/check'
import {
  defaultSidebar,
  foldSidebarItem,
  moveSidebarItem,
  placeSidebarItem,
  type SidebarItemId,
  sameSidebar,
} from '../sidebar'
import { paletteShortcut } from './CommandPalette'
import { useFrame } from './Frame'
import { IconButton, menuItemClass, popoverClass, usePopover } from './Menu'
import { UsageMeter } from './UsageMeter'
import { useWindowSize } from './windowSize'

const MORE_KEY = 'astra.sidebar.more'
/** How many notes the sidebar lists; the rest are a click away on the Notes screen. */
const RECENT_NOTES = 5
/** The open sidebar's width: what it starts at, and the least that still fits its header on every platform. */
const WIDTH = 256
const MIN_WIDTH = 224
/** The most, and never more than 40% of the window: the screen beside it is what the window is for. */
const MAX_WIDTH = 480

/** What a mission is doing, in a few words: who waits for you, or its status. */
export function missionLine(s: State, m: Mission): { tone: Tone; words: string } {
  const asking = missionAgents(s, m.id).find((ma) => ma.status === 'needsYou')
  if (m.status !== 'merged' && asking)
    return { tone: 'needsYou', words: `${roleName[asking.role]} needs you` }
  if (m.status === 'needsYou' && Object.values(s.results).some((r) => r.missionId === m.id))
    return { tone: 'needsYou', words: 'Pick a result' }
  const st = missionStatus[m.status]
  return { tone: st.tone, words: st.label }
}

interface Place {
  id: SidebarItemId
  to: string
  label: string
  icon: ReactNode
  active: boolean
  badge?: number
}

function PlaceLink({ place, rail }: { place: Place; rail: boolean }) {
  return (
    <Link
      to={place.to}
      activeOptions={{ exact: true }}
      aria-label={rail ? `${place.label}${place.badge ? `, ${place.badge} waiting on you` : ''}` : undefined}
      title={rail ? place.label : undefined}
      aria-current={place.active ? 'page' : undefined}
      className={cx(
        'relative flex h-9 shrink-0 items-center border-l-2 no-underline transition-colors',
        rail ? 'justify-center border-r-2 border-r-transparent' : 'gap-3 pr-4 pl-3.5',
        place.active
          ? 'border-l-signal bg-surface-raised text-ink'
          : 'border-l-transparent text-ink-muted hover:text-ink',
      )}
    >
      {place.icon}
      {rail ? null : (
        <span className="grow text-[12px] leading-4 font-semibold tracking-[0.12em] uppercase">
          {place.label}
          {place.badge ? <span className="sr-only">, </span> : null}
        </span>
      )}
      {place.badge ? (
        rail ? (
          <Dot tone="needsYou" className="absolute top-2 right-5" />
        ) : (
          <span className="flex items-center gap-1.5 font-mono text-spec text-warning">
            <Dot tone="needsYou" />
            {place.badge}
            <span className="sr-only"> waiting on you</span>
          </span>
        )
      ) : null}
    </Link>
  )
}

/** You, and everything about the app rather than the work: settings, features, repositories, signing in and out. */
function AccountMenu({ rail, onCustomize }: { rail: boolean; onCustomize: () => void }) {
  const s = useAstraState()
  const host = useHost()
  const { relay, online } = useConnectivity()
  const { open, setOpen, ref } = usePopover()
  const me = s.people[s.me]
  const close = () => setOpen(false)
  const words =
    relay === 'connected'
      ? 'Synced'
      : relay === 'proRequired'
        ? 'Not syncing'
        : !online
          ? 'Offline'
          : relay === 'disconnected'
            ? 'Reconnecting'
            : 'This device only'
  return (
    <div ref={ref} className="relative min-w-0 grow">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account and settings${me ? `: ${me.name}` : ''}`}
        onClick={() => setOpen((o) => !o)}
        className={cx(
          'flex h-12 w-full items-center border-0 bg-transparent p-0 text-left text-ink hover:bg-surface-raised',
          rail ? 'justify-center' : 'gap-3 px-4',
        )}
      >
        {me ? <Avatar initials={me.initials} /> : <SettingsIcon />}
        {rail ? null : (
          <>
            <span className="flex min-w-0 grow flex-col">
              <span className="truncate text-[13px] leading-4 font-medium">{me?.name ?? 'Settings'}</span>
              <span className="truncate text-[12px] leading-4 text-ink-muted">{words}</span>
            </span>
            <ChevronDownIcon className="shrink-0 rotate-180 text-ink-muted" />
          </>
        )}
      </button>
      {open ? (
        <div
          role="menu"
          aria-label="Account and settings"
          className={cx(popoverClass, 'bottom-13 left-2 w-60 py-2')}
        >
          <Link role="menuitem" to="/settings" className={menuItemClass} onClick={close}>
            Settings
          </Link>
          <Link role="menuitem" to="/settings" hash="features" className={menuItemClass} onClick={close}>
            Turn features on or off
          </Link>
          <button
            type="button"
            role="menuitem"
            className={menuItemClass}
            onClick={() => {
              close()
              onCustomize()
            }}
          >
            Customize sidebar
          </button>
          <Link role="menuitem" to="/setup/repo" className={menuItemClass} onClick={close}>
            Repositories
          </Link>
          <Link role="menuitem" to="/guide" className={menuItemClass} onClick={close}>
            Getting started
          </Link>
          {host.usage ? (
            <Link role="menuitem" to="/usage" className={menuItemClass} onClick={close}>
              Usage of Astra
            </Link>
          ) : null}
          {(host.account && !host.account.person) || host.signOut ? (
            <div className="my-2 border-t border-line" />
          ) : null}
          {host.account && !host.account.person ? (
            <Link role="menuitem" to="/signin" className={menuItemClass} onClick={close}>
              Sign in to sync
            </Link>
          ) : null}
          {host.signOut ? (
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                close()
                host.signOut?.()
              }}
            >
              Sign out
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function Sidebar() {
  const s = useAstraState()
  const ui = useUi()
  const host = useHost()
  const client = useClient()
  const navigate = useNavigate()
  const { platform, windowControls, windowActions } = usePlatform()
  const { rail, setRail } = useFrame()
  const [width, resizeWidth] = useResizable({
    storageKey: 'astra.size.sidebar',
    initial: WIDTH,
    min: MIN_WIDTH,
    max: Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(useWindowSize().width * 0.4))),
    axis: 'x',
  })
  const path = useRouterState({ select: (r) => r.location.pathname })
  const needs = useNeedsYou().length
  // Waiting on you first, then running, then the rest.
  const missions = orderedMissions(s, ui.repoId).sort(
    (a, b) => Number(missionLine(s, b).tone === 'needsYou') - Number(missionLine(s, a).tone === 'needsYou'),
  )
  const mac = windowControls === 'mac'
  const { tools } = ui

  const at = (to: string) => (to === '/' ? path === '/' : path === to || path.startsWith(`${to}/`))
  const place = (id: SidebarItemId, to: string, label: string, icon: ReactNode, badge?: number): Place => ({
    id,
    to,
    label,
    icon,
    active: at(to),
    badge,
  })
  // Every place this app has here; a tool turned off in Settings, or one this machine cannot run, is not one.
  const available: Partial<Record<SidebarItemId, Place>> = {
    home: place('home', '/', 'Home', <HomeIcon key="i" size={16} />, needs),
    ...(tools.missionControl
      ? { control: place('control', '/control', 'Mission Control', <RadarIcon key="i" />) }
      : {}),
    ...(tools.board ? { board: place('board', '/board', 'Board', <BoardIcon key="i" />) } : {}),
    ...(tools.code ? { code: place('code', '/code', 'Code', <CodeIcon key="i" />) } : {}),
    ...(tools.git ? { git: place('git', '/git', 'Git', <GitBranchIcon key="i" size={16} />) } : {}),
    agents: {
      ...place('agents', '/agents', 'Agents', <ChipIcon key="i" size={16} />),
      active: at('/agents') || at('/setup/agents'),
    },
    skills: place('skills', '/skills', 'Skills & MCP', <PlugIcon key="i" />),
    ...(tools.notes ? { notes: place('notes', '/notes', 'Notes', <NoteIcon key="i" />) } : {}),
    ...(host.ssh && tools.remotes
      ? { remotes: place('remotes', '/remotes', 'Remote hosts', <ServerIcon key="i" />) }
      : {}),
    ...(tools.robotics
      ? { robotics: place('robotics', '/robotics', 'Robotics', <RobotIcon key="i" />) }
      : {}),
    ...(tools.gpu ? { gpu: place('gpu', '/gpu', 'GPU compute', <GpuIcon key="i" />) } : {}),
    ...(tools.thermal
      ? { thermal: place('thermal', '/thermal', 'Thermal design', <ThermalIcon key="i" />) }
      : {}),
  }
  // In the order, and above or under "More tools", as this person arranged them.
  const layout = ui.sidebar
  const ordered = layout.order.flatMap((id) => available[id] ?? [])
  const places = ordered.filter((p) => !layout.folded.includes(p.id))
  const more = ordered.filter((p) => layout.folded.includes(p.id))
  const [moreOpen, setMoreOpen] = useState(() => readStored(MORE_KEY) === 'open')
  // The tool you are in is always in view, folded or not.
  const shownMore = moreOpen ? more : more.filter((p) => p.active)
  const [editing, setEditing] = useState(false)
  const customizing = editing && !rail
  const notes = tools.notes && layout.sections.notes ? orderedNotes(s).slice(0, RECENT_NOTES) : []
  const noteCount = Object.keys(s.notes).length
  const newNote = async () => {
    const id = await createNote(client)
    void navigate({ to: '/notes/$noteId', params: { noteId: id } })
  }

  return (
    <aside
      aria-label="Sidebar"
      style={rail ? undefined : { width }}
      className={cx(
        'relative box-border flex h-full shrink-0 flex-col border-r border-line bg-surface-alt text-ink',
        rail && 'w-[72px]',
      )}
    >
      {rail ? null : <ResizeHandle {...resizeWidth} label="Resize sidebar" />}
      <div
        data-tauri-drag-region
        className={cx('flex h-14 shrink-0 items-center', rail ? 'justify-center' : 'gap-4 pr-3 pl-4')}
      >
        {mac ? <WindowControls platform="mac" {...windowActions} /> : null}
        {rail && mac ? null : (
          <Link to="/" aria-label="Astra home" className="flex items-center gap-2.5 text-ink no-underline">
            <LogoMark size={18} />
            {rail ? null : <span className="text-label tracking-[0.22em]">ASTRA</span>}
          </Link>
        )}
        {rail ? null : (
          <>
            <div data-tauri-drag-region className="-ml-4 h-full grow" />
            <IconButton
              label="Fold the sidebar"
              title={`Fold the sidebar (${mac ? '⌘' : 'Ctrl+'}\\)`}
              onClick={() => setRail(true)}
            >
              <SidebarIcon />
            </IconButton>
          </>
        )}
      </div>

      <div className={cx('flex shrink-0 flex-col gap-2 pb-3', rail ? 'items-center' : 'px-3')}>
        {rail ? (
          <IconButton label="Open the sidebar" onClick={() => setRail(false)}>
            <SidebarIcon />
          </IconButton>
        ) : (
          <Select
            aria-label="Repository"
            size="sm"
            ground="page"
            mono
            value={ui.repoId}
            onChange={(e) => ui.setRepoId(e.target.value)}
            className="w-full"
          >
            {Object.values(s.repositories).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        )}
        {rail ? (
          <IconButton label="Command palette" popup="dialog" onClick={() => ui.setPaletteOpen(true)}>
            <SearchIcon />
          </IconButton>
        ) : (
          <button
            type="button"
            aria-label="Command palette"
            aria-haspopup="dialog"
            title="Go to anything, run an action"
            onClick={() => ui.setPaletteOpen(true)}
            className="flex h-8 items-center gap-2 rounded-sm border border-line bg-transparent px-2 text-ink-muted transition-colors hover:border-line-strong hover:text-ink"
          >
            <SearchIcon size={14} />
            <span className="grow text-left text-[13px]">Go to anything</span>
            <Spec>{paletteShortcut(platform === 'mac')}</Spec>
          </button>
        )}
        <Link
          to="/missions/new"
          aria-label={rail ? 'New mission' : undefined}
          title={rail ? 'New mission' : undefined}
          className={buttonClass('primary', 'sm', rail ? 'size-8 px-0!' : 'w-full')}
        >
          {rail ? <PlusIcon /> : 'New mission'}
        </Link>
      </div>

      {customizing ? (
        <SidebarEditor
          places={ordered}
          sections={tools.notes ? ['notes', 'missions'] : ['missions']}
          onDone={() => setEditing(false)}
        />
      ) : (
        <>
          <nav aria-label="Main" className="flex shrink-0 flex-col">
            {places.map((p) => (
              <PlaceLink key={p.to} place={p} rail={rail} />
            ))}
            {shownMore.map((p) => (
              <PlaceLink key={p.to} place={p} rail={rail} />
            ))}
            {tools.miniBrowser && moreOpen ? (
              <button
                type="button"
                aria-label="Mini browser"
                aria-pressed={ui.miniBrowserOpen}
                title="Mini browser: a small window that stays over every screen"
                onClick={() => ui.setMiniBrowserOpen(!ui.miniBrowserOpen)}
                className={cx(
                  'flex h-9 items-center border-0 bg-transparent hover:text-ink',
                  rail ? 'justify-center p-0' : 'gap-3 px-4 text-left',
                  ui.miniBrowserOpen ? 'text-ink' : 'text-ink-muted',
                )}
              >
                <GlobeIcon />
                {rail ? null : (
                  <span className="text-[12px] leading-4 font-semibold tracking-[0.12em] uppercase">
                    Mini browser
                  </span>
                )}
              </button>
            ) : null}
            {more.length > 0 || tools.miniBrowser ? (
              <button
                type="button"
                aria-expanded={moreOpen}
                aria-label={rail ? (moreOpen ? 'Fewer tools' : 'More tools') : undefined}
                title={rail ? (moreOpen ? 'Fewer tools' : 'More tools') : undefined}
                onClick={() => {
                  writeStored(MORE_KEY, moreOpen ? 'closed' : 'open')
                  setMoreOpen(!moreOpen)
                }}
                className={cx(
                  'flex h-9 items-center border-0 bg-transparent text-ink-muted hover:text-ink',
                  rail ? 'justify-center p-0' : 'gap-3 px-4 text-left',
                )}
              >
                <ChevronDownIcon
                  className={cx('transition-transform duration-200', moreOpen && 'rotate-180')}
                />
                {rail ? null : <span className="text-[13px]">{moreOpen ? 'Fewer tools' : 'More tools'}</span>}
              </button>
            ) : null}
          </nav>
          <SidebarLists
            rail={rail}
            notes={notes}
            noteCount={noteCount}
            onNewNote={mayWriteNotes(s) ? newNote : null}
          >
            {layout.sections.missions ? (
              <section
                aria-labelledby="sidebar-missions"
                className="flex min-h-0 grow flex-col border-t border-line"
              >
                <Eyebrow as="h2" id="sidebar-missions" className="px-4 pt-4 pb-2">
                  Missions
                </Eyebrow>
                <ul className="m-0 min-h-0 grow list-none overflow-y-auto p-0 pb-3">
                  {missions.map((m) => {
                    const line = missionLine(s, m)
                    const active = path === `/missions/${m.id}` || path.startsWith(`/missions/${m.id}/`)
                    return (
                      <li key={m.id}>
                        <Link
                          to={active ? '/missions/$missionId' : missionRoute(s, m)}
                          params={{ missionId: m.id }}
                          activeOptions={{ exact: true }}
                          aria-current={active ? 'true' : undefined}
                          title={m.title}
                          className={cx(
                            'flex flex-col gap-0.5 border-l-2 py-2 pr-4 pl-3.5 text-ink no-underline transition-colors',
                            active
                              ? 'border-l-signal bg-surface-raised'
                              : 'border-l-transparent hover:bg-surface-raised',
                          )}
                        >
                          <span className="truncate text-[13px] leading-5">{m.title}</span>
                          <span className="truncate">
                            <SpecStatus tone={line.tone}>
                              {missionNo(m)} · {line.words}
                            </SpecStatus>
                          </span>
                        </Link>
                      </li>
                    )
                  })}
                  {missions.length === 0 ? (
                    <li className="px-4 py-1 text-[13px] leading-5 text-ink-muted">
                      None in this repository yet.
                    </li>
                  ) : null}
                </ul>
              </section>
            ) : null}
          </SidebarLists>
        </>
      )}

      <div className="flex shrink-0 flex-col border-t border-line">
        {rail ? null : <UsageMeter />}
        <AccountMenu
          rail={rail}
          onCustomize={() => {
            setRail(false)
            setEditing(true)
          }}
        />
      </div>
    </aside>
  )
}

/** The lists under the places: recent notes, then the repository's missions. A rail shows neither. */
function SidebarLists({
  rail,
  notes,
  noteCount,
  onNewNote,
  children,
}: {
  rail: boolean
  notes: ReturnType<typeof orderedNotes>
  noteCount: number
  /** Null when this person cannot write notes (not an Astra Member). */
  onNewNote: (() => void) | null
  children: ReactNode
}) {
  const path = useRouterState({ select: (r) => r.location.pathname })
  const { tools, sidebar } = useUi()
  if (rail) return <div className="grow" />
  const showNotes = tools.notes && sidebar.sections.notes
  return (
    <div className="mt-3 flex min-h-0 grow flex-col">
      {showNotes ? (
        <section aria-labelledby="sidebar-notes" className="flex shrink-0 flex-col border-t border-line pb-2">
          <div className="flex items-center justify-between pt-2 pr-2 pl-4">
            <Eyebrow as="h2" id="sidebar-notes">
              Notes
            </Eyebrow>
            {onNewNote ? (
              <IconButton label="New note" onClick={onNewNote} className="size-7">
                <PlusIcon size={14} />
              </IconButton>
            ) : (
              <span className="h-7" />
            )}
          </div>
          <ul className="m-0 list-none p-0">
            {notes.map((n) => {
              const active = path === `/notes/${n.id}`
              return (
                <li key={n.id}>
                  <Link
                    to="/notes/$noteId"
                    params={{ noteId: n.id }}
                    aria-current={active ? 'page' : undefined}
                    title={noteTitle(n)}
                    className={cx(
                      'flex h-8 items-center border-l-2 pr-4 pl-3.5 text-ink no-underline transition-colors',
                      active
                        ? 'border-l-signal bg-surface-raised'
                        : 'border-l-transparent hover:bg-surface-raised',
                    )}
                  >
                    <span className="truncate text-[13px] leading-5">{noteTitle(n)}</span>
                  </Link>
                </li>
              )
            })}
            {notes.length === 0 ? (
              <li className="px-4 py-1 text-[13px] leading-5 text-ink-muted">
                {onNewNote ? 'No notes yet.' : 'Part of Astra Member.'}
              </li>
            ) : null}
            {noteCount > notes.length ? (
              <li>
                <Link
                  to="/notes"
                  className="flex h-8 items-center pr-4 pl-4 text-[13px] text-ink-muted no-underline hover:text-ink"
                >
                  All {noteCount} notes
                </Link>
              </li>
            ) : null}
          </ul>
        </section>
      ) : null}
      {children ?? <div className="grow" />}
    </div>
  )
}

const sectionName = { notes: 'Recent notes', missions: 'Missions' } as const

/**
 * Arranging the sidebar: drag a place (or use its arrows) to reorder, choose which wait under "More tools", and
 * which lists show. Every change applies and is kept at once.
 */
function SidebarEditor({
  places,
  sections,
  onDone,
}: {
  places: Place[]
  sections: readonly ('notes' | 'missions')[]
  onDone: () => void
}) {
  const { sidebar, setSidebar } = useUi()
  const [dragging, setDragging] = useState<SidebarItemId | null>(null)
  const [over, setOver] = useState<SidebarItemId | 'end' | null>(null)
  const shown = places.map((p) => p.id)
  const drop = (before: SidebarItemId | null) => {
    if (dragging) setSidebar(placeSidebarItem(sidebar, dragging, before))
    setDragging(null)
    setOver(null)
  }
  const arrow =
    'flex size-7 items-center justify-center border-0 bg-transparent p-0 text-ink-muted hover:bg-surface-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent'
  return (
    <section aria-label="Customize sidebar" className="flex min-h-0 grow flex-col overflow-y-auto">
      <div className="flex items-center justify-between px-4 pt-1 pb-2">
        <Eyebrow as="h2">Customize</Eyebrow>
        <button type="button" className={buttonClass('outline', 'sm', 'h-7! px-3!')} onClick={onDone}>
          Done
        </button>
      </div>
      <p className="m-0 px-4 pb-2 text-[13px] leading-5 text-ink-muted">
        Drag to reorder. Fold a place to keep it under More tools.
      </p>
      <ul className="m-0 list-none p-0">
        {places.map((p, i) => {
          const folded = sidebar.folded.includes(p.id)
          return (
            <li
              key={p.id}
              draggable
              onDragStart={(e) => {
                setDragging(p.id)
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData('text/plain', p.label)
              }}
              onDragOver={(e) => {
                if (!dragging) return
                e.preventDefault()
                setOver(p.id)
              }}
              onDrop={(e) => {
                e.preventDefault()
                drop(p.id)
              }}
              onDragEnd={() => {
                setDragging(null)
                setOver(null)
              }}
              className={cx(
                'flex h-9 cursor-grab items-center gap-2 border-t-2 pr-2 pl-4',
                over === p.id && dragging !== p.id ? 'border-t-signal' : 'border-t-transparent',
                dragging === p.id && 'opacity-50',
              )}
            >
              <span className={cx('flex shrink-0', folded ? 'text-ink-muted' : 'text-ink')}>{p.icon}</span>
              <span
                className={cx(
                  'min-w-0 grow truncate text-[12px] leading-4 font-semibold tracking-[0.12em] uppercase',
                  folded ? 'text-ink-muted' : 'text-ink',
                )}
              >
                {p.label}
              </span>
              {p.id === 'home' ? null : (
                <button
                  type="button"
                  aria-pressed={folded}
                  aria-label={`Keep ${p.label} under More tools`}
                  title={
                    folded ? 'Under More tools. Click to show it always' : 'Always shown. Click to fold it'
                  }
                  onClick={() => setSidebar(foldSidebarItem(sidebar, p.id, !folded))}
                  className="h-7 shrink-0 border-0 bg-transparent px-1 font-mono text-spec text-ink-muted uppercase hover:text-ink"
                >
                  {folded ? 'Folded' : 'Shown'}
                </button>
              )}
              <button
                type="button"
                aria-label={`Move ${p.label} up`}
                disabled={i === 0}
                onClick={() => setSidebar(moveSidebarItem(sidebar, p.id, -1, shown))}
                className={arrow}
              >
                <ChevronDownIcon className="rotate-180" />
              </button>
              <button
                type="button"
                aria-label={`Move ${p.label} down`}
                disabled={i === places.length - 1}
                onClick={() => setSidebar(moveSidebarItem(sidebar, p.id, 1, shown))}
                className={arrow}
              >
                <ChevronDownIcon />
              </button>
            </li>
          )
        })}
        <li
          aria-hidden="true"
          onDragOver={(e) => {
            if (!dragging) return
            e.preventDefault()
            setOver('end')
          }}
          onDrop={(e) => {
            e.preventDefault()
            drop(null)
          }}
          className={cx('h-3 border-t-2', over === 'end' ? 'border-t-signal' : 'border-t-transparent')}
        />
      </ul>
      <div className="mt-2 flex flex-col gap-2 border-t border-line px-4 py-3">
        <Eyebrow as="h3">Lists</Eyebrow>
        {sections.map((id) => (
          <Check
            key={id}
            checked={sidebar.sections[id]}
            onChange={(on) => setSidebar({ ...sidebar, sections: { ...sidebar.sections, [id]: on } })}
          >
            {sectionName[id]}
          </Check>
        ))}
      </div>
      <div className="px-4 pb-4">
        <button
          type="button"
          disabled={sameSidebar(sidebar, defaultSidebar)}
          onClick={() => setSidebar(defaultSidebar)}
          className="border-0 bg-transparent p-0 text-[13px] text-ink-muted underline hover:text-ink disabled:no-underline disabled:opacity-50"
        >
          Reset to the default
        </button>
      </div>
    </section>
  )
}
