/**
 * The topology decision's pure parts: the rules scorer (the runner node's fallback, and the preview shown while
 * a prompt is typed) and the team builder that turns a topology into roles on connected agents.
 *
 * `crates/astra-protocol/src/decision.rs` is the same code in Rust; `fixtures/decision-conformance.json` pins
 * both. Everything is integer arithmetic on ASCII-lowercased text, so the two cannot drift.
 */
import type {
  Decision,
  DecisionSource,
  Id,
  Mission,
  MissionMode,
  MissionSpec,
  Role,
  Topology,
  TopologyOdds,
} from './types'

/** Every topology, in the order clients offer them. */
export const topologies: Topology[] = ['solo', 'pipeline', 'swarm', 'race', 'loop']

/** What each topology is, for people. */
export const topologyInfo: Record<Topology, { label: string; description: string }> = {
  solo: { label: 'Solo', description: 'One agent does the whole thing' },
  pipeline: { label: 'Pipeline', description: 'Plan, build, test and review, one after another' },
  swarm: {
    label: 'Swarm',
    description: 'A planner slices the work; builders take a slice each, in parallel',
  },
  race: { label: 'Race', description: 'Builders attempt the same goal; you merge the best one' },
  loop: { label: 'Review loop', description: 'A builder and a reviewer go rounds until it passes' },
}

/** The mode a mission of this shape carries, for clients from before topologies. */
export const modeOf = (topology: Topology): MissionMode => (topology === 'race' ? 'race' : 'split')

/** Builders work on branches of their own rather than in the mission's worktree. */
export const parallelBuilders = (topology: Topology) => topology === 'swarm' || topology === 'race'

/**
 * The shape a mission runs in: its topology, else what its mode and the number of its enabled agents say (a
 * mission from before topologies).
 */
export function topologyOf(mission: Pick<Mission, 'topology' | 'mode'>, enabledAgents: number): Topology {
  if (mission.topology) return mission.topology
  if (mission.mode === 'race') return 'race'
  return enabledAgents <= 1 ? 'solo' : 'pipeline'
}

/** A mission's decision; missions put before decisions existed have none. */
export const decisionOf = (mission: Pick<Mission, 'decision'> | undefined): Decision | null =>
  mission?.decision ?? null

export interface DecisionInput {
  goal: string
  doneWhen: string[]
  constraints: string[]
  /** How many agents are connected and could take a role. */
  agents: number
}

export const decisionInput = (goal: string, spec: MissionSpec | null, agents: number): DecisionInput => ({
  goal,
  doneWhen: spec?.doneWhen ?? [],
  constraints: spec?.constraints ?? [],
  agents,
})

/** What a decider answers. Whole percent. */
export interface DecisionAnswer {
  topology: Topology
  confidence: number
  /** Every topology, most likely first. */
  probabilities: TopologyOdds[]
  size: number
  risk: number
  needsTests: number
  /** The model that answered; null for the rules. */
  model: string | null
}

/** A decision model's answer under this confidence is not acted on: a person picks (`state: review`). */
export const REVIEW_BELOW = 50

const PREFERENCE: Topology[] = ['pipeline', 'solo', 'loop', 'swarm', 'race']

const SMALL = ['typo', 'rename', 'one-line', 'one line', 'tiny', 'bump ', 'comment']
const LARGE = ['refactor', 'migrate', 'migration', 'rewrite', 'across', 'entire', 'overhaul', 'redesign']
const RISKY = [
  'auth',
  'login',
  'password',
  'payment',
  'billing',
  'security',
  'encrypt',
  'secret',
  'token',
  'migration',
  'database',
  'schema',
  'delete',
  'production',
  'public api',
  'permission',
]
const KEEP = ['unchanged', 'backward', 'compatible', 'must not', 'do not break', 'without breaking']
const TESTS = ['test', 'coverage', 'regression', 'bug', 'fix', 'failing', 'flaky']
const MANY = [
  'each ',
  'every ',
  'all the ',
  'both ',
  'multiple',
  'several',
  'endpoints',
  'modules',
  'services',
  'pages',
  'components',
]
const EXPLORE = [
  'compare',
  'alternative',
  'approaches',
  'best way',
  'prototype',
  'experiment',
  'explore',
  'fastest',
  'optimi',
]
const QUALITY = ['polish', 'refine', 'iterate', 'until ', 'carefully', 'robust', 'strict', 'harden', 'audit']

const asciiLower = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase())
const any = (text: string, words: string[]) => words.some((w) => text.includes(w))
const clamp = (n: number) => Math.min(100, Math.max(0, n))

/** `text` without the spaces, tabs and carriage returns at its ends: the same characters the Rust scorer trims. */
function trimBlank(text: string): string {
  let from = 0
  let to = text.length
  while (from < to && ' \t\r'.includes(text.charAt(from))) from += 1
  while (to > from && ' \t\r'.includes(text.charAt(to - 1))) to -= 1
  return text.slice(from, to)
}

