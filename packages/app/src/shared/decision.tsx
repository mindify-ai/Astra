// A mission's topology decision, as people see it: who decided and how sure, the odds of all five shapes, the
// signals that sized the team, and, while the decision waits for a person, the buttons that make it.

import {
  type Decision,
  decidedByLabel,
  decisionOf,
  type Id,
  type Mission,
  setTopology,
  specSummary,
  type Topology,
  type TopologyOdds,
  topologies,
  topologyInfo,
  topologyOf,
} from '@astra/client'
import { Button, cx, Dot, Eyebrow, Meter, Spec, Status } from '@astra/ui'
import { useState } from 'react'
import { useAstraState, useClient } from '../context'
import { canSteer, hhmm, missionAgents, personName } from '../select'
import { TopologyGlyph } from './topology'

/** Every topology with its odds, most likely first; a decision with no odds (a person's) lists none. */
export function oddsOf(decision: Decision | null): TopologyOdds[] {
  if (!decision || decision.probabilities.length === 0) return []
  const known = new Map(decision.probabilities.map((o) => [o.topology, o.p]))
  return topologies
    .map((topology) => ({ topology, p: known.get(topology) ?? 0 }))
    .sort((a, b) => b.p - a.p || topologies.indexOf(a.topology) - topologies.indexOf(b.topology))
}

/** What a mission's shape is called right now: its topology, or where the decision stands. */
export function shapeTitle(mission: Mission, agents: number): string {
  const decision = decisionOf(mission)
  if (decision?.state === 'pending') return 'Deciding'
  if (decision?.state === 'review') return 'Choose how to run this'
  return topologyInfo[topologyOf(mission, agents)].label
}

/** The same, for a screen that has the state and not the count of agents. */
export function shapeLabel(s: ReturnType<typeof useAstraState>, mission: Mission): string {
  return shapeTitle(mission, missionAgents(s, mission.id).length)
}

/** "Jev · 82%", "Rules · 61%", "Chosen by Mark", or nothing for a mission from before decisions. */
export function decidedBy(s: ReturnType<typeof useAstraState>, decision: Decision | null): string {
  if (!decision) return ''
  if (decision.state === 'pending') return decision.source === 'jev' ? 'Asking Jev' : 'Reading the goal'
  if (decision.source === 'person' && decision.decidedBy)
    return `Chosen by ${decision.decidedBy === s.me ? 'you' : personName(s, decision.decidedBy)}`
  return decidedByLabel(decision)
}

/** Sends `setTopology`, and remembers what the node said when it refused. */
export function useChooseTopology(missionId: Id) {
  const client = useClient()
  const s = useAstraState()
  const [busy, setBusy] = useState<Topology | null>(null)
  const [error, setError] = useState<string | null>(null)
  const allowed = canSteer(s, s.me, missionId)
  const choose = async (topology: Topology) => {
    setBusy(topology)
    setError(null)
    const outcome = await setTopology(client, missionId, topology)
    setBusy(null)
    if (outcome && !outcome.ok) setError(outcome.error ?? 'The runner node refused.')
    else if (!outcome) setError('The runner node did not answer. It may be offline.')
  }
  return { choose, busy, error, allowed }
}

/**
 * The odds of the five shapes as bars. While the decision is pending the bars shimmer empty; while it waits for
 * a person each row is a button that runs the mission in that shape.
 */
