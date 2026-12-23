import { rosterOf } from './actions'
import {
  type DecisionAnswer,
  type DecisionInput,
  decideByRules,
  decisionByPerson,
  decisionFrom,
  decisionInput,
  modeOf,
  teamFor,
  topologyOf,
} from './decision'
import { ulid } from './hlc'
import { COMMANDER, demoCommanderAnswer, MISSION_CONTROL } from './missionControl'
import { mayDecide, mayManage, maySteer } from './policy'
import { type SeedFile, Store, stateFromSeed } from './store'
import type {
  Command,
  Decision,
  Entity,
  Id,
  LogLine,
  Message,
  Mission,
  MissionAgent,
  Op,
  OpBody,
  RaceResult,
  State,
  Task,
  Topology,
  WorkMode,
} from './types'
import { replyIn, workModeOf } from './workMode'

export interface MockOptions {
  seed: SeedFile
  /** Delay before the simulated node reacts, in ms. 0 makes tests synchronous-ish. */
  latency?: number
  nodeId?: string
  /**
   * Stands in for the relay's decision model when a mission asks for it. Null, or leaving it out, is a relay
   * that does not offer one: the node decides by its rules, as a runner node does.
   */
  decisionModel?: (input: DecisionInput) => DecisionAnswer | null
}

/** The id of the task that asks a person to choose a mission's topology (the runtime's `topology_task_id`). */
export const topologyTaskId = (missionId: Id) => `t-${missionId}-topology`

/** How many times a review loop's builder is sent back (the runtime's `LOOP_ROUNDS`). */
export const LOOP_ROUNDS = 3

const NO_ROSTER =
  'no agent is connected on this computer. Connect one in Agents, then start the mission again'

const roleWord = {
  planner: 'Planner',
  builder: 'Builder',
  tester: 'Tester',
  reviewer: 'Reviewer',
  writer: 'Writer',
} as const

/** Who answers a side question nobody was addressed in: the planner first, as the runner node picks. */
const sideRoleOrder: MissionAgent['role'][] = ['planner', 'builder', 'tester', 'writer', 'reviewer']

/** The demo node's side-chat reply: what each agent is doing right now, read from the mission's state. */
function sideAnswer(s: State, missionId: Id): string {
  const mission = s.missions[missionId]
  const lines = Object.values(s.missionAgents)
    .filter((m) => m.missionId === missionId && m.enabled)
    .map((m) => {
      const now = m.latest[m.latest.length - 1]
      const doing = now ? `last ${now.verb} \`${now.target}\`` : (m.statusDetail ?? 'nothing yet')
      return `- **${roleWord[m.role]}** is ${m.status}: ${doing}`
    })
  return [
    `This is a side answer, so the main thread and the agents carry on undisturbed. ${mission ? `"${mission.title}" is ${mission.status}.` : ''}`,
    ...lines,
    '',
    '_The demo node answers from the mission state; a runner node asks the agent itself, with the thread as context._',
  ].join('\n')
}

/**
 * In-browser client for the web demo, tests and design review. It plays the part of a runner
 * node: command ops get the same follow-up ops a real node would write (PROTOCOL.md "Who writes what").
 */
export class MockClient extends Store {
  readonly kind = 'mock' as const
  readonly ready: Promise<void>
  private readonly latency: number
  private readonly decisionModel: MockOptions['decisionModel']
  private timers = new Set<ReturnType<typeof setTimeout>>()

  constructor(opts: MockOptions) {
    super(opts.nodeId ?? 'n-browser')
    this.latency = opts.latency ?? 500
    this.decisionModel = opts.decisionModel
    this.load(stateFromSeed(opts.seed))
    this.ready = Promise.resolve()
  }

  /** Simulates going offline/online (for the offline badge and tests). */
  setOnline(online: boolean) {
    this.setConnectivity({ online, relay: online ? 'connected' : 'disconnected' })
  }

  dispose() {
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
  }

  protected async send(ops: Op[]): Promise<void> {
    for (const op of ops) {
      if (op.body.type === 'command') this.handle(op, op.body.node, op.body.command)
    }
  }

  // ── simulated node ───────────────────────────────────────────────────────

  private later(fn: () => void, factor = 1) {
    if (this.latency === 0) return fn()
    const t = setTimeout(() => {
      this.timers.delete(t)
      fn()
    }, this.latency * factor)
    this.timers.add(t)
  }

  private node(node: Id, bodies: OpBody[]) {
    this.receive(this.stamp(bodies, node))
  }

  private ok(node: Id, op: Op, error: string | null = null) {
    this.node(node, [{ type: 'commandResult', commandOp: op.id, ok: error === null, error }])
  }

  private agentMessage(ma: MissionAgent, body: string, extra: Partial<Message> = {}): OpBody {
    return {
      type: 'put',
      entity: {
        kind: 'message',
        id: `msg-${ulid().toLowerCase()}`,
        missionId: ma.missionId,
        author: { type: 'agent', missionAgentId: ma.id },
        steering: null,
        to: null,
        body,
        plan: [],
        log: [],
        approvalId: null,
        side: null,
        at: new Date().toISOString(),
        ...extra,
      },
    }
  }

  private patch(kind: Entity['kind'], id: Id, fields: Record<string, unknown>): OpBody {
    return { type: 'patch', entityKind: kind, id, fields }
  }