/** Lines of the goal that are list items: `- x`, `* x`, `1. x`, `2) x`. */
function listItems(goal: string): number {
  let n = 0
  for (const raw of goal.split('\n')) {
    const line = trimBlank(raw)
    if (line.startsWith('- ') || line.startsWith('* ') || /^[0-9]{1,2}[.)] /.test(line)) n += 1
  }
  return n
}

/** The three signals the rules read from a prompt: how much work, how risky, how much it needs tests. */
export function signals(input: DecisionInput): { size: number; risk: number; needsTests: number } {
  const text = asciiLower(input.goal)
  const words = text.split(/[ \t\n\f\r]+/).filter(Boolean).length
  const done = input.doneWhen.length
  const constraints = input.constraints.length

  let size = words <= 12 ? 10 : words <= 40 ? 35 : words <= 120 ? 60 : 80
  if (any(text, LARGE)) size = Math.max(size + 15, 60)
  size += Math.min(done * 5, 15)
  if (any(text, SMALL)) size = Math.min(size, 15)
  size = clamp(size)

  let risk = 20
  if (any(text, RISKY)) risk += 30
  if (constraints > 0) risk += 10
  if (constraints >= 3) risk += 10
  if (any(text, KEEP)) risk += 15
  risk = clamp(risk)

  let tests = 30
  if (any(text, TESTS)) tests += 40
  if (done > 0) tests += 15
  if (risk >= 50) tests += 10
  return { size, risk, needsTests: clamp(tests) }
}

/** Whole percents that add up to 100, by largest remainder, most likely first. `scores` are weights of any scale. */
export function oddsFromScores(scores: [Topology, number][]): TopologyOdds[] {
  const total = Math.max(
    1,
    scores.reduce((sum, [, s]) => sum + s, 0),
  )
  const rows = scores.map(([topology, s]) => ({
    topology,
    p: Math.trunc((s * 100) / total),
    rest: (s * 100) % total,
  }))
  let left = 100 - rows.reduce((sum, r) => sum + r.p, 0)
  const rank = (t: Topology) => PREFERENCE.indexOf(t)
  const byRemainder = [...rows].sort((a, b) => b.rest - a.rest || rank(a.topology) - rank(b.topology))
  for (const row of byRemainder) {
    if (left <= 0) break
    row.p += 1
    left -= 1
  }
  return rows
    .sort((a, b) => b.p - a.p || rank(a.topology) - rank(b.topology))
    .map(({ topology, p }) => ({ topology, p: clamp(p) }))
}

/**
 * The rules: a deterministic scorer over the prompt. The fallback when no decision model can be asked, and the
 * preview shown while a prompt is typed.
 */
export function decideByRules(input: DecisionInput): DecisionAnswer {
  const text = asciiLower(input.goal)
  const { size, risk, needsTests } = signals(input)
  const parts = listItems(input.goal)

  let solo = 10
  if (size <= 20) solo += 60
  else if (size <= 40) solo += 15
  if (parts >= 2) solo -= 20
  if (risk >= 50) solo -= 30

  let pipeline = 30
  if (size >= 30 && size <= 75) pipeline += 25
  if (size > 75) pipeline += 10
  if (needsTests >= 60) pipeline += 10

  let swarm = 5
  if (parts >= 2) swarm += 20 + Math.min(parts, 4) * 10
  if (any(text, MANY)) swarm += 20
  if (size >= 60) swarm += 15

  let race = 5
  if (any(text, EXPLORE)) race += 110

  let looped = 5
  if (any(text, QUALITY)) looped += 40
  if (risk >= 70) looped += 30
  if (size <= 25 && risk >= 50) looped += 20

  const probabilities = oddsFromScores([
    ['solo', Math.max(solo, 0)],
    ['pipeline', pipeline],
    ['swarm', swarm],
    ['race', race],
    ['loop', looped],
  ])
  const top = probabilities[0] as TopologyOdds
  return { topology: top.topology, confidence: top.p, probabilities, size, risk, needsTests, model: null }
}

/** A decision the client leaves to the runner node. */
export const pendingDecision = (source: Exclude<DecisionSource, 'person'>): Decision => ({
  state: 'pending',
  source,
  topology: null,
  confidence: null,
  probabilities: [],
  size: null,
  risk: null,
  needsTests: null,
  model: null,
  decidedBy: null,
  decidedAt: null,
})

/**
 * The decision a runner node records for an answer. A model's answer it is not sure of waits for a person; the
 * rules never ask.
 */
export function decisionFrom(answer: DecisionAnswer, source: DecisionSource, at: string): Decision {
  const review = source === 'jev' && answer.confidence < REVIEW_BELOW
  return {
    state: review ? 'review' : 'decided',
    source,
    topology: answer.topology,
    confidence: answer.confidence,
    probabilities: answer.probabilities,
    size: answer.size,
    risk: answer.risk,
    needsTests: answer.needsTests,
    model: answer.model,
    decidedBy: null,
    decidedAt: review ? null : at,
  }
}

/**
 * The decision recorded when a person names the topology. The signals of `before` (a model's, in review) are
 * kept so the team is sized the same way; without them the rules' are used.
 */
