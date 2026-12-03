import { type FilesHost, gpuBilling, memoryFiles } from '@astra/client'
import { Button, buttonClass, Card, cx, Eyebrow, KVList, Select, Spec, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { type PointerEvent, useEffect, useMemo, useRef, useState } from 'react'
import { useAstraState, useHost, useUi } from '../context'
import { demoRobotFiles } from '../robotics/demo'
import {
  formatJointValue,
  formatLabel,
  jointRange,
  type ParsedRobot,
  parseRobot,
  posable,
  pose,
  project,
  type RobotJoint,
  type RobotModel,
} from '../robotics/model'
import {
  defaultSimulator,
  RECIPES,
  SIMULATORS,
  type Simulator,
  simulatorInfo,
  viewerCommand,
} from '../robotics/recipes'
import { findRobotFiles, type RobotFile } from '../robotics/scan'
import { allInstances, type Load, useGpu } from '../shared/gpu'
import { sshStatusOf, useSsh } from '../shared/ssh'
import { AppHeader, Page } from '../shell/AppHeader'

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

/** Where robot descriptions are read from: the repository on disk, or the sample robot where there is none. */
export function useRobotSource(): { files: FilesHost; root: string; sample: boolean } | null {
  const s = useAstraState()
  const ui = useUi()
  const host = useHost()
  const repo = s.repositories[ui.repoId]
  const sample = useMemo(() => memoryFiles(demoRobotFiles), [])
  if (!repo) return null
  if (host.files) return repo.path ? { files: host.files, root: repo.path, sample: false } : null
  return { files: sample, root: '', sample: true }
}

/** The robot descriptions in the current repository. */
export function useRobotFiles(source: { files: FilesHost; root: string } | null): Load<RobotFile[]> {
  const [load, setLoad] = useState<Load<RobotFile[]>>({ kind: 'idle' })
  const files = source?.files
  const root = source?.root
  useEffect(() => {
    if (!files || root === undefined) {
      setLoad({ kind: 'idle' })
      return
    }
    let live = true
    setLoad({ kind: 'loading' })
    findRobotFiles(files, root).then(
      (value) => live && setLoad({ kind: 'ready', value }),
      (e: unknown) =>
        live && setLoad({ kind: 'error', message: errorText(e, 'The repository could not be read.') }),
    )
    return () => {
      live = false
    }
  }, [files, root])
  return load
}

function useRobot(source: { files: FilesHost; root: string } | null, path: string | null): Load<ParsedRobot> {
  const [load, setLoad] = useState<Load<ParsedRobot>>({ kind: 'idle' })
  const files = source?.files
  const root = source?.root
  useEffect(() => {
    if (!files || root === undefined || !path) {
      setLoad({ kind: 'idle' })
      return
    }
    let live = true
    setLoad({ kind: 'loading' })
    // A USD stage is binary or huge, and is not read here anyway.
    const text = /\.usd[acz]?$/i.test(path) ? Promise.resolve('') : files.read(root, path)
    text.then(
      (t) => live && setLoad({ kind: 'ready', value: parseRobot(t, path) }),
      (e: unknown) =>
        live && setLoad({ kind: 'error', message: errorText(e, 'The file could not be read.') }),
    )
    return () => {
      live = false
    }
  }, [files, root, path])
  return load
}

const VIEW = 360

/** The robot as a skeleton: a line per link offset and a dot per joint. Drag to turn it. */
function Skeleton({
  model,
  values,
  focus,
}: {
  model: RobotModel
  values: Readonly<Record<string, number>>
  focus: number | null
}) {
  const [yaw, setYaw] = useState(-0.6)
  const [pitch, setPitch] = useState(0.35)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const lines = useMemo(() => project(pose(model, values), yaw, pitch, VIEW), [model, values, yaw, pitch])
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const from = drag.current
    if (!from) return
    setYaw((v) => v + (e.clientX - from.x) * 0.01)
    setPitch((v) => Math.max(-1.5, Math.min(1.5, v + (e.clientY - from.y) * 0.01)))
    drag.current = { x: e.clientX, y: e.clientY }
  }
  const step = (dy: number, dp: number) => {
    setYaw((v) => v + dy)
    setPitch((v) => Math.max(-1.5, Math.min(1.5, v + dp)))
  }
  return (
    <div className="flex flex-col gap-2">
      <svg
        role="img"
        aria-label={`${model.name}: ${model.links.length} links and ${model.joints.length} joints, drawn as a skeleton`}
        viewBox={`0 0 ${VIEW} ${VIEW}`}
        className="aspect-square w-full max-w-[420px] cursor-grab touch-none border border-line bg-surface-sunken active:cursor-grabbing"
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, y: e.clientY }
          e.currentTarget.setPointerCapture?.(e.pointerId)
        }}
        onPointerMove={onMove}
        onPointerUp={() => {
          drag.current = null
        }}
        onPointerCancel={() => {
          drag.current = null
        }}
      >
        <g className="text-ink-muted" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
          {lines.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: one line per edge, in a fixed order
            <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />
          ))}
        </g>
        {lines.map((l, i) =>
          l.joint === null ? null : (
            <circle
              // biome-ignore lint/suspicious/noArrayIndexKey: one dot per edge, in a fixed order
              key={i}
              cx={l.x2}
              cy={l.y2}
              r={l.joint === focus ? 6 : 4}
              className={l.joint === focus ? 'text-signal' : 'text-ink'}
              fill="currentColor"
            />
          ),
        )}
      </svg>
      <div className="flex max-w-[420px] flex-wrap items-center gap-x-1 gap-y-2">
        <Button variant="text" size="sm" aria-label="Turn the view left" onClick={() => step(-0.3, 0)}>
          ← Turn
        </Button>
        <Button variant="text" size="sm" aria-label="Turn the view right" onClick={() => step(0.3, 0)}>
          Turn →
        </Button>
        <Button variant="text" size="sm" aria-label="Tilt the view up" onClick={() => step(0, 0.2)}>
          Tilt ↑
        </Button>
        <Button variant="text" size="sm" aria-label="Tilt the view down" onClick={() => step(0, -0.2)}>
          Tilt ↓
        </Button>
        <Spec className="ml-auto">Or drag</Spec>
      </div>
    </div>
  )
}