  private agentsOf(s: State, missionId: Id) {
    return Object.values(s.missionAgents).filter((m) => m.missionId === missionId && m.enabled)
  }

  private handle(op: Op, node: Id, cmd: Command) {
    this.later(() => {
      const s = this.state
      switch (cmd.type) {
        case 'approve':
        case 'deny': {
          const a = s.approvals[cmd.approvalId]
          if (a?.state !== 'pending') return this.ok(node, op, 'approval is not pending')
          if (!mayDecide(s, a.missionId, op.actor, a.missionAgentId))
            return this.ok(node, op, 'not allowed to approve')
          const allow = cmd.type === 'approve'
          const ma = s.missionAgents[a.missionAgentId]
          const task = Object.values(s.tasks).find((t) => t.approvalId === a.id)
          const bodies: OpBody[] = [
            this.patch('approval', a.id, {
              state: allow ? 'approved' : 'denied',
              decidedBy: op.actor,
              decidedAt: new Date().toISOString(),
            }),
            this.patch('missionAgent', a.missionAgentId, { status: allow ? 'working' : 'idle' }),
          ]
          // Same as the runtime: approving resumes the linked task; denying closes it with a note.
          if (task)
            bodies.push(
              this.patch(
                'task',
                task.id,
                allow ? { column: 'working' } : { column: 'done', note: `Denied by ${op.actor}` },
              ),
            )
          if (allow && ma) {
            const log: LogLine[] = a.command ? [{ verb: 'run', target: a.command }] : []
            bodies.push(
              this.agentMessage(ma, 'Approved. Running it now, then the integration tests.', { log }),
            )
            bodies.push(this.patch('missionAgent', ma.id, { latest: log }))
          } else if (ma) {
            bodies.push(this.agentMessage(ma, 'Denied. I will skip that step and wait for directions.'))
          }
          this.node(node, bodies)
          this.refreshMissionStatus(node, a.missionId)
          return this.ok(node, op)
        }
        case 'sendMessage': {
          if (cmd.missionId === MISSION_CONTROL) return this.commander(op, node, cmd)
          if (!maySteer(s, cmd.missionId, op.actor)) return this.ok(node, op, 'not allowed to steer')
          if (cmd.side === '') return this.ok(node, op, 'empty side thread id')
          if (cmd.side) {
            // A side question: never delivered to the running agents and never takes steering; one reply in
            // the same side thread, answered from what the mission shows.
            const rankOf = (r: MissionAgent['role']) => sideRoleOrder.indexOf(r)
            const agents = this.agentsOf(s, cmd.missionId)
              .filter((m) => m.enabled)
              .sort((a, b) => rankOf(a.role) - rankOf(b.role))
            const target = cmd.to ? s.missionAgents[cmd.to] : agents[0]
            if (cmd.to && (!target || target.missionId !== cmd.missionId)) {
              return this.ok(node, op, `unknown agent ${cmd.to}`)
            }
            if (!target) return this.ok(node, op, `mission ${cmd.missionId} has no agent to answer`)
            this.ok(node, op)
            {
              const side = cmd.side
              this.later(() => {
                this.node(node, [
                  this.agentMessage(target, sideAnswer(this.getState(), cmd.missionId), { side }),
                ])
              })
            }
            return
          }
          const target = cmd.to
            ? s.missionAgents[cmd.to]
            : this.agentsOf(s, cmd.missionId).find((m) => m.role === 'planner')
          const bodies: OpBody[] = []
          if (cmd.to && target) {
            // Same as the runtime: a message can't start an agent that was disconnected from Astra.
            const agent = s.agents[target.agentId]
            if (agent?.status === 'notConnected' && target.status !== 'working')
              return this.ok(
                node,
                op,
                `${agent.name} is not connected. Connect it again, or switch this role to another agent`,
              )
            if (target.steeredBy && target.steeredBy !== op.actor) {
              return this.ok(node, op, `steering held by ${target.steeredBy}`)
            }
            if (!target.steeredBy) bodies.push(this.patch('missionAgent', target.id, { steeredBy: op.actor }))
          }
          if (target) bodies.push(this.agentMessage(target, replyIn(workModeOf(target))))
          this.node(node, bodies)
          return this.ok(node, op)
        }
        case 'takeSteering': {
          const ma = s.missionAgents[cmd.missionAgentId]
          if (!ma || !maySteer(s, ma.missionId, op.actor)) return this.ok(node, op, 'not allowed to steer')
          this.node(node, [this.patch('missionAgent', cmd.missionAgentId, { steeredBy: op.actor })])
          return this.ok(node, op)
        }
        case 'releaseSteering':
          this.node(node, [this.patch('missionAgent', cmd.missionAgentId, { steeredBy: null })])
          return this.ok(node, op)
        case 'pause':
          this.node(node, [
            this.patch('missionAgent', cmd.missionAgentId, { status: 'idle', statusDetail: 'paused' }),
          ])
          return this.ok(node, op)
        case 'resume':
          this.node(node, [
            this.patch('missionAgent', cmd.missionAgentId, { status: 'working', statusDetail: null }),
          ])
          return this.ok(node, op)
        case 'connectAgent':
          this.later(() => {
            this.node(node, [this.patch('agent', cmd.agentId, { status: 'connected', nodeId: node })])
            this.ok(node, op)
          })
          return
        case 'testAgent':
          return this.ok(node, op)
        case 'disconnectAgent':
          return this.disconnectAgent(op, node, cmd.agentId)
        case 'merge':
          return this.merge(op, node, cmd.resultId)
        case 'startMission':
          return this.start(op, node, cmd.missionId)
        case 'setTopology':
          return this.setTopology(op, node, cmd.missionId, cmd.topology)
        case 'switchAgent':
          return this.switchAgent(op, node, cmd.missionAgentId, cmd.agentId)
        case 'setWorkMode':
          return this.setWorkMode(op, node, cmd.missionAgentId, cmd.workMode)
        case 'addAgent':
          return this.addAgent(op, node, cmd.missionAgentId)
        case 'removeAgent':
          return this.removeAgent(op, node, cmd.missionAgentId)
        case 'archiveMission':
          return this.archiveMission(op, node, cmd.missionId, cmd.archived)
        case 'deleteMission':
          return this.deleteMission(op, node, cmd.missionId)
      }
    })
  }

