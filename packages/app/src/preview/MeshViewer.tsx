import { Button, Data, Field, KVList, Select, Spec, SpecStatus, TextInput } from '@astra/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  EdgesGeometry,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineSegments,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Mesh as ThreeMesh,
  Vector3,
  WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { extensionOf } from './formats'
import { PreviewError, PreviewFrame, Toggle, ToolButton } from './frame'
import { MATERIALS, type MaterialId, type Mesh, type MeshStats, meshStats, parseMesh } from './mesh'
import { createDrop, type DropSim, type DropState } from './physics'

const mm = (v: number) => `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)}`
const big = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: v >= 100 ? 0 : 2 })

/** A 3D view of a CAD mesh with its measurements, and a rigid-body drop test. */
export default function MeshViewer({
  path,
  text,
  bytes,
  onThermal,
}: {
  path: string
  text: string
  /** The file's bytes when it is binary; `text` is empty then. */
  bytes?: Uint8Array | null
  /** Open the part on the Thermal design screen. */
  onThermal?: () => void
}) {
  const parsed = useMemo(() => {
    try {
      const mesh = parseMesh(path, bytes ?? text)
      return { ok: true as const, mesh, stats: meshStats(mesh) }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
    }
  }, [path, text, bytes])
  if (!parsed.ok) return <PreviewError title="This model can't be drawn.">{parsed.error}</PreviewError>
  return (
    <Viewer
      label={`CAD · ${extensionOf(path).toUpperCase()}`}
      mesh={parsed.mesh}
      stats={parsed.stats}
      onThermal={onThermal}
    />
  )
}

interface Stage {
  renderer: WebGLRenderer
  scene: Scene
  camera: PerspectiveCamera
  controls: OrbitControls
  part: Group
  body: MeshStandardMaterial
  edges: LineBasicMaterial
  grid: GridHelper
  /** Height of the centre of mass when the part rests as modelled, millimetres. */
  restY: number
  radius: number
  draw(): void
  /** Frames the part at rest as modelled, or the fall from `includeHeight` millimetres. */
  frame(includeHeight?: number): void
  /** Frames the part wherever it has come to rest. */
  follow(): void
  dispose(): void
}

/** Triangle positions about the centre of mass, Y up. */
function centred(mesh: Mesh, stats: MeshStats): Float32Array {
  const src = mesh.positions
  const out = new Float32Array(src.length)
  const [cx, cy, cz] = stats.centroid
  for (let i = 0; i < src.length; i += 3) {
    const x = (src[i] as number) - cx
    const y = (src[i + 1] as number) - cy
    const z = (src[i + 2] as number) - cz
    if (mesh.zUp) {
      out[i] = x
      out[i + 1] = z
      out[i + 2] = -y
    } else {
      out[i] = x
      out[i + 1] = y
      out[i + 2] = z
    }
  }
  return out
}

const token = (el: Element, name: string) => getComputedStyle(el).getPropertyValue(name).trim() || '#808080'

