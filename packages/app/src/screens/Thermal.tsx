import { type CellKind, FLUID_PRESETS, SOLID_PRESETS } from '@astra/thermal'
import {
  Button,
  cx,
  Data,
  Eyebrow,
  Field,
  KVList,
  MobileTopBar,
  SectionHeading,
  Segmented,
  Select,
  Spec,
  Status,
  TextArea,
  TextInput,
  UnderlineTabs,
} from '@astra/ui'
import { useEffect, useState } from 'react'
import { useHost, usePlatform } from '../context'
import { MobileFrame, useLinkRenderer } from '../mobile/MobileShell'
import {
  type FieldView,
  formatDuct,
  formatQuantity,
  formatShare,
  formatTemperature,
  limitState,
  type ThermalSim as Sim,
  scaleTop,
  useThermal,
} from '../shared/thermal'
import { AppHeader, Page } from '../shell/AppHeader'

const VIEWS: { value: FieldView; label: string }[] = [
  { value: 'temperature', label: 'Temperature' },
  { value: 'speed', label: 'Flow speed' },
]

const TOOLS: { value: CellKind; label: string; hint: string }[] = [
  { value: 'solid', label: 'Part', hint: 'Material that lightening may remove.' },
  { value: 'fixed', label: 'Fixed', hint: 'Material that must stay, such as a base plate.' },
  { value: 'heater', label: 'Heater', hint: 'Material that gives off the heat and must stay.' },
  { value: 'fluid', label: 'Erase', hint: 'Open the cell to the flow.' },
]

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** A row of 32px toggle buttons; the pressed one has an ink edge. */
function Choice<T extends string>({
  label,
  options,
  value,
  onChange,
  touch,
}: {
  label: string
  options: { value: T; label: string; hint?: string }[]
  value: T
  onChange: (v: T) => void
  touch?: boolean
}) {
  return (
    <fieldset className="m-0 flex flex-wrap border-0 p-0">
      <legend className="sr-only">{label}</legend>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          title={o.hint}
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cx(
            '-ml-px box-border border bg-transparent px-3 text-label uppercase first:ml-0',
            touch ? 'h-11 flex-1' : 'h-8',
            o.value === value
              ? 'relative border-ink text-ink'
              : 'border-line-strong text-ink-muted hover:text-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </fieldset>
  )
}

/** A number box that applies each valid entry and keeps an unfinished one as typed. */
function NumberField({
  label,
  value,
  onCommit,
  touch,
}: {
  label: string
  value: number
  onCommit: (v: number) => void
  touch?: boolean
}) {
  const [text, setText] = useState(String(value))
  // Follow the case when it changes from elsewhere (a loaded file, a reset).
  useEffect(() => setText((t) => (Number(t) === value ? t : String(value))), [value])
  return (
    <Field label={label}>
      {(id) => (
        <TextInput
          id={id}
          size={touch ? 'touch' : 'sm'}
          mono
          inputMode="decimal"
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            const v = Number(e.target.value)
            if (e.target.value.trim() !== '' && Number.isFinite(v)) onCommit(v)
          }}
        />
      )}
    </Field>
  )
}

/** The picture: the field as colour with the part on top. Press and drag to draw. */
function SimCanvas({ sim }: { sim: Sim }) {
  const { simCase, metrics } = sim
  const { nx, ny } = simCase.grid
  const hottest = metrics
    ? ` Hottest point ${formatTemperature(metrics.maxTemperature)}, at column ${metrics.hotSpot[0] + 1}, row ${metrics.hotSpot[1] + 1}.`
    : ''
  return (
    <div className="flex flex-col gap-2">
      <div className="border border-line bg-surface-sunken">
        <canvas
          ref={sim.canvasRef}
          role="img"
          aria-label={`${sim.view === 'temperature' ? 'Temperature' : 'Flow speed'} in the duct, flowing left to right.${hottest}`}
          className="block w-full touch-none cursor-crosshair"
          style={{ aspectRatio: `${nx} / ${ny}` }}
          {...sim.pointer}
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {sim.view === 'temperature' ? (
          <>
            <Spec>{formatTemperature(simCase.inlet.temperature)}</Spec>
            <span
              aria-hidden="true"
              className="h-2 w-40 border border-line bg-[linear-gradient(to_right,var(--color-surface-sunken),var(--color-warning),var(--color-danger))]"
            />
            <Spec>
              {formatTemperature(scaleTop(simCase, metrics))}
              {simCase.lighten ? ' · limit' : ''}
            </Spec>
          </>
        ) : (
          <>
            <Spec>Still</Spec>
            <span
              aria-hidden="true"
              className="h-2 w-40 border border-line bg-[linear-gradient(to_right,var(--color-surface-sunken),var(--color-ink))]"
            />
            <Spec>Fastest</Spec>
          </>
        )}
        <span className="grow" />
        <Spec>
          Duct {formatDuct(simCase)} · {nx} × {ny} cells · flow →
        </Spec>
      </div>
    </div>
  )
}