  /** What the runtime's `commander_question` writes: one answer in the same conversation, and nothing else. */
  private commander(op: Op, node: Id, cmd: Extract<Command, { type: 'sendMessage' }>) {
    const { side, to, body } = cmd
    if (!side) return this.ok(node, op, 'a question for the commander needs a conversation (side)')
    if (!body.trim()) return this.ok(node, op, 'the question is empty')
    const owner = this.state.nodes[node]?.ownerId
    if (owner && owner !== op.actor && owner !== node)
      return this.ok(
        node,
        op,
        `this computer's commander answers only ${this.state.people[owner]?.name ?? owner}. Open Astra on your own computer to ask yours`,
      )
    this.ok(node, op)
    this.later(() => {
      this.node(node, [
        {
          type: 'put',
          entity: {
            kind: 'message',
            id: `msg-${ulid().toLowerCase()}`,
            missionId: MISSION_CONTROL,
            author: { type: 'agent', missionAgentId: COMMANDER },
            steering: null,
            to: null,
            body: demoCommanderAnswer(this.getState(), body, to),
            plan: [],
            log: [],
            approvalId: null,
            side,
            at: new Date().toISOString(),
          },
        },
      ])
    }, 2)
  }

  private archiveMission(op: Op, node: Id, missionId: Id, archived: boolean) {
    const s = this.state
    const mission = s.missions[missionId]
    if (!mission) return this.ok(node, op, `unknown mission ${missionId}`)
    if (!mayManage(s, missionId, op.actor))
      return this.ok(node, op, `only the owner can archive or delete mission ${missionId}`)
    if (!archived) {
      if (mission.archivedAt) this.node(node, [this.patch('mission', missionId, { archivedAt: null })])
      return this.ok(node, op)
    }
    if (mission.archivedAt) return this.ok(node, op)
    const bodies: OpBody[] = [
      this.patch('mission', missionId, {
        archivedAt: new Date().toISOString(),
        ...(mission.status === 'working' ? { status: 'needsYou' } : {}),
      }),
    ]
    for (const a of Object.values(s.approvals))
      if (a.missionId === missionId && a.state === 'pending')
        bodies.push(
          this.patch('approval', a.id, {
            state: 'denied',
            decidedBy: op.actor,
            decidedAt: new Date().toISOString(),
          }),
        )
    for (const ma of this.agentsOf(s, missionId))
      if (ma.status === 'working' || ma.status === 'needsYou')
        bodies.push(this.patch('missionAgent', ma.id, { status: 'idle', statusDetail: 'stopped: archived' }))
    this.node(node, bodies)
    return this.ok(node, op)
  }

  private deleteMission(op: Op, node: Id, missionId: Id) {
    const s = this.state
    if (!s.missions[missionId]) return this.ok(node, op, `unknown mission ${missionId}`)
    if (!mayManage(s, missionId, op.actor))
      return this.ok(node, op, `only the owner can archive or delete mission ${missionId}`)
    const del = (entityKind: Entity['kind'], id: Id): OpBody => ({ type: 'delete', entityKind, id })
    const bodies: OpBody[] = []
    const of = <T extends { id: Id; missionId: Id }>(kind: Entity['kind'], m: Record<Id, T>) => {
      for (const e of Object.values(m)) if (e.missionId === missionId) bodies.push(del(kind, e.id))
    }
    of('missionAgent', s.missionAgents)
    of('task', s.tasks)
    of('message', s.messages)
    of('approval', s.approvals)
    of('result', s.results)
    of('merge', s.merges)
    of('membership', s.memberships)
    bodies.push(del('mission', missionId))
    this.node(node, bodies)
    return this.ok(node, op)
  }