export function OddsList({
  mission,
  dense,
}: {
  mission: Mission
  /** Fewer words per row, for the phone and the thread. */
  dense?: boolean
}) {
  const decision = decisionOf(mission)
  const { choose, busy, error, allowed } = useChooseTopology(mission.id)
  if (!decision) return null
  const pending = decision.state === 'pending'
  const review = decision.state === 'review'
  const rows = pending ? topologies.map((topology) => ({ topology, p: 0 })) : oddsOf(decision)
  if (rows.length === 0) return null
  return (
    <div className="flex flex-col gap-2">
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Odds of each shape">
        {rows.map(({ topology, p }, i) => {
          const picked = !pending && decision.topology === topology
          return (
            <li key={topology} className="flex items-center gap-3">
              <TopologyGlyph shape={topology} width={32} className={picked ? 'text-ink' : 'text-ink-muted'} />
              <div className="flex min-w-0 grow flex-col gap-1">
                <div className="flex items-baseline justify-between gap-2">
                  <span className={cx('truncate', picked ? 'font-medium text-ink' : 'text-ink-muted')}>
                    {topologyInfo[topology].label}
                  </span>
                  <Spec>{pending ? '··' : `${p}%`}</Spec>
                </div>
                {pending ? (
                  <div
                    className="astra-pulse h-1 w-full bg-line"
                    style={{ animationDelay: `${i * 160}ms` }}
                    aria-hidden="true"
                  />
                ) : (
                  <div
                    className="astra-grow"
                    style={{ animationDelay: `${i * 70}ms` }}
                    title={dense ? undefined : topologyInfo[topology].description}
                  >
                    <Meter
                      value={p}
                      max={100}
                      label={`${topologyInfo[topology].label} odds`}
                      valueText={`${p} percent`}
                      tone={picked && !review ? 'working' : undefined}
                    />
                  </div>
                )}
              </div>
              {review ? (
                <Button
                  variant={i === 0 ? 'primary' : 'outline'}
                  size="sm"
                  disabled={!allowed || busy !== null}
                  aria-label={`Run as ${topologyInfo[topology].label}`}
                  onClick={() => void choose(topology)}
                >
                  {busy === topology ? 'Starting' : 'Run'}
                </Button>
              ) : null}
            </li>
          )
        })}
      </ul>
      {review && !allowed ? <Spec>Only people who can steer this mission choose.</Spec> : null}
      {error ? (
        <p role="alert" className="m-0 text-danger">
          {error}
        </p>
      ) : null}
    </div>
  )
}

const signalWord = (value: number, words: [string, string, string]) =>
  value < 34 ? words[0] : value < 67 ? words[1] : words[2]

/** The three signals that sized the team, each as a word and a bar. */
export function SignalList({ decision }: { decision: Decision }) {
  const rows: { label: string; value: number | null; words: [string, string, string] }[] = [
    { label: 'Size', value: decision.size, words: ['Small', 'Medium', 'Large'] },
    { label: 'Risk', value: decision.risk, words: ['Low', 'Some', 'High'] },
    { label: 'Tests', value: decision.needsTests, words: ['Not needed', 'Worth having', 'Needed'] },
  ]
  if (rows.every((r) => r.value === null)) return null
  return (
    <dl className="m-0 grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2">
      {rows.map((r) =>
        r.value === null ? null : (
          <div key={r.label} className="contents">
            <dt className="text-kicker uppercase text-ink-muted">{r.label}</dt>
            <dd className="m-0">
              <Meter value={r.value} max={100} label={r.label} valueText={signalWord(r.value, r.words)} />
            </dd>
            <dd className="m-0 text-right text-[13px]">{signalWord(r.value, r.words)}</dd>
          </div>
        ),
      )}
    </dl>
  )
}

