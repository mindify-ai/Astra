import {
  type Access,
  type AgentConnection,
  createMission,
  rolesFor,
  rosterOf,
  type Seat,
  seat,
  slugify,
  titleFromGoal,
  type WorkMode,
  workModeInfo,
} from '@astra/client'
import {
  Avatar,
  Button,
  buttonClass,
  CloseIcon,
  Eyebrow,
  Field,
  inlineLinkClass,
  RadioCard,
  Select,
  Spec,
  TextArea,
  TextInput,
} from '@astra/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAstraState, useClient, useUi } from '../context'
import { missionAgentName, orderedMissions, roleName } from '../select'
import { type AgentChoice, firstChoice, HarnessSelect, TypeSelect } from '../shared/agentPicker'
import { Check } from '../shared/check'
import { useClaudeCodeTeam } from '../shared/claudeCode'
import { type MissionPlace, placeMission, RunsOnHost, useMissionHost } from '../shared/missionHost'
import {
  DeciderLine,
  type Shape,
  SpecChips,
  shapeInfo,
  TopologyHint,
  TopologyPicker,
  useDecider,
  usePromptPreview,
} from '../shared/topology'
import { workModes } from '../shared/workMode'
import { AppHeader, Page } from '../shell/AppHeader'
import { defaultTeam, seatedTeam } from '../team'

interface TeamRow extends AgentChoice {
  key: string
  enabled: boolean
}

let rows = 0
const rowKey = () => `row-${++rows}`

/**
 * The rows a hand-made team starts from. With Auto, one per connected agent in the role it is known for, as
 * before topologies. With a named shape, the seats a runner node would give it. With every seat on one agent
 * (`only`), the seats that shape would get on it; Auto takes the shape the rules see in the prompt (`likely`).
 */
const teamRows = (
  s: ReturnType<typeof useAstraState>,
  shape: Shape,
  only: AgentConnection | null,
  likely: Seat[],
): TeamRow[] => {
  const roster = only ? [only] : rosterOf(s)
  const team = only
    ? shape === 'auto'
      ? likely.length > 0
        ? seatedTeam(s, likely)
        : [{ agent: only, role: 'builder' as const }]
      : seatedTeam(s, seat(rolesFor(shape, 40, 30, 40, 1), roster))
    : shape === 'auto'
      ? defaultTeam(s, 'split')
      : seatedTeam(s, seat(rolesFor(shape, 40, 30, 40, roster.length), roster))
  return team.map((t) => ({
    key: rowKey(),
    agentId: t.agent.id,
    role: t.role,
    agentTypeId: null,
    enabled: true,
  }))
}

const PLACEHOLDER = `Add token-bucket rate limiting to the gateway.

Done when:
- The gateway tests pass

Constraints:
- The public API stays unchanged`