  /**
   * What the runtime's `disconnect_agent` writes: the agent is marked not connected; each mission agent busy
   * on it has its pending approvals denied, its open task closed, goes idle and says why in the thread.
   */
  private disconnectAgent(op: Op, node: Id, agentId: Id) {
    const s = this.state
    const agent = s.agents[agentId]
    if (!agent) return this.ok(node, op, `unknown agent ${agentId}`)
    const bodies: OpBody[] = [this.patch('agent', agentId, { status: 'notConnected' })]
    const stopped = Object.values(s.missionAgents).filter(
      (ma) => ma.agentId === agentId && (ma.status === 'working' || ma.status === 'needsYou'),
    )
    const ids = new Set(stopped.map((ma) => ma.id))
    for (const a of Object.values(s.approvals))
      if (a.state === 'pending' && ids.has(a.missionAgentId))
        bodies.push(
          this.patch('approval', a.id, {
            state: 'denied',
            decidedBy: op.actor,
            decidedAt: new Date().toISOString(),
          }),
        )
    for (const t of Object.values(s.tasks))
      if (
        t.missionAgentId &&
        ids.has(t.missionAgentId) &&
        (t.column === 'working' || t.column === 'needsYou')
      )
        bodies.push(
          this.patch('task', t.id, { column: 'done', note: `Stopped: ${agent.name} was disconnected` }),
        )
    for (const ma of stopped) {
      bodies.push(
        this.patch('missionAgent', ma.id, { status: 'idle', statusDetail: 'stopped: agent disconnected' }),
        this.agentMessage(
          ma,
          `Stopped: ${agent.name} was disconnected from Astra. Connect it again or switch this role to another agent, then send a message to carry on.`,
        ),
      )
    }
    for (const missionId of new Set(stopped.map((ma) => ma.missionId)))
      if (s.missions[missionId]?.status === 'working')
        bodies.push(this.patch('mission', missionId, { status: 'needsYou' }))
    this.node(node, bodies)
    return this.ok(node, op)
  }

  /** The checks the runtime makes before a mission's agents change (see `editable_mission`). */
  private editable(op: Op, maId: Id): { ma: MissionAgent; mission: Mission } | string {
    const s = this.state
    const ma = s.missionAgents[maId]
    const mission = ma ? s.missions[ma.missionId] : undefined
    if (!ma || !mission) return `unknown agent ${maId}`
    if (!maySteer(s, mission.id, op.actor)) return `${op.actor} may not steer mission ${mission.id}`
    if (mission.status === 'merged') return 'the mission is already merged'
    if (mission.archivedAt) return 'the mission is archived'
    return { ma, mission }
  }

  private usable(agentId: Id): string | null {
    const agent = this.state.agents[agentId]
    if (!agent) return `unknown agent ${agentId}`
    if (agent.status !== 'connected') return `${agent.name} is not connected`
    return null
  }

  private pendingApproval(maId: Id): boolean {
    return Object.values(this.state.approvals).some((a) => a.missionAgentId === maId && a.state === 'pending')
  }

  private switchAgent(op: Op, node: Id, maId: Id, agentId: Id) {
    const e = this.editable(op, maId)
    if (typeof e === 'string') return this.ok(node, op, e)
    const bad = this.usable(agentId)
    if (bad) return this.ok(node, op, bad)
    if (e.ma.agentId === agentId) return this.ok(node, op)
    if (this.pendingApproval(maId)) return this.ok(node, op, 'decide its pending approval first')
    const old = this.state.agents[e.ma.agentId]?.name ?? e.ma.agentId
    const bodies: OpBody[] = [
      this.patch('missionAgent', maId, { agentId, statusDetail: `switched from ${old}` }),
    ]
    if (e.ma.status === 'working')
      bodies.push(this.agentMessage(e.ma, `Taking over from ${old}. Picking up where it stopped.`))
    this.node(node, bodies)
    return this.ok(node, op)
  }

  /** What the runtime's `set_work_mode` writes: the mode, on an agent people may steer. */
  private setWorkMode(op: Op, node: Id, maId: Id, workMode: WorkMode) {
    const e = this.editable(op, maId)
    if (typeof e === 'string') return this.ok(node, op, e)
    if (workModeOf(e.ma) !== workMode) this.node(node, [this.patch('missionAgent', maId, { workMode })])
    return this.ok(node, op)
  }

  private addAgent(op: Op, node: Id, maId: Id) {
    const e = this.editable(op, maId)
    if (typeof e === 'string') return this.ok(node, op, e)
    const bad = this.usable(e.ma.agentId)
    if (bad) return this.ok(node, op, bad)
    if (e.mission.status === 'draft') return this.ok(node, op)
    const shape = topologyOf(e.mission, 2)
    if (shape === 'race') return this.ok(node, op, "a race's entrants are fixed once it starts")
    if (shape === 'swarm' && e.ma.role === 'builder')
      return this.ok(node, op, "a swarm's slices are fixed once it starts")
    this.node(node, [
      this.patch('missionAgent', maId, {
        status: 'working',
        statusDetail: null,
        startedAt: new Date().toISOString(),
        branch: e.mission.branch,
        task: e.mission.title,
      }),
      this.agentMessage(e.ma, 'Joined the mission. Reading the thread and the worktree first.'),
    ])
    this.refreshMissionStatus(node, e.mission.id)
    this.ok(node, op)
    this.later(() => {
      const ma = this.state.missionAgents[maId]
      if (ma?.enabled && ma.status === 'working') {
        this.node(node, [this.patch('missionAgent', maId, { status: 'done' })])
        this.refreshMissionStatus(node, e.mission.id)
      }
    }, 4)
  }