function Results({ sim }: { sim: Sim }) {
  const { metrics, simCase } = sim
  if (!metrics) return <p className="m-0 text-ink-muted">Starting the flow…</p>
  const limit = simCase.lighten?.maxTemperature
  const state =
    limit === undefined ? null : limitState(metrics.maxTemperature, limit, simCase.inlet.temperature)
  // Until the flow has crossed the duct once the part reads far hotter than it will be.
  const developing = metrics.flow.steps < 10 * simCase.grid.nx
  return (
    <div className="flex flex-col gap-3">
      <KVList
        dense
        items={[
          {
            k: 'Hottest point',
            v:
              limit === undefined ? (
                <Data>{formatTemperature(metrics.maxTemperature)}</Data>
              ) : (
                <Status
                  tone={
                    developing
                      ? 'working'
                      : state === 'over'
                        ? 'danger'
                        : state === 'at'
                          ? 'needsYou'
                          : 'success'
                  }
                >
                  {formatTemperature(metrics.maxTemperature)} ·{' '}
                  {developing ? 'flow still developing' : `${state} the limit`}
                </Status>
              ),
          },
          { k: 'Pressure drop', v: <Data>{formatQuantity(metrics.pressureDrop, 'Pa')}</Data> },
          { k: 'Mass, per metre of depth', v: <Data>{formatQuantity(metrics.mass, 'kg')}</Data> },
          {
            k: 'Thermal resistance',
            v: <Data>{formatQuantity(metrics.thermalResistance, 'K·m/W')}</Data>,
          },
          {
            k: 'Flow',
            v: (
              <Data>
                Re {Math.round(metrics.flow.reynolds).toLocaleString('en')} ·{' '}
                {formatTemperature(metrics.outletTemperature)} out
              </Data>
            ),
          },
        ]}
      />
      {metrics.warnings.map((w) => (
        <p key={w} className="m-0 text-[13px] leading-5 text-ink-muted">
          {w}
        </p>
      ))}
    </div>
  )
}

function LightenPanel({ sim, touch }: { sim: Sim; touch?: boolean }) {
  const { report, lightening, simCase } = sim
  const limit = simCase.lighten?.maxTemperature
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-ink-muted">
        Takes off the part's material that carries the least heat, a little at a time, and stops before the
        hottest point passes the limit.
      </p>
      <NumberField
        label="Keep the hottest point under (°C)"
        touch={touch}
        value={limit ?? Math.ceil((sim.metrics?.maxTemperature ?? simCase.inlet.temperature) + 10)}
        onCommit={(v) => sim.change((c) => ({ ...c, lighten: { ...c.lighten, maxTemperature: v } }))}
      />
      {lightening === 'running' ? (
        <Button variant="outline" size={touch ? 'touch' : 'md'} onClick={sim.stopLighten}>
          Stop
        </Button>
      ) : (
        <Button
          size={touch ? 'touch' : 'md'}
          disabled={sim.status !== 'ready'}
          onClick={() => {
            // The limit box shows a suggestion until one is set; lightening needs it in the case.
            if (limit === undefined) {
              const suggested = Math.ceil((sim.metrics?.maxTemperature ?? simCase.inlet.temperature) + 10)
              if (!sim.change((c) => ({ ...c, lighten: { maxTemperature: suggested } }))) return
            }
            sim.startLighten()
          }}
        >
          Lighten →
        </Button>
      )}
      <div role="status" className="flex flex-col gap-3">
        {lightening === 'running' ? (
          <Status tone="working">
            Lightening · step {report ? report.iterations + 1 : 1}
            {report && report.massSaved > 0 ? ` · ${formatShare(report.massSaved)} lighter so far` : ''}
          </Status>
        ) : null}
        {lightening === 'done' && report ? (
          <>
            <Status tone={report.iterations > 0 ? 'success' : 'needsYou'}>
              {report.iterations > 0 ? `${formatShare(report.massSaved)} lighter` : 'Nothing was removed'}
            </Status>
            <KVList
              dense
              items={[
                {
                  k: 'Mass',
                  v: (
                    <Data>
                      {formatQuantity(report.before.mass, 'kg')} → {formatQuantity(report.after.mass, 'kg')}
                    </Data>
                  ),
                },
                {
                  k: 'Hottest point',
                  v: (
                    <Data>
                      {formatTemperature(report.before.maxTemperature)} →{' '}
                      {formatTemperature(report.after.maxTemperature)}
                    </Data>
                  ),
                },
                {
                  k: 'Pressure drop',
                  v: (
                    <Data>
                      {formatQuantity(report.before.pressureDrop, 'Pa')} →{' '}
                      {formatQuantity(report.after.pressureDrop, 'Pa')}
                    </Data>
                  ),
                },
              ]}
            />
            <p className="m-0 text-[13px] leading-5 text-ink-muted">
              {report.stopped ? `Stopped because ${report.stopped}.` : 'Stopped before it finished.'}
            </p>
          </>
        ) : null}
      </div>
    </div>
  )
}

