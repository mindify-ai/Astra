// Getting started: the steps a new person takes to learn Astra, and how far they've got.
//
// Progress is derived from the workspace itself (the repositories, agents, missions, approvals and merges you
// have), never from a separate checklist, so a step ticks itself off the moment you do it, on any device.

import { MISSION_CONTROL, type State } from '@astra/client'
import { useState } from 'react'
import { features } from './features'
import { readStored, writeStored } from './preferences'
import { connectedAgents, orderedMissions } from './select'

export type StepId = 'repo' | 'agent' | 'mission' | 'steer' | 'approve' | 'merge' | 'team'

/** Where a step's button goes. `share` opens the people panel instead of navigating. */
export type StepTarget =
  | { to: '/setup/repo' }
  | { to: '/setup/agents' }
  | { to: '/missions/new' }
  | { to: '/board' }
  | { to: '/missions/$missionId'; missionId: string }
  | { to: '/missions/$missionId/review'; missionId: string }
  | { share: string | null }

export interface GuideStep {
  id: StepId
  /** Imperative, sentence case: "Add a repository". */
  title: string
  /** One sentence: what this is and why it matters. */
  why: string
  /** Short numbered instructions, in the words the UI uses. */
  how: string[]
  /** A tip for after the first time. */
  tip: string
  /** The button: capitals voice, short. */
  cta: string
}

export const GUIDE_STEPS: readonly GuideStep[] = [
  {
    id: 'repo',
    title: 'Add a repository',
    why: 'Agents work on a real repository. Astra never copies your code anywhere: each agent gets its own git worktree on the machine that runs it.',
    how: [
      'Open a folder that git manages, or choose Clone from GitHub and pick one of your repositories.',
      'Astra reads the branch the repository has. Missions branch from it.',
      'Switch repositories at any time from the selector at the top of the sidebar.',
    ],
    tip: 'Add every repository you work on. Each mission belongs to one.',
    cta: 'Add a repository',
  },
  {
    id: 'agent',
    title: 'Connect an agent',
    why: 'Astra comes with its own agent, Astra Agent, and runs agents from any vendor or harness beside it: Claude Code, Codex, Gemini CLI, LangGraph, a local model, or your own command.',
    how: [
      'Open Connect agents and pick an agent from the catalog. Astra Agent runs on Astra Cloud and comes with Astra Member and its free trial, where it is connected for you with your first project.',
      'Choose where each agent runs: this machine, or a runner node on a server.',
      'Choose when each may run commands: Ask me, Ask anyone who can steer, or Run without asking.',
      'Connect Claude Code, then add design skills from Skills & MCP in the sidebar. With Claude Code connected, every seat of a new mission runs on it; change that in Settings, under Agents.',
    ],
    tip: 'One agent is enough to start: Claude Code alone can take every role. With two or more, Astra can run them as a pipeline, a swarm or a race.',
    cta: 'Connect an agent',
  },
  {
    id: 'mission',
    title: 'Start your first mission',
    why: 'A mission is one goal you give your agents. Astra decides how to organise them, gives each a role, and tracks everything in one thread.',
    how: [
      'Describe the goal in plain words, as you would to a teammate.',
      'Leave How on Auto and Astra picks the shape and the team, or pick Solo, Pipeline, Swarm, Race or Review loop yourself.',
      'Add Done when and Constraints lines if you want the agents held to them.',
      'Press Start mission, or Enter in the goal box on Home (Shift+Enter starts a new line).',
    ],
    tip: 'Start small: a bug fix or a focused feature shows you the whole loop in a few minutes.',
    cta: 'Start a mission',
  },
  {
    id: 'steer',
    title: 'Steer an agent',
    why: 'You stay in charge while agents work. A message in the thread changes course without starting over.',
    how: [
      'Open the mission thread and watch each agent post its plan and log.',
      'Type @ to address one agent, or write to all of them.',
      'Type /btw to ask a side question without interrupting the work.',
    ],
    tip: 'The Map view shows every agent, task and dependency of a mission at a glance.',
    cta: 'Open the thread',
  },
  {
    id: 'approve',
    title: 'Approve or deny a command',
    why: 'Agents ask before they run anything you have not allowed. Requests wait under Needs you until someone who may decide answers.',
    how: [
      'Find the request on Home under Needs you, or in the mission thread.',
      'Read the command the agent wants to run.',
      'Press Approve to let it run, or Deny and tell the agent what to do instead.',
    ],
    tip: 'Phones get the same requests, so you can approve away from your desk.',
    cta: 'Review the request',
  },
  {
    id: 'merge',
    title: 'Review and merge the result',
    why: 'When agents finish, you compare their results, read the diff and the test checks, and merge the one you want.',
    how: [
      'Open the review: a raced mission shows each result side by side, with the reviewer agent’s pick marked.',
      'Open the code review to read the diff file by file and comment on lines.',
      'Press Merge on the result you want, or request changes.',
    ],
    tip: 'The Git screen shows branches, pull requests and conflicts for everything your agents touched.',
    cta: 'Review results',
  },
  {
    id: 'team',
    title: 'Bring in a teammate',
    why: 'Missions are shared. Teammates can watch, steer agents and decide approvals, from desktop, web or phone.',
    how: [
      'Press Share on a mission.',
      'Invite people, and choose whether each can watch or steer.',
      'Everyone sees the same thread live, even when someone is offline for a while.',
    ],
    tip: 'Choose who decides approvals per mission: only you, or anyone who can steer.',
    cta: 'Share a mission',
  },
]