  private removeAgent(op: Op, node: Id, maId: Id) {
    const e = this.editable(op, maId)
    if (typeof e === 'string') return this.ok(node, op, e)
    if (!e.ma.enabled) return this.ok(node, op)
    if (this.agentsOf(this.state, e.mission.id).length <= 1)
      return this.ok(node, op, 'a mission needs at least one agent')
    if (this.pendingApproval(maId)) return this.ok(node, op, 'decide its pending approval first')
    const bodies: OpBody[] = [
      this.patch('missionAgent', maId, {
        enabled: false,
        status: 'done',
        statusDetail: 'removed',
        steeredBy: null,
      }),
    ]
    for (const t of Object.values(this.state.tasks)) {
      if (t.missionAgentId === maId && t.column !== 'done')
        bodies.push(this.patch('task', t.id, { column: 'done', note: 'Removed from the mission' }))
    }
    this.node(node, bodies)
    this.refreshMissionStatus(node, e.mission.id)
    return this.ok(node, op)
  }

  private refreshMissionStatus(node: Id, missionId: Id) {
    const s = this.state
    const mission = s.missions[missionId]
    if (!mission || mission.status === 'merged' || mission.status === 'done') return
    const agents = this.agentsOf(s, missionId)
    const status = agents.some((a) => a.status === 'needsYou')
      ? 'needsYou'
      : agents.some((a) => a.status === 'working')
        ? 'working'
        : mission.status
    if (status !== mission.status) this.node(node, [this.patch('mission', missionId, { status })])
  }

  private merge(op: Op, node: Id, resultId: Id) {
    const s = this.state
    const r = s.results[resultId]
    const mission = r ? s.missions[r.missionId] : undefined
    if (!r || !mission) return this.ok(node, op, 'unknown result')
    if (!mayDecide(s, mission.id, op.actor, r.missionAgentId))
      return this.ok(node, op, 'not allowed to merge')
    const repo = s.repositories[mission.repoId]
    const others = Object.values(s.results).filter((x) => x.missionId === mission.id && x.id !== r.id)
    const pick = Object.values(s.tasks).find(
      (t) => t.missionId === mission.id && t.column === 'needsYou' && !t.approvalId,
    )
    const bodies: OpBody[] = [
      {
        type: 'put',
        entity: {
          kind: 'merge',
          id: mission.id,
          missionId: mission.id,
          resultId: r.id,
          into: `${repo?.name ?? mission.repoId} · ${mission.baseBranch}`,
          stats: r.stats,
          checks: r.checks,
          approvedBy: op.actor,
          note: r.reviewerPick ? "after Reviewer's pick" : null,
          keptBranches: others.map((o) => o.branch),
          at: new Date().toISOString(),
        },
      },
      this.patch('mission', mission.id, { status: 'merged', stats: r.stats }),
    ]
    if (pick) bodies.push(this.patch('task', pick.id, { column: 'done', mergedBy: op.actor }))
    this.node(node, bodies)
    this.ok(node, op)
  }

  /**
   * What the runtime's `start_mission` does: a mission that asks for a decision is decided first (by the
   * decision model when it asked for one and one is offered, else by the rules); an answer the model is not
   * sure of waits for a person; a decided mission with no agents gets its team seated on the connected agents.
   */
  private start(op: Op, node: Id, missionId: Id) {
    const mission = this.state.missions[missionId]
    if (!mission) return this.ok(node, op, 'unknown mission')
    const decision = mission.decision ?? null
    if (decision?.state === 'review') return this.ok(node, op, 'choose how to run this mission first')
    if (decision?.state === 'pending') {
      const roster = rosterOf(this.state)
      if (roster.length === 0 && this.agentsOf(this.state, missionId).length === 0)
        return this.ok(node, op, NO_ROSTER)
      this.ok(node, op)
      // The deciding takes a moment on a real node too: the mission shows as deciding meanwhile.
      this.later(() => {
        const m = this.state.missions[missionId]
        if (!m || m.archivedAt || m.decision?.state !== 'pending') return
        const input = decisionInput(m.goal, m.spec ?? null, roster.length)
        const answer = decision.source === 'jev' ? (this.decisionModel?.(input) ?? null) : null
        const at = new Date().toISOString()
        const made = answer
          ? decisionFrom(answer, 'jev', at)
          : decisionFrom(decideByRules(input), 'rules', at)
        if (made.state === 'review') {
          this.node(node, [
            this.patch('mission', missionId, { decision: made, status: 'needsYou', nodeId: node }),
            {
              type: 'put',
              entity: {
                kind: 'task',
                id: topologyTaskId(missionId),
                missionId,
                title: 'Choose how to run this',
                role: 'planner',
                missionAgentId: null,
                column: 'needsYou',
                note: null,
                mergedBy: null,
                approvalId: null,
                order: 0,
              },
            },
          ])
          return
        }
        if (this.assemble(node, missionId, made)) this.launch(node, missionId)
      })
      return
    }
    if (decision?.state === 'decided' && this.agentsOf(this.state, missionId).length === 0) {
      if (!this.assemble(node, missionId, decision)) return this.ok(node, op, NO_ROSTER)
    }
    this.launch(node, missionId)
    return this.ok(node, op)
  }