function CaseSettings({ sim, touch }: { sim: Sim; touch?: boolean }) {
  const { simCase } = sim
  const size = touch ? 'touch' : 'sm'
  const fluid = typeof simCase.fluid === 'string' ? simCase.fluid : ''
  const solid = typeof simCase.solid === 'string' ? simCase.solid : ''
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-3">
      <Field label="Fluid">
        {(id) => (
          <Select
            id={id}
            size={size}
            value={fluid}
            onChange={(e) => sim.change((c) => ({ ...c, fluid: e.target.value }))}
          >
            {typeof simCase.fluid === 'string' ? null : <option value="">{simCase.fluid.name}</option>}
            {FLUID_PRESETS.map((f) => (
              <option key={f} value={f}>
                {capital(f)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label="Part material">
        {(id) => (
          <Select
            id={id}
            size={size}
            value={solid}
            onChange={(e) => sim.change((c) => ({ ...c, solid: e.target.value }))}
          >
            {typeof simCase.solid === 'string' ? null : <option value="">{simCase.solid.name}</option>}
            {SOLID_PRESETS.map((s) => (
              <option key={s} value={s}>
                {capital(s)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <NumberField
        label="Inlet speed (m/s)"
        touch={touch}
        value={simCase.inlet.velocity}
        onCommit={(v) => sim.change((c) => ({ ...c, inlet: { ...c.inlet, velocity: v } }))}
      />
      <NumberField
        label="Inlet temperature (°C)"
        touch={touch}
        value={simCase.inlet.temperature}
        onCommit={(v) => sim.change((c) => ({ ...c, inlet: { ...c.inlet, temperature: v } }))}
      />
      <NumberField
        label="Heat (W per metre of depth)"
        touch={touch}
        value={simCase.heat.power}
        onCommit={(v) => sim.change((c) => ({ ...c, heat: { power: v } }))}
      />
    </div>
  )
}

/** The case as a file: copy it into a repository for agents, or paste one an agent produced. */
function CaseFile({ sim }: { sim: Sim }) {
  const host = useHost()
  const [text, setText] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  if (text === null) {
    return (
      <div className="flex flex-col gap-3">
        <p className="m-0 text-ink-muted">
          Save the case as <code className="font-mono text-code">name.thermal.json</code> in a repository and
          agents can run and lighten it with their thermal simulation tool. Paste a case here to open it.
        </p>
        <Button variant="outline" size="sm" className="self-start" onClick={() => setText(sim.caseText())}>
          Show case file
        </Button>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <Field label="Case file (JSON)">
        {(id) => (
          <TextArea
            id={id}
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
            className="h-48 resize-y font-mono text-code whitespace-pre"
          />
        )}
      </Field>
      <div className="flex flex-wrap items-center gap-4">
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            if (sim.loadText(text)) setText(sim.caseText())
          }}
        >
          Load
        </Button>
        {host.copy ? (
          <Button
            variant="text"
            size="sm"
            onClick={() =>
              void host.copy?.(text).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            {copied ? 'Copied' : 'Copy'}
          </Button>
        ) : null}
        <Button variant="text" size="sm" onClick={() => setText(sim.caseText())}>
          Refresh
        </Button>
        <Button variant="text" size="sm" onClick={() => setText(null)}>
          Hide
        </Button>
      </div>
    </div>
  )
}

/** What went wrong, or a passing remark; announced to screen readers. */
function Messages({ sim }: { sim: Sim }) {
  return (
    <div aria-live="polite" className="flex min-h-5 flex-col gap-1">
      {sim.problem ? <Status tone="danger">{sim.problem}</Status> : null}
      {sim.notice ? <Status tone="needsYou">{sim.notice}</Status> : null}
    </div>
  )
}

const HONEST_LIMITS =
  'A concept-design tool: two-dimensional, steady heat, no radiation or buoyancy. Use it to compare designs, then confirm the one you pick with a full CFD package.'

/** Thermal design: draw a heated part in a duct, watch the flow cool it, and lighten it under a temperature limit. */
export function Thermal() {
  const sim = useThermal()
  const drawing = sim.lightening === 'running'
  return (
    <Page header={<AppHeader repoSelect nav={null} />}>
      <div className="flex min-h-0 grow flex-wrap">
        <main className="flex min-w-0 flex-[1_1_640px] flex-col gap-4 p-6">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex flex-col gap-2">
              <Eyebrow>Thermal design · fluid and heat</Eyebrow>
              <h1 className="m-0 text-title">{sim.simCase.name || 'Untitled case'}</h1>
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <Choice label="Field shown" options={VIEWS} value={sim.view} onChange={sim.setView} />
              <Button
                variant="outline"
                size="sm"
                disabled={sim.status !== 'ready' || drawing}
                onClick={() => sim.setRunning(!sim.running)}
              >
                {sim.running ? 'Pause' : 'Run'}
              </Button>
            </div>
          </div>
          {sim.status === 'failed' ? (
            <div className="flex flex-col gap-2 border border-line bg-surface-raised p-6">
              <Status tone="danger">The solver could not start on this device.</Status>
              <p className="m-0 text-ink-muted">{sim.problem}</p>
            </div>
          ) : (
            <SimCanvas sim={sim} />
          )}
          <div className="flex flex-wrap items-center gap-4">
            <Spec>Draw</Spec>
            <Choice label="Drawing tool" options={TOOLS} value={sim.tool} onChange={sim.setTool} />
            <span className="text-[13px] leading-5 text-ink-muted">
              {drawing
                ? 'Drawing is paused while the part is lightened.'
                : `${TOOLS.find((t) => t.value === sim.tool)?.hint} Press and drag on the picture.`}
            </span>
            <span className="grow" />
            <Button variant="text" size="sm" onClick={sim.reset}>
              Starter case
            </Button>
          </div>
          {sim.status === 'failed' ? null : <Messages sim={sim} />}
          <p className="m-0 max-w-[720px] text-[13px] leading-5 text-ink-muted">{HONEST_LIMITS}</p>
        </main>
        <aside className="flex flex-[0_1_400px] flex-col gap-8 border-l border-line bg-surface-alt p-6">
          <section className="flex flex-col gap-3">
            <SectionHeading>Results</SectionHeading>
            <Results sim={sim} />
          </section>
          <section className="flex flex-col gap-3">
            <SectionHeading>Lighten</SectionHeading>
            <LightenPanel sim={sim} />
          </section>
          <section className="flex flex-col gap-3">
            <SectionHeading>Case</SectionHeading>
            <CaseSettings sim={sim} />
          </section>
          <section className="flex flex-col gap-3">
            <SectionHeading>Case file</SectionHeading>
            <CaseFile sim={sim} />
          </section>
        </aside>
      </div>
    </Page>
  )
}

export function MobileThermal() {
  const sim = useThermal()
  const { mobileVariant } = usePlatform()
  const render = useLinkRenderer()
  const ios = mobileVariant === 'ios'
  return (
    <MobileFrame
      top={
        <MobileTopBar
          variant={mobileVariant}
          title="Thermal design"
          back={{ to: '/', label: 'Home' }}
          renderLink={render}
        />
      }
      className="flex flex-col gap-5 px-4 pt-2 pb-[max(env(safe-area-inset-bottom),24px)]"
    >
      <div className="flex flex-col gap-2">
        <Eyebrow>Fluid and heat</Eyebrow>
        <h1 className="m-0 text-display-sm uppercase">{sim.simCase.name || 'Untitled case'}</h1>
      </div>
      {ios ? (
        <Segmented options={VIEWS} value={sim.view} onChange={sim.setView} />
      ) : (
        <UnderlineTabs options={VIEWS} value={sim.view} onChange={sim.setView} />
      )}
      {sim.status === 'failed' ? (
        <div className="flex flex-col gap-2 border border-line bg-surface-raised p-4">
          <Status tone="danger">The solver could not start on this device.</Status>
          <p className="m-0 text-ink-muted">{sim.problem}</p>
        </div>
      ) : (
        <>
          <SimCanvas sim={sim} />
          <Choice touch label="Drawing tool" options={TOOLS} value={sim.tool} onChange={sim.setTool} />
          <Messages sim={sim} />
        </>
      )}
      <section className="flex flex-col gap-3">
        <SectionHeading>Results</SectionHeading>
        <Results sim={sim} />
      </section>
      <section className="flex flex-col gap-3">
        <SectionHeading>Lighten</SectionHeading>
        <LightenPanel sim={sim} touch />
      </section>
      <section className="flex flex-col gap-3">
        <SectionHeading>Case</SectionHeading>
        <CaseSettings sim={sim} touch />
        <Button variant="text" size="touchSm" className="self-start" onClick={sim.reset}>
          Starter case
        </Button>
      </section>
      <p className="m-0 text-[13px] leading-5 text-ink-muted">{HONEST_LIMITS}</p>
    </MobileFrame>
  )
}
