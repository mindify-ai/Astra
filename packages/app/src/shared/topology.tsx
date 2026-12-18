// How a mission's agents are organised, in the composers: the six choices (Auto and the five topologies), each
// with a drawn glyph of its shape; the spec chips under the prompt; and the line that says who decides.

import {
  type AgentConnection,
  decideByRules,
  decisionFrom,
  decisionInput,
  type MissionSpec,
  parseMissionSpec,
  rosterOf,
  type Seat,
  type State,
  specSummary,
  type Topology,
  teamFor,
  topologies,
  topologyInfo,
  withSection,
} from '@astra/client'
import { cx, Spec } from '@astra/ui'
import { useMemo, useState } from 'react'
import { useCredit } from '../credit'
import { readStored, writeStored } from '../preferences'

/** What a composer offers: let Astra decide, or name the topology. */
export type Shape = Topology | 'auto'

export const shapes: Shape[] = ['auto', ...topologies]

export const shapeInfo: Record<Shape, { label: string; description: string }> = {
  auto: { label: 'Auto', description: 'Astra reads the goal and picks the shape when the mission starts' },
  ...topologyInfo,
}

/** "a pipeline", "a review loop": a topology inside a sentence. */
export const aTopology = (t: Topology) => `a ${topologyInfo[t].label.toLowerCase()}`

const NODE = 2.6

/**
 * A topology drawn small: dots for agents, lines for hand-offs. It takes the text colour, so it follows the
 * theme and the state of whatever holds it.
 */
export function TopologyGlyph({
  shape,
  className,
  width = 48,
}: {
  shape: Shape
  className?: string
  width?: number
}) {
  const dot = (x: number, y: number, key?: string) => <circle key={key} cx={x} cy={y} r={NODE} />
  const line = (x1: number, y1: number, x2: number, y2: number, key?: string, dashed = false) => (
    <line key={key} x1={x1} y1={y1} x2={x2} y2={y2} strokeDasharray={dashed ? '2 2.5' : undefined} />
  )
  let body: React.ReactNode
  switch (shape) {
    case 'auto':
      body = (
        <>
          {line(6, 12, 17, 12)}
          {[4, 12, 20].map((y) => line(31, 12, 42, y, `l${y}`, true))}
          <path d="M24 5 31 12 24 19 17 12Z" fill="none" />
          <circle cx={24} cy={12} r={1.4} />
          {dot(6, 12)}
          {[4, 12, 20].map((y) => dot(42, y, `d${y}`))}
        </>
      )
      break
    case 'solo':
      body = (
        <>
          <circle cx={24} cy={12} r={7} fill="none" />
          {dot(24, 12)}
        </>
      )
      break
    case 'pipeline':
      body = (
        <>
          {line(6, 12, 42, 12)}
          {[6, 18, 30, 42].map((x) => dot(x, 12, `d${x}`))}
        </>
      )
      break
    case 'swarm':
      body = (
        <>
          {[4, 12, 20].map((y) => line(6, 12, 24, y, `a${y}`))}
          {[4, 12, 20].map((y) => line(24, y, 42, 12, `b${y}`))}
          {dot(6, 12)}
          {[4, 12, 20].map((y) => dot(24, y, `d${y}`))}
          {dot(42, 12)}
        </>
      )
      break
    case 'race':
      body = (
        <>
          {[4, 12, 20].map((y) => line(6, y, 38, y, `l${y}`))}
          {line(42, 2, 42, 22, 'finish', true)}
          {[
            [30, 4],
            [38, 12],
            [22, 20],
          ].map(([x, y]) => dot(x as number, y as number, `d${y}`))}
        </>
      )
      break
    case 'loop':
      body = (
        <>
          <path d="M12 9.5C18 2 30 2 36 9.5" fill="none" />
          <path d="M36 14.5C30 22 18 22 12 14.5" fill="none" />
          <path d="M33 5.5 36.5 9.5 31.5 10" fill="none" />
          <path d="M15 18.5 11.5 14.5 16.5 14" fill="none" />
          {dot(12, 12)}
          {dot(36, 12)}
        </>
      )
      break
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 48 24"
      width={width}
      height={width / 2}
      fill="currentColor"
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cx('shrink-0', className)}
    >
      {body}
    </svg>
  )
}

/** The six choices as cards: a glyph and a name each. One radio group, so the arrow keys move through it. */
export function TopologyPicker({ value, onChange }: { value: Shape; onChange: (shape: Shape) => void }) {
  return (
    <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
      {shapes.map((shape) => {
        const checked = shape === value
        return (
          <label
            key={shape}
            title={shapeInfo[shape].description}
            className={cx(
              'flex min-h-20 cursor-pointer flex-col items-center justify-center gap-2 rounded-sm border bg-surface-raised px-2 py-3 text-center transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2',
              checked ? 'border-ink text-ink' : 'border-line text-ink-muted hover:text-ink',
            )}
          >
            <input
              type="radio"
              name="topology"
              className="sr-only"
              checked={checked}
              onChange={() => onChange(shape)}
            />
            <TopologyGlyph shape={shape} />
            <span className="text-kicker uppercase">{shapeInfo[shape].label}</span>
          </label>
        )
      })}
    </div>
  )
}

/** The six choices as a native select, for the quick composers. */
export function TopologySelect({
  value,
  onChange,
  className,
  short,
}: {
  value: Shape
  onChange: (shape: Shape) => void
  className?: string
  /** Where there is no room for more than a word, as in the phone composer. */
  short?: boolean
}) {
  return (
    <select
      aria-label="How the agents are organised"
      value={value}
      onChange={(e) => onChange(e.target.value as Shape)}
      className={className}
    >
      {shapes.map((shape) => (
        <option key={shape} value={shape}>
          {shape === 'auto' && !short ? 'Auto: Astra decides' : shapeInfo[shape].label}
        </option>
      ))}
    </select>
  )
}