  /** Writes a decided decision to the mission and, when it has no agents yet, seats its team. */
  private assemble(node: Id, missionId: Id, decision: Decision): boolean {
    const mission = this.state.missions[missionId]
    const topology = decision.topology
    if (!mission || !topology) return false
    const bodies: OpBody[] = []
    if (this.agentsOf(this.state, missionId).length === 0) {
      const seats = teamFor(decision, rosterOf(this.state))
      if (seats.length === 0) return false
      seats.forEach((seat, i) => {
        bodies.push({
          type: 'put',
          entity: {
            kind: 'missionAgent',
            id: `${missionId}-ma-${i}`,
            missionId,
            agentId: seat.agentId,
            role: seat.role,
            enabled: true,
            status: 'queued',
            statusDetail: null,
            steeredBy: null,
            task: null,
            startedAt: null,
            branch: null,
            latest: [],
            agentTypeId: null,
            workMode: mission.workMode ?? 'build',
          },
        })
      })
    }
    bodies.push(this.patch('mission', missionId, { decision, topology, mode: modeOf(topology) }))
    this.node(node, bodies)
    return true
  }

  /** What the runtime's `set_topology` does: a person names the topology of a mission that waits for it. */
  private setTopology(op: Op, node: Id, missionId: Id, topology: Topology) {
    const s = this.state
    const mission = s.missions[missionId]
    if (!mission) return this.ok(node, op, `unknown mission ${missionId}`)
    if (!maySteer(s, missionId, op.actor))
      return this.ok(node, op, `${op.actor} may not steer mission ${missionId}`)
    if (mission.status === 'merged') return this.ok(node, op, 'the mission is already merged')
    if (mission.archivedAt) return this.ok(node, op, 'the mission is archived')
    const before = mission.decision ?? null
    if (before?.state !== 'review') return this.ok(node, op, 'this mission is not waiting for a topology')
    const roster = rosterOf(s)
    if (roster.length === 0 && this.agentsOf(s, missionId).length === 0) return this.ok(node, op, NO_ROSTER)
    const input = decisionInput(mission.goal, mission.spec ?? null, roster.length)
    const decision = decisionByPerson(topology, before, input, op.actor, new Date().toISOString())
    if (!this.assemble(node, missionId, decision)) return this.ok(node, op, NO_ROSTER)
    this.node(node, [this.patch('task', topologyTaskId(missionId), { column: 'done', note: topology })])
    this.launch(node, missionId)
    return this.ok(node, op)
  }

  /** Runs a mission whose team is in place, in the shape it has. */
  private launch(node: Id, missionId: Id) {
    const s = this.state
    const mission = s.missions[missionId]
    if (!mission) return
    const agents = this.agentsOf(s, missionId)
    const shape = topologyOf(mission, agents.length)
    if (mission.topology && shape === 'loop') return this.runLoop(node, mission, agents)
    if (mission.topology && shape === 'swarm') return this.runSwarm(node, mission, agents)
    const now = new Date().toISOString()
    const bodies: OpBody[] = [this.patch('mission', missionId, { status: 'working' })]
    const task = (ma: MissionAgent, title: string, column: Task['column'], order: number): OpBody => ({
      type: 'put',
      entity: {
        kind: 'task',
        id: `${ma.id}-t`,
        missionId,
        title,
        role: ma.role,
        missionAgentId: ma.id,
        column,
        note: null,
        mergedBy: null,
        approvalId: null,
        order,
      },
    })

    if (mission.mode === 'race') {
      const builders = agents.filter((a) => a.role === 'builder')
      const racers = builders.length > 0 ? builders : agents.filter((a) => a.role !== 'reviewer')
      racers.forEach((ma, i) => {
        const branch = `${mission.branch}-${String.fromCharCode(97 + i)}`
        bodies.push(
          this.patch('missionAgent', ma.id, {
            status: 'working',
            startedAt: now,
            branch,
            task: mission.title,
          }),
        )
        bodies.push(task(ma, mission.title, 'working', i + 1))
      })
      this.node(node, bodies)
      this.later(() => this.finishRace(node, missionId, racers), 3)
      return
    }

    const planner = agents.find((a) => a.role === 'planner')
    const workers = agents.filter((a) => a !== planner)
    if (planner) {
      bodies.push(
        this.patch('missionAgent', planner.id, {
          status: 'idle',
          statusDetail: 'plan done',
          startedAt: now,
          branch: mission.branch,
          task: `Plan: ${mission.title}`,
        }),
      )
      bodies.push(task(planner, `Plan: ${mission.title}`, 'done', 1))
      bodies.push(
        this.agentMessage(planner, `Plan ready. ${workers.length} agents take it from here.`, {
          plan: [
            { text: 'Read the relevant code', state: 'done' },
            { text: 'Split the goal into tasks', state: 'done' },
            {
              text: `Hand the tasks to ${workers.map((w) => roleWord[w.role]).join(', ') || 'the team'}`,
              state: 'active',
            },
          ],
        }),
      )
    }
    workers.forEach((ma, i) => {
      const first = i === 0
      bodies.push(
        this.patch('missionAgent', ma.id, {
          status: first ? 'working' : 'queued',
          startedAt: first ? now : null,
          branch: mission.branch,
          task: `${roleWord[ma.role]}: ${mission.title}`,
        }),
      )
      bodies.push(task(ma, `${roleWord[ma.role]}: ${mission.title}`, first ? 'working' : 'queued', i + 1))
    })
    this.node(node, bodies)
  }