export function decisionByPerson(
  topology: Topology,
  before: Decision | null,
  input: DecisionInput,
  person: Id,
  at: string,
): Decision {
  const own = signals(input)
  return {
    state: 'decided',
    source: 'person',
    topology,
    confidence: null,
    probabilities: before?.probabilities ?? [],
    size: before?.size ?? own.size,
    risk: before?.risk ?? own.risk,
    needsTests: before?.needsTests ?? own.needsTests,
    model: before?.model ?? null,
    decidedBy: person,
    decidedAt: at,
  }
}

/** The roles a topology needs, in the order they run, sized by the decision's signals. */
export function rolesFor(
  topology: Topology,
  size: number,
  risk: number,
  needsTests: number,
  agents: number,
): Role[] {
  switch (topology) {
    case 'solo':
      return ['builder']
    case 'pipeline': {
      const roles: Role[] = []
      if (size >= 30) roles.push('planner')
      roles.push('builder')
      if (needsTests >= 50) roles.push('tester')
      if (risk >= 40 || size >= 50 || roles.length === 1) roles.push('reviewer')
      return roles
    }
    case 'swarm': {
      const roles: Role[] = ['planner', 'builder', 'builder']
      if (size >= 75) roles.push('builder')
      if (needsTests >= 70) roles.push('tester')
      roles.push('reviewer')
      return roles
    }
    case 'race': {
      // One agent is kept for the review where there are enough: with three connected, two race.
      const builders = Math.min(3, Math.max(2, agents - 1))
      return [...Array.from({ length: builders }, (): Role => 'builder'), 'reviewer']
    }
    case 'loop':
      return ['builder', 'reviewer']
  }
}

/** A connected agent that can take a role. */
export interface RosterAgent {
  id: Id
  name: string
}

/** One seat of a team. */
export interface Seat {
  role: Role
  agentId: Id
}

const PREFERRED: Record<string, Role> = {
  'Astra Agent': 'planner',
  'Claude Code': 'planner',
  Codex: 'builder',
  LangGraph: 'tester',
  'Gemini CLI': 'reviewer',
}

/** The role an agent is best known for, by its catalog name. */
export const preferredRole = (name: string): Role | null =>
  Object.hasOwn(PREFERRED, name) ? (PREFERRED[name] as Role) : null

/**
 * Seats `roles` on the roster, and answers in the order of `roles`. A builder's seat goes first to an agent that
 * builds nothing yet, so parallel builders land on different agents. After that each seat goes to whoever holds
 * the fewest seats so far; among those, an agent known for the role first, and last an agent known for a role
 * that is still to be seated. Builders are seated after the other roles. One agent may hold several seats, so
 * any topology runs on a single connected agent. The roster is taken in id order.
 */
export function seat(roles: Role[], roster: RosterAgent[]): Seat[] {
  const sorted = [...roster].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  if (sorted.length === 0) return []
  const indices = roles.map((_, i) => i)
  const order = [
    ...indices.filter((i) => roles[i] !== 'builder'),
    ...indices.filter((i) => roles[i] === 'builder'),
  ]
  const held = sorted.map(() => 0)
  const builds = sorted.map(() => 0)
  const picked: number[] = roles.map(() => 0)
  order.forEach((idx, n) => {
    const role = roles[idx] as Role
    const later = order.slice(n + 1).map((i) => roles[i] as Role)
    const cost = (i: number): [number, number, number] => {
      const likes = preferredRole((sorted[i] as RosterAgent).name)
      const fit = likes === role ? 0 : likes !== null && later.includes(likes) ? 2 : 1
      const building = role === 'builder' ? (builds[i] as number) : 0
      return [building, held[i] as number, fit]
    }
    let best = 0
    for (let i = 1; i < sorted.length; i++) {
      const a = cost(i)
      const b = cost(best)
      // The first difference decides; a tie keeps the agent that comes first by id.
      const at = a.findIndex((v, k) => v !== b[k])
      if (at >= 0 && (a[at] as number) < (b[at] as number)) best = i
    }
    held[best] = (held[best] as number) + 1
    if (role === 'builder') builds[best] = (builds[best] as number) + 1
    picked[idx] = best
  })
  return roles.map((role, i) => ({ role, agentId: (sorted[picked[i] as number] as RosterAgent).id }))
}

/** The team for a decided decision: its roles, seated on the roster. */
export function teamFor(decision: Decision, roster: RosterAgent[]): Seat[] {
  if (!decision.topology) return []
  return seat(
    rolesFor(
      decision.topology,
      decision.size ?? 40,
      decision.risk ?? 30,
      decision.needsTests ?? 40,
      roster.length,
    ),
    roster,
  )
}

/** "JEV · 82%", "RULES · 61%" or "YOU": who decided, and how sure. */
export function decidedByLabel(decision: Decision): string {
  const who = decision.source === 'jev' ? 'Jev' : decision.source === 'rules' ? 'Rules' : 'Chosen by hand'
  return decision.confidence === null || decision.source === 'person'
    ? who
    : `${who} · ${decision.confidence}%`
}