function buildStage(host: HTMLDivElement, mesh: Mesh, stats: MeshStats): Stage {
  const renderer = new WebGLRenderer({ antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  host.appendChild(renderer.domElement)
  renderer.domElement.className = 'block size-full touch-none'
  renderer.domElement.setAttribute('aria-hidden', 'true')

  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(centred(mesh, stats), 3))
  geometry.computeVertexNormals()
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  const radius = geometry.boundingSphere?.radius || 1
  const restY = -(geometry.boundingBox?.min.y ?? 0)

  const body = new MeshStandardMaterial({ flatShading: true, metalness: 0.1, roughness: 0.7 })
  const edges = new LineBasicMaterial()
  const part = new Group()
  part.add(new ThreeMesh(geometry, body))
  part.add(new LineSegments(new EdgesGeometry(geometry, 25), edges))
  part.position.set(0, restY, 0)

  const scene = new Scene()
  scene.add(part)
  scene.add(new AmbientLight(0xffffff, 1.1))
  const key = new DirectionalLight(0xffffff, 2.2)
  key.position.set(1.5, 3, 2)
  scene.add(key)
  const fill = new DirectionalLight(0xffffff, 0.8)
  fill.position.set(-2, 1, -1.5)
  scene.add(fill)

  // A 10 mm grid on the floor, wide enough for the part to tumble on.
  const cells = Math.max(10, Math.ceil((radius * 6) / 10 / 2) * 2)
  const grid = new GridHelper(cells * 10, cells)
  scene.add(grid)

  const camera = new PerspectiveCamera(35, 1, radius / 100, radius * 400)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = false

  let queued = 0
  const draw = () => {
    if (queued) return
    queued = requestAnimationFrame(() => {
      queued = 0
      renderer.render(scene, camera)
    })
  }
  controls.addEventListener('change', draw)

  const frame = (includeHeight = 0) => {
    const top = Math.max(restY * 2, includeHeight)
    look(new Vector3(0, top / 2, 0), Math.max(radius, top / 2 + radius * 0.5))
  }
  const follow = () => look(part.position.clone(), radius * 1.2)
  const look = (target: Vector3, reach: number) => {
    // Fit the narrower of the two fields of view, so a tall pane doesn't crop the part's sides.
    const vertical = (camera.fov * Math.PI) / 360
    const half = Math.min(vertical, Math.atan(Math.tan(vertical) * camera.aspect))
    const distance = (reach / Math.sin(half)) * 1.1
    camera.position.copy(target).add(new Vector3(0.9, 0.62, 1).normalize().multiplyScalar(distance))
    camera.far = distance * 20
    camera.near = distance / 200
    camera.updateProjectionMatrix()
    controls.target.copy(target)
    controls.update()
    draw()
  }

  const resize = () => {
    const w = host.clientWidth
    const h = host.clientHeight
    if (!w || !h) return
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    draw()
  }
  const observer = new ResizeObserver(resize)
  observer.observe(host)
  resize()
  frame()

  return {
    renderer,
    scene,
    camera,
    controls,
    part,
    body,
    edges,
    grid,
    restY,
    radius,
    draw,
    frame,
    follow,
    dispose() {
      observer.disconnect()
      if (queued) cancelAnimationFrame(queued)
      controls.dispose()
      geometry.dispose()
      body.dispose()
      edges.dispose()
      grid.geometry.dispose()
      renderer.dispose()
      renderer.domElement.remove()
    },
  }
}

/** Paints the scene with the design tokens, so the model follows the light and dark themes. */
function applyTheme(stage: Stage, host: HTMLElement) {
  stage.body.color = new Color(token(host, '--line-strong'))
  stage.edges.color = new Color(token(host, '--ink'))
  const materials = Array.isArray(stage.grid.material) ? stage.grid.material : [stage.grid.material]
  for (const m of materials) {
    const line = m as LineBasicMaterial
    line.vertexColors = false
    line.color = new Color(token(host, '--line'))
    line.needsUpdate = true
  }
  stage.draw()
}

const hasWebGL = () => typeof window !== 'undefined' && 'WebGL2RenderingContext' in window

type Phase = 'ready' | 'falling' | 'paused' | 'rest'

function Viewer({
  label,
  mesh,
  stats,
  onThermal,
}: {
  label: string
  mesh: Mesh
  stats: MeshStats
  onThermal?: () => void
}) {
  const host = useRef<HTMLDivElement | null>(null)
  const stage = useRef<Stage | null>(null)
  const sim = useRef<DropSim | null>(null)
  const [failed, setFailed] = useState<string | null>(() =>
    hasWebGL() ? null : 'This browser has no WebGL.',
  )
  const [wire, setWire] = useState(false)
  const [material, setMaterial] = useState<MaterialId>('pla')
  const [height, setHeight] = useState('150')
  const [tilt, setTilt] = useState('25')
  const [phase, setPhase] = useState<Phase>('ready')
  const [readout, setReadout] = useState<DropState | null>(null)
  const [simError, setSimError] = useState<string | null>(null)

  const density = MATERIALS.find((m) => m.id === material)?.density ?? 1
  const massG = (stats.volume / 1000) * density

  useEffect(() => {
    const el = host.current
    if (!el || !hasWebGL()) return
    let built: Stage
    try {
      built = buildStage(el, mesh, stats)
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err))
      return
    }
    stage.current = built
    applyTheme(built, el)
    // The theme and its variant are attributes on the root element; repaint when either changes.
    const themes = new MutationObserver(() => applyTheme(built, el))
    themes.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-variant', 'class'],
    })
    return () => {
      themes.disconnect()
      built.dispose()
      stage.current = null
    }
  }, [mesh, stats])

  useEffect(() => {
    const s = stage.current
    if (!s) return
    s.body.wireframe = wire
    s.draw()
  }, [wire])

  // Step the physics while the part is falling, in simulated time that follows the wall clock.
  useEffect(() => {
    if (phase !== 'falling') return
    let raf = 0
    let last = performance.now()
    let shown = 0
    const tick = (now: number) => {
      const s = stage.current
      const drop = sim.current
      if (!s || !drop) return
      const state = drop.step(Math.min((now - last) / 1000, 0.05))
      last = now
      s.part.position.set(state.position[0] * 1000, state.position[1] * 1000, state.position[2] * 1000)
      s.part.quaternion.set(...state.quaternion)
      s.renderer.render(s.scene, s.camera)
      if (state.settled) {
        setReadout(state)
        setPhase('rest')
        s.follow()
        return
      }
      if (now - shown > 120) {
        shown = now
        setReadout(state)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [phase])

  const reset = () => {
    sim.current = null
    setReadout(null)
    setSimError(null)
    setPhase('ready')
    const s = stage.current
    if (!s) return
    s.part.position.set(0, s.restY, 0)
    s.part.quaternion.identity()
    s.frame()
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new model starts from rest
  useEffect(reset, [mesh])

  const drop = () => {
    const h = Math.max(0, Number.parseFloat(height) || 0)
    const angle = Number.parseFloat(tilt) || 0
    try {
      const next = createDrop(mesh, stats, {
        heightMm: h,
        tiltDeg: angle,
        density,
        restitution: 0.35,
        friction: 0.5,
      })
      sim.current = next
      const s = stage.current
      const state = next.state()
      if (s) {
        s.part.position.set(state.position[0] * 1000, state.position[1] * 1000, state.position[2] * 1000)
        s.part.quaternion.set(...state.quaternion)
        s.frame(h + s.radius * 2)
      }
      setSimError(null)
      setReadout(state)
      setPhase('falling')
    } catch (err) {
      setSimError(err instanceof Error ? err.message : String(err))
    }
  }

  const status =
    phase === 'falling' ? (
      <SpecStatus tone="working">FALLING</SpecStatus>
    ) : phase === 'paused' ? (
      <SpecStatus tone="needsYou">PAUSED</SpecStatus>
    ) : phase === 'rest' ? (
      <SpecStatus tone="success">AT REST</SpecStatus>
    ) : (
      <SpecStatus tone="idle">READY</SpecStatus>
    )

  return (
    <PreviewFrame
      label={label}
      toolbar={
        <>
          {failed ? null : (
            <>
              <Toggle pressed={wire} onChange={setWire}>
                WIREFRAME
              </Toggle>
              <ToolButton
                onClick={() => (phase === 'ready' ? stage.current?.frame() : stage.current?.follow())}
              >
                FIT
              </ToolButton>
            </>
          )}
          {onThermal ? (
            <ToolButton onClick={onThermal} label="Simulate cooling in Thermal design">
              THERMAL →
            </ToolButton>
          ) : null}
        </>
      }
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              MODEL
            </Spec>
            <KVList
              dense
              items={[
                ...(mesh.name ? [{ k: 'Name', v: <Data>{mesh.name}</Data> }] : []),
                { k: 'Triangles', v: <Data>{mesh.triangles.toLocaleString('en-US')}</Data> },
                {
                  k: 'Size',
                  v: (
                    <Data>
                      {mm(stats.size[0])} × {mm(stats.size[1])} × {mm(stats.size[2])} mm
                    </Data>
                  ),
                },
                { k: 'Surface area', v: <Data>{big(stats.area)} mm²</Data> },
                { k: 'Volume', v: <Data>{stats.closed ? `${big(stats.volume)} mm³` : '—'}</Data> },
                {
                  k: 'Mesh',
                  v: stats.closed ? (
                    <SpecStatus tone="success">WATERTIGHT</SpecStatus>
                  ) : (
                    <SpecStatus tone="needsYou">OPEN EDGES</SpecStatus>
                  ),
                },
                { k: 'Mass', v: <Data>{stats.closed ? `${big(massG)} g` : '—'}</Data> },
              ]}
            />
          </div>
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <Spec as="h4" className="m-0">
                DROP TEST
              </Spec>
              {status}
            </div>
            <Field label="Material">
              {(id) => (
                <Select
                  id={id}
                  size="sm"
                  value={material}
                  disabled={phase === 'falling'}
                  onChange={(e) => setMaterial(e.target.value as MaterialId)}
                >
                  {MATERIALS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} · {m.density} g/cm³
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <div className="flex gap-3">
              <Field label="Height, mm" className="min-w-0 flex-1">
                {(id) => (
                  <TextInput
                    id={id}
                    size="sm"
                    mono
                    inputMode="decimal"
                    value={height}
                    disabled={phase === 'falling'}
                    onChange={(e) => setHeight(e.target.value)}
                  />
                )}
              </Field>
              <Field label="Tilt, °" className="min-w-0 flex-1">
                {(id) => (
                  <TextInput
                    id={id}
                    size="sm"
                    mono
                    inputMode="decimal"
                    value={tilt}
                    disabled={phase === 'falling'}
                    onChange={(e) => setTilt(e.target.value)}
                  />
                )}
              </Field>
            </div>
            <div className="flex flex-wrap gap-3">
              {phase === 'falling' ? (
                <Button size="sm" onClick={() => setPhase('paused')}>
                  PAUSE
                </Button>
              ) : phase === 'paused' ? (
                <Button size="sm" onClick={() => setPhase('falling')}>
                  RESUME
                </Button>
              ) : (
                <Button size="sm" disabled={!!failed} onClick={drop}>
                  {phase === 'rest' ? 'DROP AGAIN' : 'DROP'}
                </Button>
              )}
              <Button size="sm" variant="outline" disabled={phase === 'ready'} onClick={reset}>
                RESET
              </Button>
            </div>
            {simError ? (
              <p role="alert" className="m-0 text-body-sm text-danger">
                {simError}
              </p>
            ) : null}
            {readout ? (
              <KVList
                dense
                items={[
                  { k: 'Time', v: <Data>{readout.t.toFixed(2)} s</Data> },
                  { k: 'Height', v: <Data>{readout.heightMm.toFixed(1)} mm</Data> },
                  { k: 'Speed', v: <Data>{readout.speed.toFixed(2)} m/s</Data> },
                  { k: 'Kinetic energy', v: <Data>{readout.energyMj.toFixed(2)} mJ</Data> },
                  { k: 'Impacts', v: <Data>{readout.impacts}</Data> },
                  { k: 'Hardest impact', v: <Data>{readout.peakImpact.toFixed(2)} m/s</Data> },
                ]}
              />
            ) : (
              <p className="m-0 text-body-sm text-ink-muted">
                Drops the part onto a hard floor under gravity. It collides as its convex hull, with mass from
                its volume and the material's density.
              </p>
            )}
          </div>
        </>
      }
    >
      {failed ? (
        <div className="flex grow flex-col justify-center gap-2 p-6">
          <p className="m-0 text-ink-muted">The 3D view needs WebGL, which isn't available here.</p>
          <Spec>{failed}</Spec>
        </div>
      ) : (
        <>
          <div ref={host} role="img" aria-label="3D model" className="min-h-0 grow" />
          <Spec className="pointer-events-none absolute bottom-3 left-4">
            DRAG TO ORBIT · SCROLL TO ZOOM · RIGHT-DRAG TO PAN · GRID 10 MM
          </Spec>
        </>
      )}
    </PreviewFrame>
  )
}