const limitText = (j: RobotJoint) =>
  j.lower === null && j.upper === null
    ? posable(j)
      ? 'NO LIMIT'
      : ''
    : `${j.lower === null ? '−∞' : formatJointValue(j, j.lower)} TO ${j.upper === null ? '∞' : formatJointValue(j, j.upper)}`

/** The chosen robot: its numbers, a posable skeleton, and every joint with its limits. */
function Inspector({ model, path }: { model: RobotModel; path: string }) {
  const [values, setValues] = useState<Record<string, number>>({})
  const [focus, setFocus] = useState<number | null>(null)
  const [sweeping, setSweeping] = useState(false)
  const movable = model.joints.map((j, i) => ({ j, i })).filter(({ j }) => posable(j))
  const drawable = model.edges.length > 0

  // Sweep: every joint swings through its range, each a little out of step with the last.
  useEffect(() => {
    if (!sweeping || typeof requestAnimationFrame === 'undefined') return
    const start = performance.now()
    let frame = 0
    const tick = (now: number) => {
      const t = (now - start) / 1000
      const next: Record<string, number> = {}
      model.joints.forEach((j, i) => {
        if (!posable(j)) return
        const [lo, hi] = jointRange(j)
        next[j.name] = (lo + hi) / 2 + ((hi - lo) / 2) * Math.sin(t * 1.2 + i * 0.7)
      })
      setValues(next)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [sweeping, model])

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h3 className="m-0 text-heading">{model.name}</h3>
        <Spec>{path}</Spec>
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,420px)_minmax(0,1fr)]">
        {drawable ? (
          <Skeleton model={model} values={values} focus={focus} />
        ) : (
          <p className="m-0 border border-line bg-surface-sunken p-4 text-ink-muted">
            There is no skeleton to draw for this file.
          </p>
        )}
        <div className="flex min-w-0 flex-col gap-4">
          <KVList
            dense
            items={[
              { k: 'Format', v: <Spec>{formatLabel[model.format]}</Spec> },
              { k: 'Links', v: model.links.length },
              { k: 'Joints', v: model.joints.length },
              { k: 'Degrees of freedom', v: model.dof },
              ...(model.root
                ? [{ k: 'Base link', v: <span className="font-mono text-data">{model.root}</span> }]
                : []),
            ]}
          />
          {model.notes.map((n) => (
            <p key={n} className="m-0 text-ink-muted">
              {n}
            </p>
          ))}
          {drawable ? (
            <Spec as="p" className="m-0">
              The preview is kinematic: joint frames, axes and limits. Masses, contacts and meshes need a
              simulator.
            </Spec>
          ) : null}
        </div>
      </div>
      {drawable && movable.length > 0 ? (
        <section aria-label="Pose" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Eyebrow as="h3">Pose · {movable.length} movable</Eyebrow>
            <div className="flex items-center gap-4">
              <Button
                variant="text"
                size="sm"
                aria-pressed={sweeping}
                title="Swing every joint through its range, to check axes and limits"
                onClick={() => setSweeping((v) => !v)}
              >
                {sweeping ? 'Stop sweep' : 'Sweep joints'}
              </Button>
              <Button
                variant="text"
                size="sm"
                onClick={() => {
                  setSweeping(false)
                  setValues({})
                }}
              >
                Reset pose
              </Button>
            </div>
          </div>
          <ul className="m-0 max-h-[320px] list-none overflow-y-auto border-t border-line p-0">
            {movable.map(({ j, i }) => {
              const [lo, hi] = jointRange(j)
              const value = values[j.name] ?? 0
              return (
                <li
                  key={j.name}
                  className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle py-1"
                >
                  <label htmlFor={`joint-${i}`} className="flex-[1_1_160px] font-mono text-data">
                    {j.name}
                  </label>
                  <input
                    id={`joint-${i}`}
                    type="range"
                    min={lo}
                    max={hi}
                    step={(hi - lo) / 200}
                    value={Math.max(lo, Math.min(hi, value))}
                    disabled={sweeping}
                    onFocus={() => setFocus(i)}
                    onBlur={() => setFocus(null)}
                    onPointerEnter={() => setFocus(i)}
                    onPointerLeave={() => setFocus(null)}
                    onChange={(e) => setValues((v) => ({ ...v, [j.name]: Number(e.target.value) }))}
                    className="h-6 flex-[2_1_200px] accent-signal"
                  />
                  <span className="flex-[0_0_72px] text-right font-mono text-data tabular-nums">
                    {formatJointValue(j, value)}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}
      {model.joints.length > 0 ? (
        <section aria-label="Joints" className="flex flex-col gap-2">
          <Eyebrow as="h3">Joints · {model.joints.length}</Eyebrow>
          <ul className="m-0 max-h-[320px] list-none overflow-y-auto border-t border-line p-0">
            {model.joints.map((j, i) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: joint names may repeat in a broken file
                key={i}
                className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-0.5 border-b border-line-subtle py-1"
              >
                <span className="flex-[1_1_160px] font-mono text-data">{j.name}</span>
                <Spec className="flex-[0_0_96px]">{j.kind}</Spec>
                <span className="flex-[2_1_200px] font-mono text-data text-ink-muted">
                  {j.parent} → {j.child}
                </span>
                <Spec className="flex-[0_0_140px] text-right">{limitText(j)}</Spec>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}

/** Opens the chosen robot in a simulator's own viewer on this machine: the command, COPY, and RUN. */
function Simulate({
  file,
  simulator,
  onSimulator,
}: {
  file: RobotFile | null
  simulator: Simulator
  onSimulator: (s: Simulator) => void
}) {
  const host = useHost()
  const ui = useUi()
  const [copied, setCopied] = useState(false)
  const info = simulatorInfo[simulator]
  const command = file ? viewerCommand(simulator, file.path, file.format) : null
  return (
    <section aria-labelledby="robot-simulate" className="flex flex-col gap-3">
      <Eyebrow as="h2" id="robot-simulate">
        Simulate
      </Eyebrow>
      <div className="flex flex-wrap items-center gap-4">
        <Select
          aria-label="Simulator"
          value={simulator}
          onChange={(e) => onSimulator(e.target.value as Simulator)}
          className="w-[220px]"
        >
          {SIMULATORS.map((s) => (
            <option key={s} value={s}>
              {simulatorInfo[s].name}
            </option>
          ))}
        </Select>
        <span className="min-w-0 flex-[1_1_320px] text-ink-muted">{info.summary}</span>
        {info.needsGpu ? <Spec>NEEDS A GPU</Spec> : null}
      </div>
      {command ? (
        <div className="flex max-w-[760px] flex-col gap-2">
          <div className="flex items-center gap-3 border border-line bg-surface-sunken py-1 pr-3 pl-3">
            <code className="min-w-0 grow overflow-x-auto py-1 font-mono text-code whitespace-nowrap">
              {command}
            </code>
            {host.copy ? (
              <Button
                variant="text"
                size="sm"
                aria-label="Copy the simulator command"
                onClick={() =>
                  void host.copy?.(command).then(
                    () => setCopied(true),
                    () => setCopied(false),
                  )
                }
              >
                {copied ? 'Copied' : 'Copy'}
              </Button>
            ) : null}
            {host.terminal ? (
              <Button
                variant="outline"
                size="sm"
                aria-label={`Open ${file?.path ?? 'the robot'} in ${info.name}`}
                onClick={() => ui.runInTerminal(command)}
              >
                Run
              </Button>
            ) : null}
          </div>
          <Spec as="p" className="m-0">
            Runs in the terminal on this machine, in the repository folder. {info.name} must be installed
            there.
          </Spec>
        </div>
      ) : (
        <p className="m-0 max-w-[640px] text-ink-muted">
          {file
            ? `${info.name} has no one-line viewer for a ${formatLabel[file.format]} file. Start the Build a simulation mission below and an agent sets it up.`
            : 'Choose a robot description above to get the command that opens it.'}
        </p>
      )}
    </section>
  )
}

function Recipes({ file, simulator }: { file: RobotFile | null; simulator: Simulator }) {
  return (
    <section aria-labelledby="robot-missions" className="flex flex-col gap-3">
      <div className="flex max-w-[640px] flex-col gap-1">
        <Eyebrow as="h2" id="robot-missions">
          Missions
        </Eyebrow>
        <p className="m-0 text-ink-muted">
          Each one opens New mission with the goal written for {file ? file.path : 'this repository'} and{' '}
          {simulatorInfo[simulator].name}. Edit it before you start.
        </p>
      </div>
      <ul className="m-0 grid list-none gap-4 p-0 md:grid-cols-2 xl:grid-cols-3">
        {RECIPES.map((r) => (
          <li key={r.id} className="flex">
            <Card className="grow justify-between gap-4">
              <div className="flex flex-col gap-2">
                <div className="flex items-start justify-between gap-3">
                  <h3 className="m-0 text-heading">{r.title}</h3>
                  {r.gpu ? <Spec className="shrink-0 pt-1">GPU</Spec> : null}
                </div>
                <p className="m-0 text-ink-muted">{r.summary}</p>
              </div>
              <Link
                to="/missions/new"
                search={{ goal: r.goal({ path: file?.path ?? null, simulator }) }}
                aria-label={`Start a mission: ${r.title}`}
                className={buttonClass('outline', 'sm', 'self-start')}
              >
                Start →
              </Link>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Where training runs: the GPU machines you have, and the way to get one. */
function Compute() {
  const gpu = useGpu()
  const ssh = useSsh()
  const activate = gpu?.activate
  useEffect(() => activate?.(), [activate])
  const machines = gpu ? allInstances(gpu).filter((m) => gpuBilling(m.state)) : []
  const attached = machines.filter(
    (m) => ssh && m.destination && sshStatusOf(ssh, m.destination).state === 'connected',
  )
  return (
    <section aria-labelledby="robot-compute" className="flex flex-col gap-3">
      <Eyebrow as="h2" id="robot-compute">
        Train on a GPU
      </Eyebrow>
      <p className="m-0 max-w-[640px] text-ink-muted">
        A mission runs where its first agent runs. Rent a GPU machine, attach it, then set that agent's Runs
        on to it under Connect agents: the training missions marked GPU run there.
      </p>
      <div className="flex flex-wrap items-center gap-4">
        {gpu ? (
          machines.length > 0 ? (
            <Status tone={attached.length > 0 ? 'success' : 'working'}>
              {machines.length === 1 ? '1 GPU machine' : `${machines.length} GPU machines`}, {attached.length}{' '}
              attached
            </Status>
          ) : (
            <Status tone="idle">No GPU machine yet</Status>
          )
        ) : (
          <span className="text-ink-muted">GPU machines are rented from the desktop app.</span>
        )}
        <Link to="/gpu" className={buttonClass('outline', 'sm')}>
          GPU compute →
        </Link>
        <Link to="/setup/agents" className={buttonClass('text', 'sm')}>
          Connect agents
        </Link>
      </div>
    </section>
  )
}

/** Robotics: read the repository's robot descriptions, pose them, open a simulator, and start the work. */
export function Robotics() {
  const s = useAstraState()
  const ui = useUi()
  const source = useRobotSource()
  const repo = s.repositories[ui.repoId]
  const found = useRobotFiles(source)
  const files = found.kind === 'ready' ? found.value : []
  const [picked, setPicked] = useState<string | null>(null)
  const file = files.find((f) => f.path === picked) ?? files[0] ?? null
  const robot = useRobot(source, file?.path ?? null)
  const [chosenSim, setChosenSim] = useState<Simulator | null>(null)
  const simulator = chosenSim ?? defaultSimulator(file?.format ?? null)

  return (
    <Page header={<AppHeader repoSelect nav={null} />}>
      <main className="flex min-w-0 max-w-[1200px] grow flex-col gap-10 p-8">
        <div className="flex max-w-[640px] flex-col gap-2">
          <Eyebrow>Robotics</Eyebrow>
          <h1 className="m-0 text-title">Develop, simulate and train robots</h1>
          <p className="m-0 text-ink-muted">
            Astra reads the robot descriptions in your repository, opens them in a simulator, and hands the
            building and training to your agents, on a GPU when the work needs one.
          </p>
        </div>

        <section aria-labelledby="robot-files" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <Eyebrow as="h2" id="robot-files">
              Robot descriptions{files.length > 0 ? ` · ${files.length}` : ''}
            </Eyebrow>
            {source?.sample ? <Spec>SAMPLE ROBOT · THE DESKTOP APP READS YOUR REPOSITORY</Spec> : null}
          </div>
          {!repo ? (
            <p className="m-0 text-ink-muted">
              No repository yet.{' '}
              <Link to="/setup/repo" className="text-ink">
                Add one
              </Link>{' '}
              to find its robots.
            </p>
          ) : !source ? (
            <p className="m-0 text-ink-muted">
              {repo.name} has no folder on this machine, so its files cannot be read here.
            </p>
          ) : null}
          {found.kind === 'loading' ? <Status tone="working">Looking for robot descriptions</Status> : null}
          {found.kind === 'error' ? (
            <p role="alert" className="m-0">
              <Status tone="danger">{found.message}</Status>
            </p>
          ) : null}
          {found.kind === 'ready' && files.length === 0 ? (
            <p className="m-0 max-w-[640px] text-ink-muted">
              No URDF, xacro, MJCF, SDF or USD file in {repo?.name ?? 'this repository'} yet. The missions
              below still work: an agent can write the description first.
            </p>
          ) : null}
          {files.length > 0 ? (
            <div className="grid gap-8 lg:grid-cols-[280px_minmax(0,1fr)]">
              <ul
                aria-label="Robot descriptions"
                className="m-0 max-h-[560px] list-none self-start overflow-y-auto border-t border-line p-0"
              >
                {files.map((f) => {
                  const current = f.path === file?.path
                  return (
                    <li key={f.path} className="border-b border-line-subtle">
                      <button
                        type="button"
                        aria-current={current ? 'true' : undefined}
                        onClick={() => setPicked(f.path)}
                        className={cx(
                          'flex min-h-11 w-full flex-col items-start justify-center gap-0.5 border-0 border-l-2 bg-transparent px-3 py-1 text-left text-ink',
                          current
                            ? 'border-l-signal bg-signal-soft'
                            : 'border-l-transparent hover:bg-surface-raised',
                        )}
                      >
                        <span className="break-all font-mono text-data">{f.path.split('/').pop()}</span>
                        <Spec className="break-all">
                          {formatLabel[f.format]}
                          {f.path.includes('/') ? ` · ${f.path.slice(0, f.path.lastIndexOf('/'))}` : ''}
                        </Spec>
                      </button>
                    </li>
                  )
                })}
              </ul>
              <div className="min-w-0">
                {robot.kind === 'loading' ? <Status tone="working">Reading the description</Status> : null}
                {robot.kind === 'error' ? (
                  <p role="alert" className="m-0">
                    <Status tone="danger">{robot.message}</Status>
                  </p>
                ) : null}
                {robot.kind === 'ready' && !robot.value.ok ? (
                  <p role="alert" className="m-0">
                    <Status tone="danger">{robot.value.error}</Status>
                  </p>
                ) : null}
                {robot.kind === 'ready' && robot.value.ok && file ? (
                  <Inspector key={file.path} model={robot.value.model} path={file.path} />
                ) : null}
              </div>
            </div>
          ) : null}
        </section>

        <Simulate file={file} simulator={simulator} onSimulator={setChosenSim} />
        <Recipes file={file} simulator={simulator} />
        <Compute />
      </main>
    </Page>
  )
}
