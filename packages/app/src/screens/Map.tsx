import {
  agentCommand,
  decisionOf,
  type MissionAgent,
  parallelBuilders,
  type Role,
  type Topology,
  topologyInfo,
  topologyOf,
  workModeOf,
} from '@astra/client'
import {
  Badge,
  Button,
  buttonClass,
  cx,
  Data,
  Dot,
  Eyebrow,
  KVList,
  LogWell,
  ResizeHandle,
  Spec,
  Status,
  type Tone,
  toneTextClass,
  useResizable,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useAstraState, useClient, useUi } from '../context'
import {
  agentNames,
  agentOf,
  agentStatus,
  canSteer,
  hhmm,
  members,
  missionAgents,
  missionNo,
  personName,
} from '../select'
import { DecisionPanel, decidedBy, oddsOf, shapeTitle, useChooseTopology } from '../shared/decision'
import { ArchivedBanner, MissionActions } from '../shared/missionActions'
import { AddAgentForm, AgentControls, useCanChangeTeam } from '../shared/missionTeam'
import { TopologyGlyph } from '../shared/topology'
import { workModeShort } from '../shared/workMode'
import { AppHeader, NewMissionButton, Page, ShareButton } from '../shell/AppHeader'
import { MissionNotFound, useMissionPresence } from './common'
import {
  CENTER,
  clampToWorld,
  defaultLayout,
  dropTarget,
  exitPoint,
  H,
  handoffPath,
  handoffState,
  handoffsOf,
  type Layout,
  loadLayout,
  MISSION,
  mergeLayout,
  NODE,
  type Point,
  saveLayout,
  sizeOf,
  stagesOf,
  swap,
  W,
} from './mapLayout'

export { placeAgents } from './mapLayout'

const ZOOM = { min: 0.5, max: 1.75, step: 0.25 }
const TWEEN_MS = 320
const KEY_STEP = 16

/** The line from the core to an agent: the brief going out. It moves only where no hand-off already shows it. */
const spokeStyle = (ma: MissionAgent, fed: boolean) => {
  if (ma.status === 'needsYou')
    return { color: 'var(--warning)', mode: 'pulse', label: 'waiting for your approval' } as const
  if (ma.status === 'working' && !fed)
    return { color: 'var(--signal)', mode: 'flow', label: 'working now' } as const
  if (ma.status === 'working') return { color: 'var(--signal)', mode: 'faint', label: 'working now' } as const
  if (ma.status === 'queued') return { color: 'var(--line-strong)', mode: 'faint', label: 'queued' } as const
  if (ma.status === 'offline')
    return { color: 'var(--line-strong)', mode: 'faint', label: 'offline' } as const
  return { color: 'var(--line-strong)', mode: 'faint', label: ma.statusDetail ?? 'finished' } as const
}

function nodeLine(s: ReturnType<typeof useAstraState>, ma: MissionAgent): string {
  const st = agentStatus[ma.status]
  if (ma.status === 'working' && ma.steeredBy) return `${st.label} · ${personName(s, ma.steeredBy)} steering`
  if (ma.statusDetail) return `${st.label} · ${ma.statusDetail}`
  return st.label
}