/** The mission's spec as a checklist: what must be true when it is done, and what must hold throughout. */
export function SpecList({ mission }: { mission: Mission }) {
  const spec = mission.spec
  if (!spec || (spec.doneWhen.length === 0 && spec.constraints.length === 0)) return null
  // Checked off once the work is merged: until then they are what the reviewer checks.
  const met = mission.status === 'merged'
  return (
    <div className="flex flex-col gap-4">
      {spec.doneWhen.length > 0 ? (
        <div className="flex flex-col gap-2">
          <Eyebrow>Done when</Eyebrow>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {spec.doneWhen.map((line) => (
              <li key={line} className="flex items-start gap-2">
                <span
                  aria-hidden="true"
                  className={cx(
                    'mt-1 flex size-3.5 shrink-0 items-center justify-center rounded-sm border text-[10px] leading-none',
                    met ? 'border-success text-success' : 'border-line-strong text-transparent',
                  )}
                >
                  ✓
                </span>
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {spec.constraints.length > 0 ? (
        <div className="flex flex-col gap-2">
          <Eyebrow>Constraints</Eyebrow>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {spec.constraints.map((line) => (
              <li key={line} className="flex items-start gap-2">
                <span aria-hidden="true" className="mt-2 h-px w-3.5 shrink-0 bg-line-strong" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/** The decision in full, for the map's side panel. */
export function DecisionPanel({ mission }: { mission: Mission }) {
  const s = useAstraState()
  const decision = decisionOf(mission)
  const agents = missionAgents(s, mission.id)
  const shape = decision?.state === 'decided' || !decision ? topologyOf(mission, agents.length) : null
  const review = decision?.state === 'review'
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <Eyebrow>How this runs</Eyebrow>
        <h2 className="m-0 flex items-center gap-3 text-title">
          {shape ? <TopologyGlyph shape={shape} /> : null}
          {shapeTitle(mission, agents.length)}
        </h2>
        {decision ? (
          <Status tone={review ? 'needsYou' : decision.state === 'pending' ? 'working' : 'success'}>
            {review ? `Jev was not sure (${decision.confidence ?? 0}%)` : decidedBy(s, decision)}
          </Status>
        ) : (
          <Spec>Team set by hand</Spec>
        )}
        <p className="m-0 text-ink-muted">
          {review
            ? 'Pick a shape. Astra seats the team from your connected agents and starts.'
            : shape
              ? `${topologyInfo[shape].description}.`
              : 'Astra is reading the goal to pick a shape.'}
        </p>
      </div>
      <OddsList mission={mission} />
      {decision && decision.state !== 'pending' ? <SignalList decision={decision} /> : null}
      <SpecList mission={mission} />
      {decision?.model || decision?.decidedAt ? (
        <Spec>
          {[decision.model, decision.decidedAt ? `decided ${hhmm(decision.decidedAt)}` : '']
            .filter(Boolean)
            .join(' · ')}
        </Spec>
      ) : null}
    </div>
  )
}

/**
 * The decision in a strip above a thread: one line once it is made, and the choices while it waits for a
 * person, so a mission can be unblocked from the thread on a phone as well as from the map.
 */
export function DecisionBanner({
  missionId,
  mobile,
  flush,
}: {
  missionId: Id
  mobile?: boolean
  /** Inside something that has its own margins. */
  flush?: boolean
}) {
  const s = useAstraState()
  const mission = s.missions[missionId]
  const decision = decisionOf(mission)
  if (!mission || !decision) return null
  const agents = missionAgents(s, missionId)
  const pad = flush ? 'px-0' : mobile ? 'px-4' : 'px-8'
  if (decision.state === 'decided') {
    const shape = topologyOf(mission, agents.length)
    return (
      <section
        className={cx('flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle py-2', pad)}
        aria-label="How this mission runs"
      >
        <TopologyGlyph shape={shape} width={32} />
        <span className="text-kicker uppercase">{topologyInfo[shape].label}</span>
        <Spec>{decidedBy(s, decision)}</Spec>
        {mission.spec ? <Spec>{specSummary(mission.spec)}</Spec> : null}
      </section>
    )
  }
  const review = decision.state === 'review'
  return (
    <section
      aria-label="How this mission runs"
      className={cx(
        'flex flex-col gap-3 border-b py-4',
        pad,
        review ? 'border-warning bg-surface-alt' : 'border-line bg-surface-alt',
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Dot tone={review ? 'needsYou' : 'working'} className="astra-pulse" />
        <b className="font-semibold">{shapeTitle(mission, agents.length)}</b>
        <span className="text-ink-muted">
          {review
            ? `Jev was not sure (${decision.confidence ?? 0}%). Pick a shape and the mission starts.`
            : decidedBy(s, decision)}
        </span>
      </div>
      <div className={mobile ? '' : 'max-w-[560px]'}>
        <OddsList mission={mission} dense />
      </div>
    </section>
  )
}