  private putTask(
    mission: Mission,
    id: Id,
    ma: MissionAgent | null,
    role: MissionAgent['role'],
    title: string,
    column: Task['column'],
    order: number,
    note: string | null = null,
  ): OpBody {
    return {
      type: 'put',
      entity: {
        kind: 'task',
        id,
        missionId: mission.id,
        title,
        role,
        missionAgentId: ma?.id ?? null,
        column,
        note,
        mergedBy: null,
        approvalId: null,
        order,
      },
    }
  }

  /** Ends a simulated mission that has one result, as the runtime's `finish_single` does. */
  private finishSingle(node: Id, mission: Mission, by: MissionAgent, order: number, files: string[]) {
    const stats = { files: files.length, additions: 18 * files.length, deletions: 3 }
    const result: RaceResult = {
      kind: 'result',
      id: `res-${mission.id}`,
      missionId: mission.id,
      label: 'A',
      missionAgentId: by.id,
      branch: mission.branch,
      stats,
      checks: 'passed',
      reviewerPick: false,
      diff: files.map((path) => ({
        path,
        lines: [
          { kind: 'ctx', text: '// …' },
          { kind: 'add', text: `// ${mission.title}` },
        ],
      })),
    }
    this.node(node, [
      { type: 'put', entity: result },
      this.patch('mission', mission.id, { stats, status: 'needsYou' }),
      this.putTask(
        mission,
        `${mission.id}-review`,
        null,
        'reviewer',
        `Review and merge ${mission.shortName}`,
        'needsYou',
        order,
      ),
    ])
  }

  /** Whether a simulated mission should still move: it exists, runs and was not archived meanwhile. */
  private running(missionId: Id): boolean {
    const m = this.state.missions[missionId]
    return !!m && !m.archivedAt && m.status === 'working'
  }

  /**
   * A review loop, as the runtime's `run_loop` writes it: the builder builds, the reviewer asks for changes
   * once, the builder addresses them, the reviewer passes.
   */
  private runLoop(node: Id, mission: Mission, agents: MissionAgent[]) {
    const builder = agents.find((a) => a.role === 'builder') ?? agents[0]
    if (!builder) return
    const reviewer = agents.find((a) => a.role === 'reviewer' && a.id !== builder.id)
    const now = new Date().toISOString()
    const round = (n: number) => `round ${n} of ${LOOP_ROUNDS}`
    this.node(node, [
      this.patch('mission', mission.id, { status: 'working', nodeId: node }),
      ...agents.map((a) => this.patch('missionAgent', a.id, { branch: mission.branch })),
      this.patch('missionAgent', builder.id, {
        status: 'working',
        statusDetail: round(1),
        startedAt: now,
        task: mission.title,
      }),
      this.putTask(mission, `${builder.id}-t1`, builder, 'builder', mission.title, 'working', 1),
    ])
    if (!reviewer) {
      this.later(() => {
        if (!this.running(mission.id)) return
        this.node(node, [
          this.patch('missionAgent', builder.id, { status: 'done' }),
          this.patch('task', `${builder.id}-t1`, { column: 'done' }),
        ])
        this.finishSingle(node, mission, builder, 2, ['src/index.ts'])
      }, 3)
      return
    }
    const review = (n: number, order: number) => [
      this.patch('missionAgent', builder.id, { status: 'done' }),
      this.patch('task', `${builder.id}-t${n}`, { column: 'done' }),
      this.patch('missionAgent', reviewer.id, {
        status: 'working',
        statusDetail: round(n),
        startedAt: this.state.missionAgents[reviewer.id]?.startedAt ?? new Date().toISOString(),
        task: n === 1 ? `Review: ${mission.title}` : `Round ${n}: review`,
      }),
      this.putTask(
        mission,
        `${reviewer.id}-t${n}`,
        reviewer,
        'reviewer',
        n === 1 ? `Review: ${mission.title}` : `Round ${n}: review`,
        'working',
        order,
      ),
    ]
    this.later(() => {
      if (!this.running(mission.id)) return
      this.node(node, review(1, 2))
    }, 2)
    this.later(() => {
      if (!this.running(mission.id)) return
      this.node(node, [
        this.agentMessage(
          reviewer,
          'Close, but the empty case is not handled and there is no test for it.\n\nVerdict: changes',
        ),
        this.patch('missionAgent', reviewer.id, { status: 'done' }),
        this.patch('task', `${reviewer.id}-t1`, { column: 'done' }),
        this.patch('missionAgent', builder.id, {
          status: 'working',
          statusDetail: round(2),
          task: 'Round 2: address the review',
        }),
        this.putTask(
          mission,
          `${builder.id}-t2`,
          builder,
          'builder',
          'Round 2: address the review',
          'working',
          3,
        ),
      ])
    }, 4)
    this.later(() => {
      if (!this.running(mission.id)) return
      this.node(node, review(2, 4))
    }, 6)
    this.later(() => {
      if (!this.running(mission.id)) return
      this.node(node, [
        this.agentMessage(reviewer, 'The empty case is handled and tested.\n\nVerdict: pass'),
        this.patch('missionAgent', reviewer.id, { status: 'done' }),
        this.patch('task', `${reviewer.id}-t2`, { column: 'done' }),
      ])
      this.finishSingle(node, mission, builder, 5, ['src/index.ts', 'src/index.test.ts'])
    }, 8)
  }