/** 5 · New mission. */
export function Launch({ initialGoal = '' }: { initialGoal?: string }) {
  const s = useAstraState()
  const client = useClient()
  const ui = useUi()
  const navigate = useNavigate()
  const [goal, setGoal] = useState(initialGoal)
  const goalField = useRef<HTMLDivElement | null>(null)
  const [shape, setShape] = useState<Shape>('auto')
  const [workMode, setWorkMode] = useState<WorkMode>('build')
  const [branch, setBranch] = useState('')
  const decider = useDecider()
  const claude = useClaudeCodeTeam(s)
  const only = claude.on ? claude.agent : null
  const preview = usePromptPreview(s, goal, shape, only)
  const roster = rosterOf(s)
  // The team is Astra's to seat until you customise it; then it is yours, and stays as you left it.
  const [custom, setCustom] = useState(false)
  const [team, setTeamRows] = useState<TeamRow[]>([])
  const [edited, setEdited] = useState(false)
  const setTeam = (rows: TeamRow[]) => {
    setEdited(true)
    setTeamRows(rows)
  }
  const connected = roster.map((a) => a.id).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the connected agents or the shape change
  useEffect(() => {
    if (custom && !edited) setTeamRows(teamRows(s, shape, only, preview?.seats ?? []))
  }, [connected, shape, only])
  const [options, setOptions] = useState(false)
  const [managing, setManaging] = useState(false)
  const repo = s.repositories[ui.repoId]
  // While the editor works on a connected host, the mission runs there too.
  const onHost = useMissionHost()
  const [placeError, setPlaceError] = useState<string | null>(null)

  // People default to the access they had on the most recent mission; everyone else can watch.
  const [people, setPeople] = useState<Record<string, Access>>(() => {
    const last = orderedMissions(s)[0]
    const out: Record<string, Access> = {}
    for (const p of Object.values(s.people)) {
      if (p.id === s.me) continue
      out[p.id] = (
        last && s.memberships[`${last.id}:${p.id}`]?.access === 'steer' ? 'steer' : 'watch'
      ) as Access
    }
    return out
  })

  const customise = () => {
    setTeamRows(teamRows(s, shape, only, preview?.seats ?? []))
    setEdited(false)
    setCustom(true)
  }

  const branchPlaceholder = `astra/${slugify(titleFromGoal(preview?.goal || 'new mission'))}`
  const steerers = useMemo(
    () =>
      Object.entries(people)
        .filter(([, a]) => a === 'steer')
        .map(([id]) => s.people[id]?.name ?? id),
    [people, s.people],
  )
  const watchers = useMemo(
    () =>
      Object.entries(people)
        .filter(([, a]) => a === 'watch')
        .map(([id]) => s.people[id]?.name ?? id),
    [people, s.people],
  )
  const summary = [
    steerers.length ? `You and ${steerers.join(' and ')} can steer.` : 'Only you can steer.',
    watchers.length ? `${watchers.join(' and ')} can watch.` : '',
  ]
    .filter(Boolean)
    .join(' ')

  const ready = !!goal.trim() && (custom ? team.some((t) => t.enabled) : roster.length > 0)

  const start = async () => {
    if (!ready || !repo) return
    let place: MissionPlace
    try {
      place = await placeMission(client, onHost, repo)
    } catch (e) {
      setPlaceError(e instanceof Error ? e.message : 'Astra could not reach the host.')
      return
    }
    setPlaceError(null)
    const id = await createMission(client, {
      goal: goal.trim(),
      topology: shape,
      decide: decider.decide,
      workMode,
      repoId: place.repoId,
      nodeId: place.nodeId,
      baseBranch: repo.defaultBranch,
      branch: branch || undefined,
      agents: custom
        ? team.map(({ agentId, role, enabled, agentTypeId }) => ({
            agentId,
            role,
            enabled,
            agentTypeId,
          }))
        : undefined,
      onlyAgentId: !custom && only ? only.id : undefined,
      people: Object.entries(people).map(([personId, access]) => ({ personId, access })),
    })
    if (place.repoId !== repo.id) ui.setRepoId(place.repoId)
    ui.setLastMissionId(id)
    void navigate({ to: '/missions/$missionId', params: { missionId: id } })
  }

  const cancelTo = ui.lastMissionId && s.missions[ui.lastMissionId] ? ui.lastMissionId : null
  const seats = preview ? seatedTeam(s, preview.seats) : []

  return (
    <Page
      header={
        <AppHeader
          repoSelect
          nav={null}
          actions={
            cancelTo ? (
              <Link
                to="/missions/$missionId"
                params={{ missionId: cancelTo }}
                className={buttonClass('text', 'sm')}
              >
                CANCEL
              </Link>
            ) : (
              <Link to="/" className={buttonClass('text', 'sm')}>
                CANCEL
              </Link>
            )
          }
        />
      }
    >
      <main className="mx-auto box-border flex w-full max-w-[720px] flex-col gap-8 px-6 py-12">
        <div className="flex flex-col gap-2">
          <Eyebrow>New mission</Eyebrow>
          <h1 className="m-0 text-title">What should the agents do?</h1>
        </div>
        <div className="flex flex-col gap-3" ref={goalField}>
          <Field label="Goal">
            {(id) => (
              <TextArea
                id={id}
                rows={8}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void start()
                }}
                placeholder={PLACEHOLDER}
              />
            )}
          </Field>
          <SpecChips
            prompt={goal}
            onChange={setGoal}
            focus={() => {
              const box = goalField.current?.querySelector('textarea')
              if (!box) return
              box.focus()
              // After React has written the new prompt, so the caret lands at its end.
              requestAnimationFrame(() => box.setSelectionRange(box.value.length, box.value.length))
            }}
          />
        </div>

        <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
          <legend className="mb-3 p-0 text-kicker uppercase text-ink-muted">How</legend>
          <TopologyPicker value={shape} onChange={setShape} />
          {custom && shape === 'auto' ? (
            <p className="m-0 text-ink-muted">
              Your team runs in turn, one agent after another. Pick a shape to run it another way.
            </p>
          ) : (
            <TopologyHint shape={shape} preview={preview} />
          )}
          {shape === 'auto' && !custom ? <DeciderLine decider={decider} onlyAgent={only?.name} /> : null}
        </fieldset>

        <section className="flex flex-col gap-3" aria-label="Team">
          <div className="flex items-center justify-between">
            <Eyebrow as="h2">Team</Eyebrow>
            <Link to="/setup/agents" className={inlineLinkClass}>
              + Connect another
            </Link>
          </div>
          {custom ? (
            <>
              <div className="border-t border-line">
                {team.map((t) => {
                  const agent = s.agents[t.agentId]
                  const name = missionAgentName(s, t)
                  const update = (next: Partial<TeamRow>) =>
                    setTeam(team.map((x) => (x.key === t.key ? { ...x, ...next } : x)))
                  return (
                    <div
                      key={t.key}
                      className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle px-3 py-1"
                    >
                      <label className="flex min-h-10 flex-[1_1_200px] cursor-pointer items-center gap-3">
                        <input
                          type="checkbox"
                          className="size-4"
                          checked={t.enabled}
                          onChange={() => update({ enabled: !t.enabled })}
                        />
                        <span className="font-medium">{name}</span>
                        <Spec>{agent?.name}</Spec>
                      </label>
                      <TypeSelect
                        s={s}
                        label={`Type for ${name} on ${agent?.name ?? 'agent'}`}
                        value={t}
                        onChange={update}
                      />
                      <HarnessSelect
                        s={s}
                        label={`Agent for ${name}`}
                        value={t.agentId}
                        onChange={(agentId) => update({ agentId })}
                      />
                      <Button
                        variant="text"
                        size="sm"
                        aria-label={`Remove ${name} on ${agent?.name ?? 'agent'}`}
                        onClick={() => setTeam(team.filter((x) => x.key !== t.key))}
                      >
                        <CloseIcon size={14} />
                      </Button>
                    </div>
                  )
                })}
                {team.length === 0 ? (
                  <p className="m-0 border-b border-line-subtle px-3 py-3 text-ink-muted">
                    No agents on this mission yet.
                  </p>
                ) : null}
              </div>
              {firstChoice(s) ? (
                <div>
                  <Button
                    variant="text"
                    size="sm"
                    onClick={() => {
                      const c = firstChoice(s)
                      if (c) setTeam([...team, { ...c, key: rowKey(), enabled: true }])
                    }}
                  >
                    + Add agent
                  </Button>
                </div>
              ) : null}
              <div>
                <Button
                  variant="text"
                  size="sm"
                  onClick={() => {
                    setCustom(false)
                    setEdited(false)
                  }}
                >
                  Let Astra pick the team
                </Button>
              </div>
            </>
          ) : roster.length === 0 ? (
            <p className="m-0 border-y border-line-subtle px-3 py-3 text-ink-muted">
              No agents are connected yet.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-line-subtle px-3 py-3">
              <div className="flex flex-[1_1_320px] flex-col gap-1">
                <span>
                  {only
                    ? `Every role runs on ${only.name}, whatever the shape.`
                    : `Astra picks the team from your ${roster.length} connected ${roster.length === 1 ? 'agent' : 'agents'}.`}
                </span>
                {seats.length > 0 ? (
                  <Spec aria-label="Likely team">
                    {shape === 'auto' ? 'Likely: ' : `${shapeInfo[shape].label}: `}
                    {seats.map((t) => `${roleName[t.role]} ${t.agent.name}`).join(' → ')}
                  </Spec>
                ) : null}
              </div>
              <Button variant="outline" size="sm" onClick={customise}>
                Customize
              </Button>
            </div>
          )}
          {claude.agent && !custom ? (
            <Check checked={claude.on} onChange={claude.setOn}>
              Run every seat on {claude.agent.name}
            </Check>
          ) : null}
        </section>

        <section className="flex flex-col gap-6">
          <button
            type="button"
            className="flex cursor-pointer items-center justify-between border-0 border-t border-line bg-transparent px-0 pt-4 text-left text-ink"
            aria-expanded={options}
            onClick={() => setOptions((o) => !o)}
          >
            <Eyebrow as="span">Options</Eyebrow>
            <Spec>
              {workModeInfo[workMode].label} · {repo?.name ?? 'no repository'} · {branch || branchPlaceholder}{' '}
              {options ? '−' : '+'}
            </Spec>
          </button>
          {options ? (
            <>
              <fieldset className="m-0 border-0 p-0">
                <legend className="mb-3 p-0 text-kicker uppercase text-ink-muted">Agents may</legend>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {workModes.map((w) => (
                    <RadioCard
                      key={w}
                      name="work"
                      checked={workMode === w}
                      onChange={() => setWorkMode(w)}
                      title={workModeInfo[w].label}
                      description={workModeInfo[w].description}
                    />
                  ))}
                </div>
              </fieldset>

              <section className="flex flex-col gap-3">
                <Eyebrow as="h2">Workspace</Eyebrow>
                <div className="flex flex-wrap gap-3">
                  <Field label="Repository" className="flex-[1_1_280px]">
                    {(id) => (
                      <Select id={id} mono value={ui.repoId} onChange={(e) => ui.setRepoId(e.target.value)}>
                        {Object.values(s.repositories).map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  <Field label="Branch" className="flex-[1_1_280px]">
                    {(id) => (
                      <TextInput
                        id={id}
                        mono
                        value={branch}
                        placeholder={branchPlaceholder}
                        onChange={(e) => setBranch(e.target.value)}
                      />
                    )}
                  </Field>
                </div>
              </section>

              <section className="flex flex-col gap-3">
                <Eyebrow as="h2">People</Eyebrow>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1">
                    {[s.people[s.me], ...Object.keys(people).map((id) => s.people[id])].map((p) =>
                      p ? <Avatar key={p.id} initials={p.initials} name={p.name} /> : null,
                    )}
                  </div>
                  <span className="grow text-ink-muted">{summary}</span>
                  <button
                    type="button"
                    className={`${inlineLinkClass} border-0 bg-transparent p-0`}
                    aria-expanded={managing}
                    onClick={() => setManaging((m) => !m)}
                  >
                    Manage →
                  </button>
                </div>
                {managing ? (
                  <ul className="m-0 list-none border-t border-line p-0">
                    {Object.entries(people).map(([id, access]) => (
                      <li
                        key={id}
                        className="flex min-h-12 items-center gap-3 border-b border-line-subtle px-3"
                      >
                        <span className="grow">{s.people[id]?.name}</span>
                        <Select
                          size="sm"
                          aria-label={`Access for ${s.people[id]?.name}`}
                          value={access}
                          onChange={(e) => setPeople({ ...people, [id]: e.target.value as Access })}
                        >
                          <option value="steer">Can steer</option>
                          <option value="watch">Can watch</option>
                        </Select>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            </>
          ) : null}
        </section>

        {onHost ? <RunsOnHost host={onHost} error={placeError} /> : null}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-t border-line pt-6">
          <Button className="px-6" onClick={start} disabled={!ready}>
            Start mission →
          </Button>
          <span className="flex-[1_1_280px] text-ink-muted">
            {workMode === 'build'
              ? 'Agents work on the branch and ask before they run a command outside it.'
              : 'Agents only read the code and answer. Send /build in the thread to let them change it.'}
          </span>
        </div>
      </main>
    </Page>
  )
}
