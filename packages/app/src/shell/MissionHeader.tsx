import type { Id } from '@astra/client'
import { cx, Data, formatDiffStats, MoreIcon, Spec, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { useAstraState, usePlatform } from '../context'
import { members, missionNo } from '../select'
import { MissionActions } from '../shared/missionActions'
import { AppHeader, ShareButton } from './AppHeader'
import { IconButton, popoverClass, usePopover } from './Menu'
import { missionLine } from './Sidebar'

export type MissionView = 'thread' | 'map' | 'review' | 'merged'

const routes = {
  thread: '/missions/$missionId',
  map: '/missions/$missionId/map',
  review: '/missions/$missionId/review',
  merged: '/missions/$missionId/merged',
} as const

/** What you rarely do to a mission, out of the way of what you do all the time: archive it, delete it. */
function MissionMenu({ missionId }: { missionId: Id }) {
  const { open, setOpen, ref } = usePopover()
  const s = useAstraState()
  const mission = s.missions[missionId]
  return (
    <div ref={ref} className="relative">
      <IconButton label="Mission options" popup="dialog" expanded={open} onClick={() => setOpen(!open)}>
        <MoreIcon strokeWidth={2.5} />
      </IconButton>
      {open && mission ? (
        <div
          role="dialog"
          aria-label="Mission options"
          className={cx(popoverClass, 'top-10 right-0 w-80 gap-3 p-4')}
        >
          <Spec>Mission {missionNo(mission)}</Spec>
          <p className="m-0 text-[13px] leading-5 text-ink-muted">
            {mission.archivedAt
              ? 'Unarchive it to work on it again.'
              : 'Archiving stops its agents and keeps everything. Deleting removes its history.'}
          </p>
          <MissionActions missionId={missionId} />
        </div>
      ) : null}
    </div>
  )
}

/** A mission's views as tabs: its thread, map, results and summary, each one click from the others. */
export function MissionTabs({ missionId, view }: { missionId: Id; view: MissionView }) {
  const s = useAstraState()
  const results = Object.values(s.results).filter((r) => r.missionId === missionId).length
  const tabs: { view: MissionView; label: string; count?: number }[] = [
    { view: 'thread', label: 'Thread' },
    { view: 'map', label: 'Map' },
    ...(results > 0 || view === 'review'
      ? [{ view: 'review' as const, label: 'Results', count: results }]
      : []),
    ...(s.merges[missionId] || view === 'merged' ? [{ view: 'merged' as const, label: 'Summary' }] : []),
  ]
  return (
    <nav aria-label="Mission views" className="flex h-full gap-6">
      {tabs.map((t) => (
        <Link
          key={t.view}
          to={routes[t.view]}
          params={{ missionId }}
          // The thread's address starts the others': only the view itself is current.
          activeOptions={{ exact: true }}
          aria-current={t.view === view ? 'page' : undefined}
          className={cx(
            'astra-tab flex h-full items-center gap-2 text-[12px] font-semibold tracking-[0.14em] uppercase no-underline transition-colors',
            t.view === view ? 'text-ink' : 'text-ink-muted hover:text-ink',
          )}
        >
          {t.label}
          {t.count ? <Spec>{t.count}</Spec> : null}
        </Link>
      ))}
    </nav>
  )
}

/**
 * The bar over every view of one mission: which mission and how it stands, then its views as tabs, with this view's
 * own controls at their end.
 */
export function MissionHeader({
  missionId,
  view,
  tools,
}: {
  missionId: Id
  view: MissionView
  /** This view's own controls, at the end of the tabs. */
  tools?: ReactNode
}) {
  const s = useAstraState()
  const { layout } = usePlatform()
  const mission = s.missions[missionId]
  if (!mission) return <AppHeader title="Mission" />
  const mobile = layout === 'mobile'
  const line = missionLine(s, mission)
  return (
    <>
      <AppHeader
        border={false}
        title={`Mission ${missionNo(mission)}`}
        lead={
          mobile ? undefined : (
            <div className="flex min-w-0 items-center gap-3">
              <Spec className="shrink-0">{missionNo(mission)}</Spec>
              <h1 className="m-0 truncate text-heading">{mission.title}</h1>
              <Status tone={line.tone} className="shrink-0">
                {line.words}
              </Status>
            </div>
          )
        }
        people={members(s, missionId).map((p) => p.person)}
        actions={
          mobile ? null : (
            <>
              <ShareButton missionId={missionId} />
              <MissionMenu missionId={missionId} />
            </>
          )
        }
      />
      {mobile ? (
        <div className="flex shrink-0 flex-col gap-1 px-4 pt-1 pb-3">
          <h1 className="m-0 text-title">{mission.title}</h1>
          <Status tone={line.tone}>{line.words}</Status>
        </div>
      ) : null}
      <div
        className={cx(
          'flex h-11 shrink-0 items-center gap-x-6 border-b border-line',
          mobile ? 'overflow-x-auto px-4' : 'px-6',
        )}
      >
        <MissionTabs missionId={missionId} view={view} />
        <div className="grow" />
        {mission.stats && !mobile ? (
          <Data className="truncate text-ink-muted max-[1180px]:hidden">
            {mission.branch} · {formatDiffStats(mission.stats, 'files changed')}
          </Data>
        ) : null}
        {tools}
      </div>
    </>
  )
}
