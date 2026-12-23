// The desktop's one way around: where you are in the repository, what is waiting on you, and every mission a click
// away. It folds to a rail of icons. On macOS it carries the window's controls, as the system's own apps do.

import type { Mission, State } from '@astra/client'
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
  PlusIcon,
  RadarIcon,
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
  WindowControls,
} from '@astra/ui'
import { Link, useRouterState } from '@tanstack/react-router'
import { type ReactNode, useState } from 'react'
import { useAstraState, useConnectivity, useHost, usePlatform, useUi } from '../context'
import { useNeedsYou } from '../needsYou'
import { readStored, writeStored } from '../preferences'
import { missionAgents, missionNo, missionRoute, missionStatus, orderedMissions, roleName } from '../select'
import { paletteShortcut } from './CommandPalette'
import { useFrame } from './Frame'
import { IconButton, menuItemClass, popoverClass, usePopover } from './Menu'
import { UsageMeter } from './UsageMeter'

const MORE_KEY = 'astra.sidebar.more'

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
function AccountMenu({ rail }: { rail: boolean }) {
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
          <Link role="menuitem" to="/setup/repo" className={menuItemClass} onClick={close}>
            Repositories
          </Link>
          <Link role="menuitem" to="/guide" className={menuItemClass} onClick={close}>
            Getting started
          </Link>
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
  const { platform, windowControls, windowActions } = usePlatform()
  const { rail, setRail } = useFrame()
  const path = useRouterState({ select: (r) => r.location.pathname })
  const needs = useNeedsYou().length
  // Waiting on you first, then running, then the rest.
  const missions = orderedMissions(s, ui.repoId).sort(
    (a, b) => Number(missionLine(s, b).tone === 'needsYou') - Number(missionLine(s, a).tone === 'needsYou'),
  )
  const mac = windowControls === 'mac'
  const { tools } = ui

  const at = (to: string) => (to === '/' ? path === '/' : path === to || path.startsWith(`${to}/`))
  const place = (to: string, label: string, icon: ReactNode, badge?: number): Place => ({
    to,
    label,
    icon,
    active: at(to),
    badge,
  })
  const places = [
    place('/', 'Home', <HomeIcon key="i" size={16} />, needs),
    ...(tools.missionControl ? [place('/control', 'Mission Control', <RadarIcon key="i" />)] : []),
    ...(tools.board ? [place('/board', 'Board', <BoardIcon key="i" />)] : []),
    ...(tools.code ? [place('/code', 'Code', <CodeIcon key="i" />)] : []),
    ...(tools.git ? [place('/git', 'Git', <GitBranchIcon key="i" size={16} />)] : []),
    {
      ...place('/agents', 'Agents', <ChipIcon key="i" size={16} />),
      active: at('/agents') || at('/setup/agents'),
    },
  ]
  const more = [
    ...(host.ssh && tools.remotes ? [place('/remotes', 'Remote hosts', <ServerIcon key="i" />)] : []),
    ...(tools.robotics ? [place('/robotics', 'Robotics', <RobotIcon key="i" />)] : []),
    ...(tools.gpu ? [place('/gpu', 'GPU compute', <GpuIcon key="i" />)] : []),
    ...(tools.thermal ? [place('/thermal', 'Thermal design', <ThermalIcon key="i" />)] : []),
  ]
  const [moreOpen, setMoreOpen] = useState(() => readStored(MORE_KEY) === 'open')
  // The tool you are in is always in view, folded or not.
  const shownMore = moreOpen ? more : more.filter((p) => p.active)

  return (
    <aside
      aria-label="Sidebar"
      className={cx(
        'flex h-full shrink-0 flex-col border-r border-line bg-surface-alt text-ink',
        rail ? 'w-[72px]' : 'w-64',
      )}
    >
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
            <div data-tauri-drag-region className="h-full grow" />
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
            <ChevronDownIcon className={cx('transition-transform duration-200', moreOpen && 'rotate-180')} />
            {rail ? null : <span className="text-[13px]">{moreOpen ? 'Fewer tools' : 'More tools'}</span>}
          </button>
        ) : null}
      </nav>

      {rail ? (
        <div className="grow" />
      ) : (
        <section
          aria-labelledby="sidebar-missions"
          className="mt-3 flex min-h-0 grow flex-col border-t border-line"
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
              <li className="px-4 py-1 text-[13px] leading-5 text-ink-muted">None in this repository yet.</li>
            ) : null}
          </ul>
        </section>
      )}

      <div className="flex shrink-0 flex-col border-t border-line">
        {rail ? null : <UsageMeter />}
        <AccountMenu rail={rail} />
      </div>
    </aside>
  )
}