/** "4m", "1h 12m": how long an agent has been at it. */
export function elapsed(startedAt: string | null, now: number): string {
  if (!startedAt) return ''
  const minutes = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 60_000))
  if (!Number.isFinite(minutes)) return ''
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`
}

/** The clock, ticking only while something on the map is timed. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [active])
  return now
}

const stageWord: Record<Role, string> = {
  planner: 'Plan',
  builder: 'Build',
  tester: 'Test',
  writer: 'Write',
  reviewer: 'Review',
}

const stageTone = (agents: MissionAgent[]): Tone =>
  agents.some((a) => a.status === 'needsYou')
    ? 'needsYou'
    : agents.some((a) => a.status === 'working')
      ? 'working'
      : agents.every((a) => (a.status === 'done' || a.status === 'idle') && a.startedAt)
        ? 'success'
        : 'idle'

/** What the map's lines mean. */
function Legend() {
  const sample = (stroke: string, dash?: string, width = 1.5) => (
    <svg aria-hidden="true" width="28" height="8" viewBox="0 0 28 8">
      <line x1="1" y1="4" x2="27" y2="4" stroke={stroke} strokeWidth={width} strokeDasharray={dash} />
    </svg>
  )
  const rows: [React.ReactNode, string][] = [
    [sample('var(--signal)', '6 6'), 'Working'],
    [sample('var(--ink-muted)'), 'Handed off'],
    [sample('var(--line-strong)', '6 6'), 'Next'],
    [sample('var(--line-strong)', '1 5', 1), 'Brief'],
  ]
  return (
    <ul aria-label="Legend" className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
      {rows.map(([line, label]) => (
        <li key={label} className="flex items-center gap-2">
          {line}
          {label}
        </li>
      ))}
    </ul>
  )
}

/** Where the mission is, stage by stage: decide, then each stage in running order, then merge. */
function StageStrip({
  s,
  missionId,
  agents,
  topology,
}: {
  s: ReturnType<typeof useAstraState>
  missionId: string
  agents: MissionAgent[]
  topology: Topology
}) {
  const mission = s.missions[missionId]
  if (!mission) return null
  const decision = decisionOf(mission)
  const steps: { key: string; label: string; tone: Tone; detail?: string }[] = []
  if (decision) {
    steps.push({
      key: 'decide',
      label: 'Decide',
      tone: decision.state === 'decided' ? 'success' : decision.state === 'review' ? 'needsYou' : 'working',
    })
  }
  for (const stage of stagesOf(agents)) {
    const busy = stage.agents.find((a) => a.status === 'working' || a.status === 'needsYou')
    steps.push({
      key: stage.role,
      label:
        stage.agents.length > 1 ? `${stageWord[stage.role]} ×${stage.agents.length}` : stageWord[stage.role],
      tone: stageTone(stage.agents),
      detail: busy?.statusDetail ?? undefined,
    })
  }
  const hasResult = Object.values(s.results).some((r) => r.missionId === missionId)
  steps.push({
    key: 'merge',
    label: 'Merge',
    tone: mission.status === 'merged' ? 'success' : hasResult ? 'needsYou' : 'idle',
  })
  return (
    <ol
      aria-label="Stages"
      className="m-0 flex list-none flex-wrap items-center gap-x-3 gap-y-2 border border-t-0 border-line-subtle bg-surface-alt px-4 py-3"
    >
      {steps.map((step, i) => (
        <li key={step.key} className="flex items-center gap-3">
          {i > 0 ? (
            <span aria-hidden="true" className="text-ink-muted">
              {topology === 'loop' && step.key === 'reviewer' ? '⇄' : '→'}
            </span>
          ) : null}
          <span className="flex items-center gap-2 text-kicker uppercase">
            <Dot tone={step.tone} className={step.tone === 'working' ? 'astra-pulse' : undefined} />
            <span className={step.tone === 'idle' ? 'text-ink-muted' : toneTextClass(step.tone)}>
              {step.label}
            </span>
            {step.detail ? <span className="text-ink-muted normal-case">{step.detail}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  )
}

/** While the decision waits for a person: the two likeliest shapes, one click each, under the core. */
function ChooseHere({ missionId, at }: { missionId: string; at: Point }) {
  const s = useAstraState()
  const mission = s.missions[missionId]
  const { choose, busy, error, allowed } = useChooseTopology(missionId)
  if (!mission) return null
  const top = oddsOf(decisionOf(mission)).slice(0, 2)
  return (
    <div
      className="astra-pop absolute z-20 flex flex-col items-center gap-2 bg-surface py-2"
      style={{ left: at.x - 28, top: at.y + CENTER.h + 16, width: CENTER.w + 56 }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex flex-wrap justify-center gap-2">
        {top.map((o, i) => (
          <Button
            key={o.topology}
            size="sm"
            variant={i === 0 ? 'primary' : 'outline'}
            disabled={!allowed || busy !== null}
            onClick={() => void choose(o.topology)}
          >
            Run as {topologyInfo[o.topology].label} · {o.p}%
          </Button>
        ))}
      </div>
      <Spec>{error ?? (allowed ? 'All five are in the panel' : 'Someone who can steer chooses')}</Spec>
    </div>
  )
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches
    } catch {
      return false
    }
  })
  useEffect(() => {
    let mq: MediaQueryList
    try {
      mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    } catch {
      return
    }
    const on = () => setReduced(mq.matches)
    mq.addEventListener?.('change', on)
    return () => mq.removeEventListener?.('change', on)
  }, [])
  return reduced
}

/** Eases what's drawn towards the target layout; the box under the pointer follows it exactly. */
function useTweened(target: Layout, follow: string | null, reduced: boolean): Layout {
  const [shown, setShown] = useState(target)
  const shownRef = useRef(shown)
  shownRef.current = shown
  useEffect(() => {
    if (reduced || typeof requestAnimationFrame !== 'function') {
      setShown(target)
      return
    }
    const from = shownRef.current
    const start = performance.now()
    let raf = 0
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / TWEEN_MS)
      const e = 1 - (1 - t) ** 3
      const next: Layout = {}
      for (const [id, p] of Object.entries(target)) {
        const f = from[id] ?? p
        next[id] = id === follow ? p : { x: f.x + (p.x - f.x) * e, y: f.y + (p.y - f.y) * e }
      }
      setShown(next)
      if (t < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [target, follow, reduced])
  return shown
}

interface Drag {
  id: string
  pointerId: number
  start: Point
  origin: Point
  moved: boolean
}
interface Pan {
  pointerId: number
  start: Point
  origin: Point
}

/**
 * Map: the decision at the centre (the mission, the shape it runs in and who chose it), its agents laid out in
 * that shape round it, the hand-offs between them, and the detail of whatever is selected.
 */
export function MapView({ missionId }: { missionId: string }) {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const mission = s.missions[missionId]
  const agents = missionAgents(s, missionId)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  useMissionPresence(missionId, 'Looking at the map')
  useEffect(() => {
    if (mission) ui.setLastMissionId(missionId)
  }, [missionId, mission, ui])

  const names = agentNames(s, agents)
  const changeTeam = useCanChangeTeam(missionId)
  const [asideWidth, asideHandle] = useResizable({
    storageKey: 'astra.size.map.aside',
    initial: 320,
    min: 260,
    max: 640,
    axis: 'x',
    invert: true,
  })
  const reduced = useReducedMotion()
  const topology: Topology = mission ? topologyOf(mission, agents.length) : 'pipeline'
  // Roles are part of the key: an agent that changes role changes stage.
  const agentKey = agents.map((a) => `${a.id}:${a.role}`).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: the layout depends only on who is on the mission, in which role and shape
  const base = useMemo(() => defaultLayout(agents, topology), [agentKey, topology])
  const [custom, setCustom] = useState<Layout | null>(() => loadLayout(missionId))
  useEffect(() => setCustom(loadLayout(missionId)), [missionId])
  const layout = useMemo(() => mergeLayout(base, custom), [base, custom])

  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 })
  const [announce, setAnnounce] = useState('')
  const [isPanning, setIsPanning] = useState(false)
  const [hoverId, setHoverId] = useState<string | null>(null)
  const now = useNow(agents.some((a) => a.status === 'working'))
  // A ripple runs back to the core each time another agent finishes; none for what was done before the map opened.
  const doneCount = agents.filter((a) => a.status === 'done').length
  const seenDone = useRef(doneCount)
  const [ripple, setRipple] = useState(0)
  useEffect(() => {
    if (doneCount > seenDone.current) setRipple((r) => r + 1)
    seenDone.current = doneCount
  }, [doneCount])
  const drag = useRef<Drag | null>(null)
  const panning = useRef<Pan | null>(null)
  const suppressClick = useRef(false)
  const viewport = useRef<HTMLDivElement>(null)
  const shown = useTweened(layout, dragId, reduced)

  const commit = useCallback(
    (next: Layout) => {
      setCustom(next)
      saveLayout(missionId, next)
    },
    [missionId],
  )

  // ⌘/Ctrl + wheel (and trackpad pinch) zooms; a plain wheel scrolls the page as usual.
  useEffect(() => {
    const el = viewport.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      setZoom((z) => Math.min(ZOOM.max, Math.max(ZOOM.min, z * Math.exp(-e.deltaY / 300))))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // The whole map is in view when it opens, however narrow the window.
  useEffect(() => {
    const w = viewport.current?.clientWidth ?? 0
    if (w > 0) setZoom(Math.min(1, Math.max(ZOOM.min, (w - 32) / W)))
  }, [])

  if (!mission) return <MissionNotFound />

  const decision = decisionOf(mission)
  const deciding = decision?.state === 'pending'
  const choosing = decision?.state === 'review'
  // With no agents yet, the core is all there is to look at.
  const coreSelected = selectedId === MISSION || agents.length === 0
  const selected = coreSelected
    ? undefined
    : (selectedId && s.missionAgents[selectedId]) || agents.find((a) => a.status === 'working') || agents[0]
  const counts = {
    working: agents.filter((a) => a.status === 'working').length,
    // A decision waiting for a person is the mission's own "needs you", before any agent exists.
    needs:
      agents.filter((a) => a.status === 'needsYou').length +
      (decisionOf(mission)?.state === 'review' ? 1 : 0),
  }
  const label = (id: string) => (id === MISSION ? `Mission ${missionNo(mission)}` : (names[id] ?? 'Agent'))

  const startDrag = (id: string, e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.currentTarget.setPointerCapture?.(e.pointerId)
    drag.current = {
      id,
      pointerId: e.pointerId,
      start: { x: e.clientX, y: e.clientY },
      origin: layout[id] ?? { x: 0, y: 0 },
      moved: false,
    }
  }
  const moveDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current
    if (!d || d.pointerId !== e.pointerId) return
    const dx = (e.clientX - d.start.x) / zoom
    const dy = (e.clientY - d.start.y) / zoom
    if (!d.moved && Math.hypot(dx, dy) < 4) return
    if (!d.moved) {
      d.moved = true
      setDragId(d.id)
    }
    const next = { ...layout, [d.id]: clampToWorld(d.id, { x: d.origin.x + dx, y: d.origin.y + dy }) }
    setCustom(next)
    setOverId(dropTarget(next, d.id))
  }
  const endDrag = (e: ReactPointerEvent<HTMLElement>, cancel = false) => {
    const d = drag.current
    if (!d || d.pointerId !== e.pointerId) return
    drag.current = null
    setDragId(null)
    setOverId(null)
    if (!d.moved) return
    suppressClick.current = true
    if (cancel) {
      commit({ ...layout, [d.id]: d.origin })
      return
    }
    const target = dropTarget(layout, d.id)
    if (target) {
      commit(swap(layout, d.id, target, d.origin))
      setAnnounce(`${label(d.id)} and ${label(target)} swapped places.`)
    } else {
      commit(layout)
      setAnnounce(`${label(d.id)} moved.`)
    }
  }
  const nudge = (id: string, e: ReactKeyboardEvent<HTMLElement>) => {
    const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP
    const delta: Record<string, Point> = {
      ArrowLeft: { x: -step, y: 0 },
      ArrowRight: { x: step, y: 0 },
      ArrowUp: { x: 0, y: -step },
      ArrowDown: { x: 0, y: step },
    }
    const dlt = delta[e.key]
    if (!dlt) return
    e.preventDefault()
    const p = layout[id] ?? { x: 0, y: 0 }
    commit({ ...layout, [id]: clampToWorld(id, { x: p.x + dlt.x, y: p.y + dlt.y }) })
  }
  const nodeHandlers = (id: string) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => startDrag(id, e),
    onPointerMove: moveDrag,
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => endDrag(e),
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => endDrag(e, true),
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => nudge(id, e),
  })

  const startPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture?.(e.pointerId)
    panning.current = { pointerId: e.pointerId, start: { x: e.clientX, y: e.clientY }, origin: pan }
    setIsPanning(true)
  }
  const movePan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = panning.current
    if (!p || p.pointerId !== e.pointerId) return
    setPan({ x: p.origin.x + e.clientX - p.start.x, y: p.origin.y + e.clientY - p.start.y })
  }
  const endPan = () => {
    panning.current = null
    setIsPanning(false)
  }

  const zoomBy = (dz: number) =>
    setZoom((z) => Math.min(ZOOM.max, Math.max(ZOOM.min, Math.round((z + dz) * 100) / 100)))
  const fit = () => {
    setPan({ x: 0, y: 0 })
    const w = viewport.current?.clientWidth ?? W
    setZoom(Math.min(1, Math.max(ZOOM.min, (w - 32) / W)))
  }
  const resetLayout = () => {
    setCustom(null)
    saveLayout(missionId, null)
    setAnnounce('Layout reset.')
  }

  const m = shown[MISSION] ?? { x: W / 2 - CENTER.w / 2, y: H / 2 - CENTER.h / 2 }
  const mcx = m.x + CENTER.w / 2
  const mcy = m.y + CENTER.h / 2
  const byId: Record<string, MissionAgent | undefined> = Object.fromEntries(agents.map((a) => [a.id, a]))
  const handoffs = handoffsOf(agents, topology).flatMap((h) => {
    const a = shown[h.from]
    const b = shown[h.to]
    return a && b ? [{ ...h, d: handoffPath(a, b, h.back), state: handoffState(h, byId) }] : []
  })
  // An agent whose work arrives along a live hand-off: its line from the core need not move as well.
  const fed = new Set(handoffs.filter((h) => h.state === 'live').map((h) => h.to))
  const spokes = agents.map((ma) => {
    const p = shown[ma.id] ?? { x: 0, y: 0 }
    const ncx = p.x + NODE.w / 2
    const ncy = p.y + NODE.h / 2
    const a = exitPoint(mcx, mcy, CENTER.w, CENTER.h, ncx, ncy)
    const b = exitPoint(ncx, ncy, NODE.w + 16, NODE.h + 16, mcx, mcy)
    return { ma, d: `M${a.x.toFixed(1)} ${a.y.toFixed(1)} L${b.x.toFixed(1)} ${b.y.toFixed(1)}` }
  })
  // Hovering a box lights what it touches and dims the rest.
  const near = new Set<string>()
  if (hoverId && hoverId !== MISSION) {
    near.add(hoverId)
    for (const h of handoffs) {
      if (h.from === hoverId) near.add(h.to)
      if (h.to === hoverId) near.add(h.from)
    }
  }
  const dim = (id: string) => hoverId !== null && hoverId !== MISSION && !dragId && !near.has(id)
  const dimEdge = (from: string, to: string) =>
    hoverId !== null && hoverId !== MISSION && !dragId && hoverId !== from && hoverId !== to
  const hover = (id: string) => ({
    onPointerEnter: () => setHoverId(id),
    onPointerLeave: () => setHoverId((h) => (h === id ? null : h)),
    onFocus: () => setHoverId(id),
    onBlur: () => setHoverId((h) => (h === id ? null : h)),
  })
  const moved = custom !== null
  const odds = oddsOf(decision)
  const branches = parallelBuilders(topology)

  return (
    <Page
      header={
        <AppHeader
          repoSelect
          nav="map"
          people={members(s, missionId).map((p) => p.person)}
          actions={
            <>
              <MissionActions missionId={missionId} />
              <ShareButton missionId={missionId} />
              <NewMissionButton />
            </>
          }
        />
      }
    >
      <div className="flex grow flex-wrap">
        <main className="flex min-w-0 flex-[999_1_560px] flex-col">
          <ArchivedBanner missionId={missionId} />
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4 px-8 py-6">
            <div className="flex flex-col gap-2">
              <Eyebrow>Mission {missionNo(mission)}</Eyebrow>
              <h1 className="m-0 text-title">{mission.title}</h1>
            </div>
            <Spec>
              {shapeTitle(mission, agents.length)} ·{' '}
              {agents.length === 1 ? '1 agent' : `${agents.length} agents`} · {counts.working} working ·{' '}
              {counts.needs} needs you
            </Spec>
          </div>
          <div className="px-8 pb-8">
            <div
              ref={viewport}
              role="application"
              aria-label="Mission map"
              aria-describedby="astra-map-hint"
              className={cx(
                'relative touch-none overflow-hidden border border-line-subtle bg-surface select-none',
                isPanning ? 'cursor-grabbing' : 'cursor-grab',
              )}
              style={{ height: H }}
              onPointerDown={startPan}
              onPointerMove={movePan}
              onPointerUp={endPan}
              onPointerCancel={endPan}
            >
              <div
                className="absolute"
                style={{
                  left: '50%',
                  top: '50%',
                  width: W,
                  height: H,
                  transform: `translate(-50%, -50%) translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                  transition: reduced || isPanning ? undefined : 'transform 200ms ease-out',
                }}
              >
                <div
                  aria-hidden="true"
                  className="absolute box-border rounded-[50%] border border-line-subtle"
                  style={{ left: 104, top: 52, width: 872, height: 576 }}
                />
                <div
                  aria-hidden="true"
                  className="absolute box-border rounded-[50%] border border-line"
                  style={{ left: 160, top: 108, width: 760, height: 464 }}
                />
                <svg
                  className="pointer-events-none absolute inset-0"
                  width={W}
                  height={H}
                  role="img"
                  aria-label={`${shapeTitle(mission, agents.length)}: the mission and its agents`}
                >
                  <defs>
                    <marker
                      id="astra-arrow"
                      viewBox="0 0 4 4"
                      refX="3.5"
                      refY="2"
                      markerWidth="8"
                      markerHeight="8"
                      orient="auto"
                    >
                      <path d="M0 0 L4 2 L0 4 Z" fill="context-stroke" />
                    </marker>
                  </defs>
                  {deciding || choosing ? (
                    <g>
                      <circle
                        cx={mcx}
                        cy={mcy}
                        r={168}
                        fill="none"
                        stroke={choosing ? 'var(--warning)' : 'var(--line-strong)'}
                        strokeWidth={1}
                        strokeDasharray="2 8"
                      />
                      <circle
                        cx={mcx}
                        cy={mcy}
                        r={168}
                        fill="none"
                        stroke={choosing ? 'var(--warning)' : 'var(--signal)'}
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeDasharray="150 906"
                        className={choosing ? 'astra-pulse' : 'astra-orbit'}
                      />
                    </g>
                  ) : null}
                  {ripple > 0 ? (
                    <circle
                      key={ripple}
                      cx={mcx}
                      cy={mcy}
                      r={260}
                      fill="none"
                      stroke="var(--signal)"
                      strokeWidth={1.5}
                      className="astra-ripple"
                    />
                  ) : null}
                  {spokes.map(({ ma, d }) => {
                    const e = spokeStyle(ma, fed.has(ma.id))
                    const isSel = selected?.id === ma.id
                    const faint = e.mode === 'faint'
                    return (
                      <g
                        key={ma.id}
                        opacity={dimEdge(MISSION, ma.id) ? 0.2 : 1}
                        className="transition-opacity duration-150"
                      >
                        <path
                          d={d}
                          fill="none"
                          stroke={e.color}
                          strokeWidth={faint ? 1 : isSel ? 2.25 : 1.5}
                          strokeLinecap="round"
                          strokeDasharray={faint ? '1 5' : '6 6'}
                          markerEnd={faint ? undefined : 'url(#astra-arrow)'}
                          className={cx(
                            e.mode === 'flow' && 'astra-flow',
                            e.mode === 'pulse' && 'astra-pulse',
                          )}
                        >
                          <title>{`${names[ma.id]}: ${e.label}`}</title>
                        </path>
                        {e.mode === 'flow' && !reduced ? (
                          <circle r="3" fill={e.color}>
                            <animateMotion dur="1.8s" repeatCount="indefinite" path={d} />
                          </circle>
                        ) : null}
                      </g>
                    )
                  })}
                  {handoffs.map((h) => {
                    const waiting = byId[h.to]?.status === 'needsYou'
                    const color =
                      h.state === 'live'
                        ? waiting
                          ? 'var(--warning)'
                          : 'var(--signal)'
                        : h.state === 'done'
                          ? 'var(--ink-muted)'
                          : 'var(--line-strong)'
                    return (
                      <g
                        key={`${h.from}>${h.to}${h.back ? '<' : ''}`}
                        opacity={dimEdge(h.from, h.to) ? 0.15 : 1}
                        className="transition-opacity duration-150"
                      >
                        <path
                          d={h.d}
                          fill="none"
                          stroke={color}
                          strokeWidth={h.state === 'live' ? 2 : 1.5}
                          strokeLinecap="round"
                          strokeDasharray={h.state === 'done' ? undefined : '6 6'}
                          markerEnd="url(#astra-arrow)"
                          className={cx(
                            h.state === 'live' && !waiting && 'astra-flow',
                            h.state === 'live' && waiting && 'astra-pulse',
                          )}
                        >
                          <title>
                            {`${names[h.from]} to ${names[h.to]}: ${
                              h.state === 'live'
                                ? 'working on it now'
                                : h.state === 'done'
                                  ? 'handed off'
                                  : 'next'
                            }`}
                          </title>
                        </path>
                        {h.state === 'live' && !waiting && !reduced
                          ? [0, 0.8].map((begin) => (
                              <circle key={begin} r="3.5" fill={color}>
                                <animateMotion
                                  dur="1.6s"
                                  begin={`${begin}s`}
                                  repeatCount="indefinite"
                                  path={h.d}
                                />
                              </circle>
                            ))
                          : null}
                      </g>
                    )
                  })}
                </svg>
                <button
                  type="button"
                  aria-pressed={coreSelected}
                  aria-label={`Mission ${missionNo(mission)}: ${mission.title}. ${shapeTitle(mission, agents.length)}. Drag or use the arrow keys to move.`}
                  {...nodeHandlers(MISSION)}
                  {...hover(MISSION)}
                  onClick={() => {
                    if (suppressClick.current) {
                      suppressClick.current = false
                      return
                    }
                    setSelectedId(MISSION)
                  }}
                  className={cx(
                    'astra-pop absolute box-border flex touch-none flex-col items-stretch gap-2 border bg-surface px-4 py-3 text-left text-ink',
                    dragId === MISSION ? 'z-20 cursor-grabbing' : 'z-10 cursor-grab',
                    dragId === MISSION || deciding
                      ? 'border-signal'
                      : choosing
                        ? 'border-warning'
                        : 'border-ink',
                    coreSelected && agents.length > 0 && 'outline outline-1 outline-offset-4 outline-ink',
                  )}
                  style={{ left: m.x, top: m.y, width: CENTER.w, height: CENTER.h }}
                >
                  <span className="flex items-center justify-between gap-2">
                    <Spec>Mission {missionNo(mission)}</Spec>
                    <Spec className={choosing ? 'text-warning' : undefined}>
                      {choosing ? 'Needs you' : decidedBy(s, decision)}
                    </Spec>
                  </span>
                  <b className="line-clamp-2 font-semibold">{mission.title}</b>
                  <span className="mt-auto flex items-center gap-2">
                    {deciding || choosing ? (
                      <Dot tone={choosing ? 'needsYou' : 'working'} className="astra-pulse" />
                    ) : (
                      <TopologyGlyph shape={topology} width={40} />
                    )}
                    <span className="text-kicker uppercase">{shapeTitle(mission, agents.length)}</span>
                  </span>
                  {decision ? (
                    <span className="flex gap-1" aria-hidden="true">
                      {(deciding ? [20, 20, 20, 20, 20] : odds.map((o) => o.p)).map((pct, n) => (
                        <span
                          // biome-ignore lint/suspicious/noArrayIndexKey: five fixed bars, in order
                          key={n}
                          className={cx('h-1 bg-line', deciding && 'astra-pulse')}
                          style={{
                            flexGrow: Math.max(pct, 4),
                            animationDelay: deciding ? `${n * 160}ms` : undefined,
                          }}
                        >
                          <span
                            className={cx(
                              'astra-grow block h-full',
                              deciding ? '' : n === 0 && !choosing ? 'bg-signal' : 'bg-ink-muted',
                            )}
                            style={{ animationDelay: `${n * 70}ms` }}
                          />
                        </span>
                      ))}
                    </span>
                  ) : null}
                </button>
                {choosing ? <ChooseHere missionId={missionId} at={m} /> : null}
                {agents.map((ma, i) => {
                  const p = shown[ma.id] ?? { x: 0, y: 0 }
                  const st = agentStatus[ma.status]
                  const active = ma.status === 'working'
                  const waiting = ma.status === 'needsYou'
                  const isSel = selected?.id === ma.id
                  const isDrag = dragId === ma.id
                  const isOver = overId === ma.id
                  const size = sizeOf(ma.id)
                  const last = ma.latest[ma.latest.length - 1]
                  const mode = workModeOf(ma)
                  const home = layout[ma.id] ?? p
                  return (
                    <button
                      key={ma.id}
                      type="button"
                      aria-pressed={isSel}
                      aria-describedby="astra-map-hint"
                      {...nodeHandlers(ma.id)}
                      {...hover(ma.id)}
                      onClick={() => {
                        if (suppressClick.current) {
                          suppressClick.current = false
                          return
                        }
                        setSelectedId(ma.id)
                      }}
                      className={cx(
                        'astra-unfold absolute box-border flex touch-none flex-col items-stretch gap-0.5 border px-3 py-2.5 text-left text-ink transition-[border-color,background-color,scale,opacity] duration-150',
                        active
                          ? 'border-signal bg-signal-soft'
                          : waiting
                            ? 'border-warning bg-surface-raised'
                            : 'border-line bg-surface-raised',
                        isSel && !active && !waiting && 'border-ink',
                        isDrag ? 'z-30 scale-[1.04] cursor-grabbing' : 'z-10 cursor-grab',
                        isOver && 'border-dashed border-signal',
                        dim(ma.id) && 'opacity-40',
                      )}
                      style={
                        {
                          left: p.x,
                          top: p.y,
                          width: size.w,
                          height: size.h,
                          animationDelay: reduced ? undefined : `${120 + i * 80}ms`,
                          // Where the box unfolds from: the core.
                          '--astra-from-x': `${Math.round(mcx - (home.x + size.w / 2))}px`,
                          '--astra-from-y': `${Math.round(mcy - (home.y + size.h / 2))}px`,
                        } as React.CSSProperties
                      }
                    >
                      <span className="flex items-center justify-between gap-2">
                        <b className="truncate font-semibold">{names[ma.id]}</b>
                        {mode !== 'build' ? <Badge>{workModeShort[mode]}</Badge> : null}
                      </span>
                      <span className="flex items-center justify-between gap-2">
                        <Spec className="truncate">{agentOf(s, ma)?.name}</Spec>
                        <Spec>{active ? elapsed(ma.startedAt, now) : hhmm(ma.startedAt)}</Spec>
                      </span>
                      <span className={cx('truncate text-[13px]', toneTextClass(st.tone))}>
                        <Dot
                          tone={st.tone}
                          className={cx('mr-2 align-middle', (active || waiting) && 'astra-pulse')}
                        />
                        {nodeLine(s, ma)}
                      </span>
                      <span className="truncate text-[12px] leading-4 text-ink-muted">{ma.task ?? ' '}</span>
                      <span className="mt-auto truncate font-mono text-[11px] leading-4 text-ink-muted">
                        {last
                          ? `${last.verb} ${last.target}`
                          : branches && ma.role === 'builder' && ma.branch
                            ? ma.branch
                            : ' '}
                      </span>
                      {isOver ? (
                        <span className="absolute right-2 bottom-1 font-mono text-spec text-signal uppercase">
                          Swap
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>

              <div
                className="absolute top-3 right-3 z-40 flex items-center gap-1 border border-line bg-surface-raised p-1"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <Button
                  variant="text"
                  size="sm"
                  aria-label="Zoom out"
                  disabled={zoom <= ZOOM.min}
                  onClick={() => zoomBy(-ZOOM.step)}
                >
                  −
                </Button>
                <Data className="w-12 text-center text-ink-muted" aria-live="polite">
                  {Math.round(zoom * 100)}%
                </Data>
                <Button
                  variant="text"
                  size="sm"
                  aria-label="Zoom in"
                  disabled={zoom >= ZOOM.max}
                  onClick={() => zoomBy(ZOOM.step)}
                >
                  +
                </Button>
                <Button variant="text" size="sm" onClick={fit}>
                  Fit
                </Button>
                <Button variant="text" size="sm" disabled={!moved} onClick={resetLayout}>
                  Reset layout
                </Button>
              </div>
              <div className="pointer-events-none absolute inset-x-3 bottom-3 z-40 flex flex-wrap items-end justify-between gap-x-8 gap-y-1 font-mono text-spec text-ink-muted uppercase">
                <p id="astra-map-hint" className="m-0">
                  Drag to arrange · Drop on an agent to swap · Arrow keys nudge · ⌘ + scroll to zoom
                </p>
                <Legend />
              </div>
              <p className="sr-only" aria-live="polite">
                {announce}
              </p>
            </div>
            <StageStrip s={s} missionId={missionId} agents={agents} topology={topology} />
          </div>
        </main>

        <aside
          style={{ flexBasis: asideWidth }}
          className="relative box-border flex flex-[1_1_320px] flex-col gap-6 border-l border-line bg-surface-alt p-6"
        >
          <ResizeHandle {...asideHandle} label="Resize details" />
          {coreSelected ? (
            <>
              <DecisionPanel mission={mission} />
              <div className="flex flex-wrap gap-3">
                <Link
                  to="/missions/$missionId"
                  params={{ missionId }}
                  className={buttonClass('primary', 'md')}
                >
                  Open thread
                </Link>
              </div>
            </>
          ) : selected ? (
            <>
              <div className="flex flex-col gap-2">
                <Eyebrow>Selected agent</Eyebrow>
                <h2 className="m-0 text-title">{names[selected.id]}</h2>
                <Spec>
                  {[
                    agentOf(s, selected)?.name,
                    agentOf(s, selected)?.vendor,
                    agentOf(s, selected)?.runsOn === 'server'
                      ? 'Your server'
                      : agentOf(s, selected)?.transport,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Spec>
                <Status tone={agentStatus[selected.status].tone}>
                  {agentStatus[selected.status].label}
                  {selected.steeredBy ? ` · steered by ${personName(s, selected.steeredBy)}` : ''}
                </Status>
              </div>
              <KVList
                dense
                items={[
                  { k: 'Task', v: selected.task ?? '—' },
                  { k: 'Branch', v: <Data>{selected.branch ?? mission.branch}</Data> },
                  { k: 'Started', v: <Data>{hhmm(selected.startedAt) || '—'}</Data> },
                  ...(selected.status === 'working'
                    ? [{ k: 'Running', v: <Data>{elapsed(selected.startedAt, now) || '—'}</Data> }]
                    : []),
                  { k: 'May', v: workModeShort[workModeOf(selected)] },
                ]}
              />
              {selected.latest.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <Eyebrow>Latest</Eyebrow>
                  <LogWell lines={selected.latest} />
                </div>
              ) : null}
              <div className="flex flex-wrap gap-3">
                <Link
                  to="/missions/$missionId"
                  params={{ missionId }}
                  className={buttonClass('primary', 'md')}
                >
                  Open thread
                </Link>
                {canSteer(s, s.me, missionId) &&
                (selected.status === 'working' || selected.statusDetail === 'paused') ? (
                  <Button
                    variant="outline"
                    onClick={() =>
                      agentCommand(client, selected.id, selected.status === 'working' ? 'pause' : 'resume')
                    }
                  >
                    {selected.status === 'working' ? 'Pause' : 'Resume'}
                  </Button>
                ) : null}
                <Button variant="text" onClick={() => setSelectedId(MISSION)}>
                  How this runs
                </Button>
              </div>
              {changeTeam ? <AgentControls key={selected.id} ma={selected} /> : null}
            </>
          ) : null}
          {changeTeam && !deciding && !choosing ? (
            <AddAgentForm missionId={missionId} onAdded={setSelectedId} />
          ) : null}
        </aside>
      </div>
    </Page>
  )
}