export interface PromptPreview {
  /** The prompt without its spec sections. */
  goal: string
  spec: MissionSpec | null
  /** What the rules would pick, and how sure they are (whole percent). */
  topology: Topology
  confidence: number
  /** The team the runner node would seat for `shape` right now. */
  seats: Seat[]
  /** How many agents are connected and could take a role. */
  roster: number
}

/**
 * What a prompt comes to, worked out as it is typed with the rules a runner node falls back to: the spec found
 * in it, the likely topology, and the team that topology would get from the connected agents (or from `only`,
 * when every seat goes to one agent). Null until there is a goal.
 */
export function usePromptPreview(
  s: State,
  prompt: string,
  shape: Shape,
  only?: AgentConnection | null,
): PromptPreview | null {
  const roster = useMemo(() => (only ? [only] : rosterOf(s)), [s, only])
  return useMemo(() => {
    const { goal, spec } = parseMissionSpec(prompt)
    if (!goal.trim()) return null
    const answer = decideByRules(decisionInput(goal, spec, roster.length))
    const decision = decisionFrom(
      shape === 'auto' ? answer : { ...answer, topology: shape },
      'rules',
      new Date(0).toISOString(),
    )
    return {
      goal,
      spec,
      topology: answer.topology,
      confidence: answer.confidence,
      seats: teamFor(decision, roster),
      roster: roster.length,
    }
  }, [prompt, shape, roster])
}

/** One line under the choices: what the chosen shape is, or what Auto would likely pick for this prompt. */
export function TopologyHint({ shape, preview }: { shape: Shape; preview: PromptPreview | null }) {
  if (shape !== 'auto') return <p className="m-0 text-ink-muted">{shapeInfo[shape].description}.</p>
  if (!preview) return <p className="m-0 text-ink-muted">{shapeInfo.auto.description}.</p>
  return (
    <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-muted" aria-live="polite">
      <TopologyGlyph shape={preview.topology} width={32} className="text-ink" />
      <span>
        Looks like <b className="font-medium text-ink">{aTopology(preview.topology)}</b>. Decided when the
        mission starts.
      </span>
    </p>
  )
}

/**
 * Chips under the prompt that add a "Done when" or "Constraints" section to it, and what Astra has understood
 * of the spec so far. The spec stays plain text in the prompt: nothing else to fill in.
 */
export function SpecChips({
  prompt,
  onChange,
  focus,
}: {
  prompt: string
  onChange: (prompt: string) => void
  /** Puts the caret back in the prompt, at its end. */
  focus?: () => void
}) {
  const summary = specSummary(parseMissionSpec(prompt).spec)
  const chip =
    'h-7 cursor-pointer rounded-full border border-line bg-transparent px-3 text-kicker uppercase text-ink-muted hover:border-ink hover:text-ink'
  const add = (section: 'doneWhen' | 'constraints') => {
    onChange(withSection(prompt, section))
    focus?.()
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={chip} onClick={() => add('doneWhen')}>
        + Done when
      </button>
      <button type="button" className={chip} onClick={() => add('constraints')}>
        + Constraint
      </button>
      <Spec aria-live="polite">{summary ? `Spec: ${summary}` : 'Optional: say when it is done'}</Spec>
    </div>
  )
}

const DECIDER_KEY = 'astra.decider'

/**
 * Who decides an Auto topology on this device. The decision model runs on Astra Cloud, so the prompt leaves this
 * computer: it is used only where the sync server offers it and the person has not turned it off here.
 */
export function useDecider(): {
  /** What `createMission` is told. */
  decide: 'jev' | 'rules'
  /** The sync server offers the decision model. */
  offered: boolean
  /** The person lets it be used on this device. */
  cloud: boolean
  setCloud: (cloud: boolean) => void
} {
  const { decisions: offered } = useCredit()
  const [cloud, setCloudState] = useState(() => readStored(DECIDER_KEY) !== 'local')
  const setCloud = (next: boolean) => {
    setCloudState(next)
    writeStored(DECIDER_KEY, next ? 'cloud' : 'local')
  }
  return { decide: offered && cloud ? 'jev' : 'rules', offered, cloud, setCloud }
}

/**
 * Says who decides an Auto topology, and lets the person keep the prompt on this computer. With every seat on
 * one agent the rules decide, on this computer.
 */
export function DeciderLine({
  decider,
  onlyAgent,
}: {
  decider: ReturnType<typeof useDecider>
  /** The agent every seat goes to, when there is one. */
  onlyAgent?: string | null
}) {
  const link = 'cursor-pointer border-0 bg-transparent p-0 text-ink underline underline-offset-2'
  if (onlyAgent)
    return (
      <p className="m-0 text-ink-muted">
        Decided on this computer, by Astra's rules, while every seat runs on {onlyAgent}.
      </p>
    )
  if (!decider.offered)
    return <p className="m-0 text-ink-muted">Decided on this computer, by Astra's rules.</p>
  return decider.cloud ? (
    <p className="m-0 text-ink-muted">
      Decided by Jev on Astra Cloud: the prompt is sent to the decision model.{' '}
      <button type="button" className={link} onClick={() => decider.setCloud(false)}>
        Decide on this computer
      </button>
    </p>
  ) : (
    <p className="m-0 text-ink-muted">
      Decided on this computer, by Astra's rules.{' '}
      <button type="button" className={link} onClick={() => decider.setCloud(true)}>
        Use Jev on Astra Cloud
      </button>
    </p>
  )
}