/** The steps this build shows: sharing is switched off for now, and with it the teammate step. */
export const guideSteps = (): readonly GuideStep[] =>
  GUIDE_STEPS.filter((st) => st.id !== 'team' || features.share)

/** Which steps you have done, read from the workspace. */
export function completedSteps(s: State): Record<StepId, boolean> {
  const me = s.me
  const mine = Object.values(s.missions).filter((m) => m.ownerId === me)
  const mineIds = new Set(mine.map((m) => m.id))
  return {
    repo: Object.keys(s.repositories).length > 0,
    agent: connectedAgents(s).length > 0,
    mission: mine.length > 0,
    // A question for the commander in Mission Control steers nobody.
    steer: Object.values(s.messages).some(
      (m) => m.author.type === 'person' && m.author.personId === me && m.missionId !== MISSION_CONTROL,
    ),
    approve: Object.values(s.approvals).some((a) => a.state !== 'pending' && a.decidedBy === me),
    merge: Object.values(s.merges).some((m) => m.approvedBy === me),
    team: Object.values(s.memberships).some((m) => mineIds.has(m.missionId) && m.personId !== me),
  }
}

/** The best place to do a step right now: the request that is waiting, the mission that needs review. */
export function stepTarget(s: State, id: StepId, repoId?: string): StepTarget {
  // Prefer a mission in the repository you have open; orderedMissions leaves archived ones out.
  const latest = orderedMissions(s, repoId)[0] ?? orderedMissions(s)[0]
  switch (id) {
    case 'repo':
      return { to: '/setup/repo' }
    case 'agent':
      return { to: '/setup/agents' }
    case 'mission':
      return { to: '/missions/new' }
    case 'steer':
      return latest ? { to: '/missions/$missionId', missionId: latest.id } : { to: '/missions/new' }
    case 'approve': {
      const pending = Object.values(s.approvals).find((a) => a.state === 'pending')
      if (pending) return { to: '/missions/$missionId', missionId: pending.missionId }
      return latest ? { to: '/missions/$missionId', missionId: latest.id } : { to: '/missions/new' }
    }
    case 'merge': {
      const ready = orderedMissions(s).find((m) => m.status === 'needsYou' || m.status === 'done')
      return ready ? { to: '/missions/$missionId/review', missionId: ready.id } : { to: '/board' }
    }
    case 'team':
      return { share: latest?.id ?? null }
  }
}

export interface GuideProgress {
  steps: { step: GuideStep; done: boolean }[]
  done: number
  total: number
  /** The first step not done yet; null when every step is done. */
  next: GuideStep | null
}

export function guideProgress(s: State): GuideProgress {
  const done = completedSteps(s)
  const steps = guideSteps().map((step) => ({ step, done: done[step.id] }))
  const count = steps.filter((x) => x.done).length
  return { steps, done: count, total: steps.length, next: steps.find((x) => !x.done)?.step ?? null }
}

/** A route path for a target, for the phone screens' plain-path links. */
export function targetPath(t: StepTarget): string {
  if ('share' in t) return t.share ? `/missions/${t.share}` : '/board'
  if ('missionId' in t) return t.to.replace('$missionId', t.missionId)
  return t.to
}

const HIDDEN_KEY = 'astra.guide.hidden'

/** Whether the Getting started card shows on Home; kept per device, like other preferences. */
export function useGuideHidden(): [boolean, (hidden: boolean) => void] {
  const [hidden, setHidden] = useState(() => readStored(HIDDEN_KEY) === '1')
  return [
    hidden,
    (h: boolean) => {
      writeStored(HIDDEN_KEY, h ? '1' : '0')
      setHidden(h)
    },
  ]
}
