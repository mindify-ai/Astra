import { buttonClass, cx, Eyebrow } from '@astra/ui'
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { type Bounds, isEmpty } from './geom2d'

/** The preview layout: a toolbar, the drawing, and a panel of measurements beside it. */
export function PreviewFrame({
  label,
  toolbar,
  aside,
  asideLabel = 'Measurements',
  children,
}: {
  label: string
  toolbar?: ReactNode
  aside?: ReactNode
  /** What the side panel holds, for assistive technology. */
  asideLabel?: string
  children: ReactNode
}) {
  return (
    <section
      aria-label={`Preview: ${label}`}
      className="flex min-h-0 min-w-0 grow flex-col bg-surface-sunken"
    >
      <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-surface-alt px-4 py-1">
        <Eyebrow as="h3">{label}</Eyebrow>
        <span className="grow" />
        {toolbar}
      </div>
      <div className="flex min-h-0 grow">
        <div className="relative flex min-h-0 min-w-0 grow flex-col">{children}</div>
        {aside ? (
          <aside
            aria-label={asideLabel}
            className="box-border flex w-72 shrink-0 flex-col gap-5 overflow-y-auto border-l border-line bg-surface-alt p-4"
          >
            {aside}
          </aside>
        ) : null}
      </div>
    </section>
  )
}

/** A toolbar toggle in the capitals voice. */
export function Toggle({
  pressed,
  onChange,
  children,
  disabled,
  title,
}: {
  pressed: boolean
  onChange: (next: boolean) => void
  children: ReactNode
  disabled?: boolean
  title?: string
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      title={title}
      onClick={() => onChange(!pressed)}
      className={buttonClass('text', 'sm', cx('h-6 px-2', pressed ? 'text-ink' : 'text-ink-muted'))}
    >
      {children}
    </button>
  )
}

export function ToolButton({
  onClick,
  children,
  label,
  disabled,
}: {
  onClick: () => void
  children: ReactNode
  label?: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={buttonClass('text', 'sm', 'h-6 px-2')}
    >
      {children}
    </button>
  )
}

export function PreviewError({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex grow flex-col gap-2 bg-surface-sunken p-6">
      <p role="alert" className="m-0 text-danger">
        {title}
      </p>
      <p className="m-0 text-body-sm text-ink-muted">{children}</p>
    </div>
  )
}

interface View {
  x: number
  y: number
  w: number
  h: number
}

const fitView = (b: Bounds, pad: number): View => {
  if (isEmpty(b)) return { x: 0, y: 0, w: 100, h: 100 }
  const w = Math.max(b.maxX - b.minX, 1e-3)
  const h = Math.max(b.maxY - b.minY, 1e-3)
  const p = Math.max(w, h) * pad
  return { x: b.minX - p, y: b.minY - p, w: w + 2 * p, h: h + 2 * p }
}

/**
 * An SVG drawing in millimetres that pans by dragging and zooms with the wheel or the toolbar buttons.
 * Returns the canvas and its zoom controls, so the caller can place the controls in its toolbar.
 */
/**
 * Pan and zoom for an SVG drawing. `readable` is for drawings with text sized in their own units (diagrams):
 * the most units one CSS pixel may show when the drawing first opens. A drawing too big to fit at that zoom
 * opens at it, on its start (top left), instead of shrunk until the text is unreadable; FIT still shows all.
 */
export function usePanZoom(bounds: Bounds, label: string, pad = 0.06, readable?: number) {
  const [view, setView] = useState<View>(() => fitView(bounds, pad))
  const svg = useRef<SVGSVGElement | null>(null)
  const drag = useRef<{ x: number; y: number; id: number } | null>(null)
  const key = `${bounds.minX},${bounds.minY},${bounds.maxX},${bounds.maxY}`
  // biome-ignore lint/correctness/useExhaustiveDependencies: refit only when the drawing's extent changes
  useLayoutEffect(() => {
    const fit = fitView(bounds, pad)
    const el = svg.current
    if (!readable || !el?.clientWidth || !el.clientHeight) return setView(fit)
    if (Math.max(fit.w / el.clientWidth, fit.h / el.clientHeight) <= readable) return setView(fit)
    const w = el.clientWidth * readable
    const h = el.clientHeight * readable
    // Keep whichever direction fits centred; start the other at the drawing's edge.
    setView({
      x: fit.w <= w ? fit.x + (fit.w - w) / 2 : fit.x,
      y: fit.h <= h ? fit.y + (fit.h - h) / 2 : fit.y,
      w,
      h,
    })
  }, [key, pad, readable])

  /** Millimetres per CSS pixel at the current zoom (the SVG letterboxes with `meet`). */
  const scale = useCallback((v: View) => {
    const el = svg.current
    if (!el?.clientWidth || !el.clientHeight) return 1
    return Math.max(v.w / el.clientWidth, v.h / el.clientHeight)
  }, [])

  const zoom = useCallback((factor: number, at?: { x: number; y: number }) => {
    setView((v) => {
      const cx0 = at?.x ?? v.x + v.w / 2
      const cy0 = at?.y ?? v.y + v.h / 2
      const w = v.w * factor
      const h = v.h * factor
      return { x: cx0 - ((cx0 - v.x) / v.w) * w, y: cy0 - ((cy0 - v.y) / v.h) * h, w, h }
    })
  }, [])

  useEffect(() => {
    const el = svg.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      setView((v) => {
        const s = Math.max(v.w / rect.width, v.h / rect.height) || 1
        // The drawing is centred in the element; find the pointer in drawing units.
        const px = v.x + v.w / 2 + (e.clientX - rect.left - rect.width / 2) * s
        const py = v.y + v.h / 2 + (e.clientY - rect.top - rect.height / 2) * s
        const factor = Math.exp(Math.max(-1, Math.min(1, e.deltaY / 240)) * 0.6)
        const w = v.w * factor
        const h = v.h * factor
        return { x: px - ((px - v.x) / v.w) * w, y: py - ((py - v.y) / v.h) * h, w, h }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return
    drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }
  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    drag.current = { ...d, x: e.clientX, y: e.clientY }
    setView((v) => {
      const s = scale(v)
      return { ...v, x: v.x - dx * s, y: v.y - dy * s }
    })
  }
  const onPointerUp = () => {
    drag.current = null
  }

  const canvas = (children: ReactNode) => (
    <svg
      ref={svg}
      role="img"
      aria-label={label}
      viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
      preserveAspectRatio="xMidYMid meet"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      className="block min-h-0 w-full grow cursor-grab touch-none select-none active:cursor-grabbing"
    >
      {children}
    </svg>
  )
  const controls = (
    <span className="flex items-center">
      <ToolButton label="Zoom out" onClick={() => zoom(1.25)}>
        −
      </ToolButton>
      <ToolButton label="Zoom in" onClick={() => zoom(0.8)}>
        +
      </ToolButton>
      <ToolButton onClick={() => setView(fitView(bounds, pad))}>FIT</ToolButton>
    </span>
  )
  return { canvas, controls, view }
}