  /**
   * A swarm, as the runtime's `run_swarm` writes it: the planner slices the work, the builders take a slice
   * each on a branch of their own, the branches are merged and the rest of the team works on the merged tree.
   */
  private runSwarm(node: Id, mission: Mission, agents: MissionAgent[]) {
    const planner = agents.find((a) => a.role === 'planner')
    const builders = agents.filter((a) => a.role === 'builder')
    const after = agents.filter((a) => a.role !== 'planner' && a.role !== 'builder')
    const label = (i: number) => String.fromCharCode(65 + i)
    const sliceOf = (i: number) => `Slice ${label(i)}: part ${i + 1} of ${builders.length}`
    const now = new Date().toISOString()
    const bodies: OpBody[] = [this.patch('mission', mission.id, { status: 'working', nodeId: node })]
    let order = 1
    if (planner) {
      bodies.push(
        this.patch('missionAgent', planner.id, {
          status: 'done',
          startedAt: now,
          branch: mission.branch,
          task: `Slice: ${mission.title}`,
        }),
        this.putTask(
          mission,
          `${planner.id}-t`,
          planner,
          'planner',
          `Slice: ${mission.title}`,
          'done',
          order++,
        ),
        this.agentMessage(planner, builders.map((_, i) => sliceOf(i)).join('\n'), {
          plan: builders.map((_, i) => ({ text: sliceOf(i), state: 'active' as const })),
        }),
      )
    }
    builders.forEach((ma, i) => {
      bodies.push(
        this.patch('missionAgent', ma.id, {
          status: 'working',
          statusDetail: `slice ${label(i)}`,
          startedAt: now,
          branch: `${mission.branch}-${label(i).toLowerCase()}`,
          task: sliceOf(i),
        }),
        this.putTask(mission, `${ma.id}-t`, ma, 'builder', sliceOf(i), 'working', order++),
      )
    })
    after.forEach((ma) => {
      bodies.push(
        this.patch('missionAgent', ma.id, {
          branch: mission.branch,
          task: `${roleWord[ma.role]}: ${mission.title}`,
        }),
        this.putTask(
          mission,
          `${ma.id}-t`,
          ma,
          ma.role,
          `${roleWord[ma.role]}: ${mission.title}`,
          'queued',
          order++,
        ),
      )
    })
    this.node(node, bodies)
    const first = after[0]
    this.later(() => {
      if (!this.running(mission.id)) return
      const done: OpBody[] = builders.flatMap((ma) => [
        this.patch('missionAgent', ma.id, { status: 'done' }),
        this.patch('task', `${ma.id}-t`, { column: 'done' }),
      ])
      if (first)
        done.push(
          this.patch('missionAgent', first.id, {
            status: 'working',
            statusDetail: null,
            startedAt: new Date().toISOString(),
          }),
          this.patch('task', `${first.id}-t`, { column: 'working' }),
        )
      this.node(node, done)
    }, 4)
    this.later(() => {
      if (!this.running(mission.id)) return
      this.node(
        node,
        after.flatMap((ma) => [
          this.patch('missionAgent', ma.id, { status: 'done' }),
          this.patch('task', `${ma.id}-t`, { column: 'done' }),
        ]),
      )
      const by = builders[0] ?? agents[0]
      if (by)
        this.finishSingle(
          node,
          mission,
          by,
          order,
          builders.map((_, i) => `src/part-${label(i).toLowerCase()}.ts`),
        )
    }, 7)
  }

  private finishRace(node: Id, missionId: Id, racers: MissionAgent[]) {
    const s = this.state
    const mission = s.missions[missionId]
    if (!mission) return
    const bodies: OpBody[] = []
    racers.forEach((ma, i) => {
      const label = String.fromCharCode(65 + i)
      const result: RaceResult = {
        kind: 'result',
        id: `${missionId}-res-${label.toLowerCase()}`,
        missionId,
        label,
        missionAgentId: ma.id,
        branch: `${mission.branch}-${label.toLowerCase()}`,
        stats: { files: 1 + i, additions: 12 + i * 20, deletions: 2 + i },
        checks: 'passed',
        reviewerPick: i === 0,
        diff: [
          {
            path: 'src/index.ts',
            lines: [
              { kind: 'ctx', text: '// …' },
              { kind: 'add', text: `// ${mission.title} (${label})` },
            ],
          },
        ],
      }
      bodies.push({ type: 'put', entity: result })
      bodies.push(this.patch('missionAgent', ma.id, { status: 'done' }))
      bodies.push(this.patch('task', `${ma.id}-t`, { column: 'done' }))
    })
    const reviewer = this.agentsOf(s, missionId).find((a) => a.role === 'reviewer')
    if (reviewer) {
      bodies.push(this.patch('missionAgent', reviewer.id, { status: 'done' }))
      bodies.push(
        this.agentMessage(
          reviewer,
          'All results pass the tests. I would merge A: it is the smallest change.',
        ),
      )
    }
    bodies.push({
      type: 'put',
      entity: {
        kind: 'task',
        id: `${missionId}-pick`,
        missionId,
        title: `Pick one of ${racers.length} results`,
        role: 'reviewer',
        missionAgentId: null,
        column: 'needsYou',
        note: 'Results are ready to compare.',
        mergedBy: null,
        approvalId: null,
        order: 1,
      },
    })
    bodies.push(this.patch('mission', missionId, { status: 'needsYou' }))
    this.node(node, bodies)
  }
}
