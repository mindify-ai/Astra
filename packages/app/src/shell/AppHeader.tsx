import type { Person } from '@astra/client'
import { AvatarStack, buttonClass, cx, LogoMark, Spec, WindowControls } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { useAstraState, useConnectivity, useHost, usePlatform, useUi } from '../context'
import { features } from '../features'
import { BackBar } from '../mobile/MobileShell'
import { currentMissionId } from '../select'
import { PaletteButton } from './CommandPalette'
import { useFrame } from './Frame'
import { RemoteIndicator } from './RemoteIndicator'
import { SyncPaused } from './SyncPaused'
import { TerminalButton } from './Terminal'
import { TrialReminder } from './TrialReminder'
import { UpdateBanner } from './UpdateBanner'

export interface AppHeaderProps {
  /** Where you are, in the capitals voice: "Board", "Settings". */
  title?: ReactNode
  /** In place of the title: a mission's own bar draws its number, name and status here. */
  lead?: ReactNode
  /** Right-aligned label on a screen that stands alone (Welcome: "By Mindify AI"). */
  byline?: string
  people?: Person[]
  actions?: ReactNode
  border?: boolean
}

/**
 * The bar over a screen: where you are on the left, what you can do here on the right. Moving around the app is the
 * sidebar's job. Without the sidebar (the way in, a workspace with no project) the bar carries the brand and the
 * window's controls itself; on a phone it is the platform's own top bar.
 */
export function AppHeader({ title, lead, byline, people, actions, border = true }: AppHeaderProps) {
  const { windowControls, windowActions, layout } = usePlatform()
  const { sidebar } = useFrame()
  const { online, relay } = useConnectivity()
  // Remote access: this app is showing one of your computers.
  const { viewing = null, viewerOnly } = useHost().remoteAccess ?? {}
  const reaching = online && relay === 'disconnected'

  // The way in has nowhere to go back to: the brand, and a word on the right.
  if (layout === 'mobile' && !title && !lead)
    return (
      <header className="box-border flex min-h-14 shrink-0 items-center gap-3 px-4 pt-[env(safe-area-inset-top)]">
        <LogoMark />
        <span className="text-label tracking-[0.22em]">ASTRA</span>
        <div className="grow" />
        {byline ? <Spec>{byline}</Spec> : null}
      </header>
    )
  // Back already leads out, so the bar needs no Cancel or Continue beside it.
  if (layout === 'mobile') return <BackBar title={title ?? lead} />

  return (
    <header
      data-tauri-drag-region
      className={cx(
        'box-border flex h-14 shrink-0 items-center gap-x-5 bg-surface px-6',
        border && 'border-b border-line',
      )}
    >
      {!sidebar && windowControls === 'mac' ? <WindowControls platform="mac" {...windowActions} /> : null}
      {sidebar ? null : (
        <Link to="/" className="flex items-center gap-3 text-ink no-underline">
          <LogoMark />
          <span className="text-label tracking-[0.22em]">ASTRA</span>
        </Link>
      )}
      {lead ?? (title ? <span className="truncate text-label uppercase">{title}</span> : null)}
      <div data-tauri-drag-region className="h-full min-w-0 grow" />
      {!online && relay !== 'proRequired' ? (
        <Spec className="flex items-center gap-2" title="Working offline. Changes sync when you reconnect.">
          OFFLINE
        </Spec>
      ) : null}
      {viewing ? (
        <Link
          to="/settings"
          hash={viewerOnly ? 'computers' : 'remote'}
          title={
            reaching
              ? `${viewing.name} is not answering. Changes are kept and sent when it is back.`
              : `Showing ${viewing.name} through remote access. Open Settings to go back.`
          }
          className="max-w-[36ch] truncate font-mono text-spec uppercase text-ink-muted no-underline hover:text-ink"
        >
          {reaching ? 'REACHING' : 'ON'} {viewing.name}
        </Link>
      ) : null}
      {byline ? <Spec>{byline}</Spec> : null}
      {people && people.length > 0 ? <AvatarStack people={people} size={24} /> : null}
      <RemoteIndicator />
      {sidebar ? null : <PaletteButton />}
      {actions}
      {sidebar ? <TerminalButton /> : null}
      {windowControls && windowControls !== 'mac' ? (
        <WindowControls platform={windowControls} {...windowActions} />
      ) : null}
    </header>
  )
}

/** Share (outline), 32px, while sharing is on. */
export function ShareButton({ missionId }: { missionId: string | null }) {
  const ui = useUi()
  const state = useAstraState()
  const target =
    missionId && state.missions[missionId] ? missionId : currentMissionId(state, ui.lastMissionId)
  if (!features.share) return null
  return (
    <button
      type="button"
      className={buttonClass('outline', 'sm')}
      onClick={() => ui.openShare(target)}
      aria-haspopup="dialog"
      disabled={!target}
    >
      Share
    </button>
  )
}

/** The screen beside the sidebar: its bar, any notices, then the content, which scrolls by itself. */
export function Page({
  header,
  children,
  fill = false,
  className,
}: {
  header: ReactNode
  children: ReactNode
  /** The content fits the window and scrolls its own panes (the thread, the map, the editor). */
  fill?: boolean
  className?: string
}) {
  const { layout } = usePlatform()
  return (
    <div
      className={cx(
        'flex flex-col bg-surface text-ink',
        layout === 'mobile' ? 'h-dvh pt-[env(safe-area-inset-top)]' : 'h-full',
      )}
    >
      {header}
      <SyncPaused />
      <TrialReminder />
      <UpdateBanner />
      {fill ? (
        <div className={cx('flex min-h-0 grow flex-col', className)}>{children}</div>
      ) : (
        <div id="astra-screen" className="min-h-0 grow overflow-y-auto">
          <div className={cx('flex min-h-full flex-col', className)}>{children}</div>
        </div>
      )}
    </div>
  )
}
