import {
  ChipIcon,
  CloseIcon,
  CodeIcon,
  GitBranchIcon,
  GpuIcon,
  HomeIcon,
  ListIcon,
  LogoMark,
  NoteIcon,
  PlugIcon,
  PlusIcon,
  RadarIcon,
  RobotIcon,
  ServerIcon,
  SettingsIcon,
  SidebarIcon,
  Spec,
  ThermalIcon,
  UsersIcon,
} from '@astra/ui'
import { useRouterState } from '@tanstack/react-router'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useUi } from '../context'
import { features } from '../features'
import { useNeedsYou } from '../needsYou'
import { useLinkRenderer } from './links'

/** A native dialog keeps keyboard focus and screen readers inside the drawer while it is open. */
export function MobileSidebar() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (open) dialog.current?.showModal()
    else if (dialog.current?.open) dialog.current.close()
  }, [open])
  const { tools } = useUi()
  const render = useLinkRenderer()
  const needs = useNeedsYou().length
  const path = useRouterState({
    select: (r) => (r.location.search.compose === 1 ? '/?compose=1' : r.location.pathname),
  })
  const link = (to: string, label: string, icon: ReactNode, badge?: number) =>
    render({
      to,
      ariaLabel: label,
      current: path === to,
      className:
        'flex min-h-12 items-center gap-3 rounded-xl px-3 text-ink no-underline active:bg-surface-raised aria-[current=page]:bg-signal-soft aria-[current=page]:text-signal',
      children: (
        <>
          {icon}
          <span className="grow">{label}</span>
          {badge ? <Spec>{badge}</Spec> : null}
        </>
      ),
    })
  return (
    <>
      <button
        type="button"
        aria-label="Open sidebar"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className="flex size-11 items-center justify-center border-0 bg-transparent text-ink"
      >
        <SidebarIcon size={22} />
      </button>
      <dialog
        ref={dialog}
        aria-label="Astra sidebar"
        onClose={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false)
        }}
        onClick={(event) => {
          if (event.target === dialog.current || (event.target as Element).closest('a')) setOpen(false)
        }}
        className="m-0 h-dvh max-h-none w-[min(86vw,330px)] max-w-none border-0 bg-surface p-0 text-ink shadow-xl backdrop:bg-scrim"
      >
        {open && (
          <div className="flex h-full flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
            <div className="flex items-center gap-3 border-b border-line py-2 pr-2 pl-6">
              <LogoMark />
              <span className="grow text-label tracking-[0.22em]">ASTRA</span>
              <button
                type="button"
                aria-label="Close sidebar"
                className="flex size-11 items-center justify-center border-0 bg-transparent text-ink"
                onClick={() => setOpen(false)}
              >
                <CloseIcon />
              </button>
            </div>
            <nav aria-label="Workspace" className="min-h-0 grow overflow-y-auto overscroll-contain p-3">
              {link('/', tools.missionControl ? 'Mission Control' : 'Home', <HomeIcon />)}
              {link('/?compose=1', 'New mission', <PlusIcon />)}
              {link('/board', 'Missions', <ListIcon />, needs)}
              {tools.missionControl && link('/control', 'Radar & activity', <RadarIcon />)}
              <div className="mx-3 my-2 border-t border-line" />
              {link('/agents', 'Agents', <ChipIcon />)}
              {link('/skills', 'Skills & MCP', <PlugIcon />)}
              {tools.notes && link('/notes', 'Notes', <NoteIcon />)}
              {tools.code && link('/code', 'Code', <CodeIcon />)}
              {tools.git && link('/git', 'Git', <GitBranchIcon />)}
              {features.share && link('/people', 'People', <UsersIcon />)}
              {tools.remotes && link('/remotes', 'Remote hosts', <ServerIcon />)}
              {tools.robotics && link('/robotics', 'Robotics', <RobotIcon />)}
              {tools.gpu && link('/gpu', 'GPU compute', <GpuIcon />)}
              {tools.thermal && link('/thermal', 'Thermal design', <ThermalIcon />)}
              {link('/guide', 'Guide', <LogoMark />)}
            </nav>
            <div className="border-t border-line p-3">{link('/settings', 'Settings', <SettingsIcon />)}</div>
          </div>
        )}
      </dialog>
    </>
  )
}
