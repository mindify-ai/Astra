import {
  ChipIcon,
  cx,
  GitBranchIcon,
  HomeIcon,
  ListIcon,
  LogoMark,
  MobileTopBar,
  PlusIcon,
  SettingsIcon,
  Spec,
  TabBar,
} from '@astra/ui'
import type { ReactNode } from 'react'
import { useConnectivity, useHost, usePlatform, useUi } from '../context'
import { useNeedsYou } from '../needsYou'
import { SyncPaused } from '../shell/SyncPaused'
import { TrialReminder } from '../shell/TrialReminder'
import { UpdateBanner } from '../shell/UpdateBanner'
import { useArrivedForward, useBackRenderer, useLinkRenderer } from './links'
import { MobileSidebar } from './MobileSidebar'

export type MobileTab = 'home' | 'missions' | 'agents' | 'git' | 'settings'

/** The five places of the phone app. Home carries a mark while something waits on you. */
export function MobileTabs({ active }: { active: MobileTab }) {
  const { mobileVariant } = usePlatform()
  const ui = useUi()
  const render = useLinkRenderer()
  const needs = useNeedsYou().length
  return (
    <TabBar
      variant={mobileVariant}
      renderLink={render}
      items={[
        { key: 'home', label: 'Home', icon: <HomeIcon />, to: '/', active: active === 'home', badge: needs },
        {
          key: 'missions',
          label: 'Missions',
          icon: <ListIcon />,
          to: '/board',
          active: active === 'missions',
        },
        { key: 'agents', label: 'Agents', icon: <ChipIcon />, to: '/agents', active: active === 'agents' },
        ...(ui.tools.git
          ? [{ key: 'git', label: 'Git', icon: <GitBranchIcon />, to: '/git', active: active === 'git' }]
          : []),
        {
          key: 'settings',
          label: 'Settings',
          icon: <SettingsIcon size={20} />,
          to: '/settings',
          active: active === 'settings',
        },
      ]}
    />
  )
}

/**
 * Phone frame: status-bar inset, a top bar, scrolling content and a bottom bar (tabs or a composer). A screen opened
 * from another one (`pushed`) arrives the way the platform's own do.
 */
export function MobileFrame({
  top,
  bottom,
  floating,
  pushed = false,
  chat = false,
  children,
  className,
}: {
  top: ReactNode
  bottom?: ReactNode
  /** Held over the content's bottom right corner: Android's floating action button. */
  floating?: ReactNode
  pushed?: boolean
  /** Opens at the newest message rather than at the top. */
  chat?: boolean
  children: ReactNode
  className?: string
}) {
  const { mobileVariant } = usePlatform()
  const forward = useArrivedForward()
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-surface pt-[env(safe-area-inset-top)] text-ink">
      {top}
      <SyncPaused />
      <TrialReminder />
      <UpdateBanner />
      <div className="relative flex min-h-0 flex-[1_1_0] flex-col">
        <div
          id={chat ? undefined : 'astra-screen'}
          className={cx(
            'min-h-0 flex-[1_1_0] overflow-y-auto overscroll-contain',
            pushed && forward && (mobileVariant === 'ios' ? 'astra-push-ios' : 'astra-push-android'),
            className,
          )}
        >
          {children}
        </div>
        {floating ? <div className="absolute right-4 bottom-4 z-20">{floating}</div> : null}
      </div>
      {bottom}
    </div>
  )
}

/**
 * Phone navigation, connection status and a shortcut for starting a mission
 * (`plain` leaves that out, before there is a project to start one in).
 */
export function BrandBar({
  plain = false,
  control = false,
  trailing,
}: {
  plain?: boolean
  control?: boolean
  trailing?: ReactNode
} = {}) {
  const ios = usePlatform().mobileVariant === 'ios'
  const { online: connected, relay } = useConnectivity()
  // Refused for the membership is not "offline": the strip under the bar says what it is.
  const online = connected || relay === 'proRequired'
  const render = useLinkRenderer()
  // Remote access: this phone is showing one of your computers.
  const viewing = useHost().remoteAccess?.viewing ?? null
  return (
    <div className={cx('flex shrink-0 items-center justify-between px-4', ios ? 'h-11' : 'h-16')}>
      <div className="-ml-3 flex min-w-0 items-center gap-1">
        {plain ? <LogoMark /> : <MobileSidebar />}
        {control ? (
          render({
            to: '/control',
            className: 'truncate text-heading text-ink no-underline',
            children: 'Mission Control',
          })
        ) : (
          <span className="text-label tracking-[0.22em]">ASTRA</span>
        )}
      </div>
      <span className="flex items-center gap-3">
        {viewing ? (
          <span className="max-w-[40vw] truncate font-mono text-spec uppercase text-ink-muted">
            ON {viewing.name}
          </span>
        ) : null}
        {!online ? <Spec>OFFLINE</Spec> : null}
        {trailing}
        {(ios || control) && !plain
          ? render({
              to: control ? '/?compose=1' : '/missions/new',
              ariaLabel: 'New mission',
              className: 'flex size-11 items-center justify-end text-ink no-underline',
              children: <PlusIcon size={22} />,
            })
          : null}
      </span>
    </div>
  )
}

/** The bar of a screen you opened from another: back, its name, and what it offers on the right. */
export function BackBar({
  title,
  to = '/',
  trailing,
}: {
  title: ReactNode
  /** Where back leads when this screen was opened directly. */
  to?: string
  trailing?: ReactNode
}) {
  const { mobileVariant } = usePlatform()
  const back = useBackRenderer()
  return (
    <MobileTopBar
      variant={mobileVariant}
      title={title}
      back={{ to, label: 'Back' }}
      renderLink={back}
      trailing={trailing}
    />
  )
}
