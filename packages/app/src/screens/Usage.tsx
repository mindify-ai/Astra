// Who uses Astra, how much and for what: the sync server's own counts, for the people who run it. The numbers and
// their rules come from the relay (crates/astra-server/src/usage.rs); this only draws them.

import {
  explainUsageError,
  formatCredit,
  USAGE_RANGES,
  type UsageCohort,
  type UsageRange,
  type UsageReport,
} from '@astra/client'
import { Button, cx, formatAmount, Meter, SectionHeading, SeriesChart } from '@astra/ui'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { type HostCapabilities, useHost, usePlatform } from '../context'
import { AppHeader, Page } from '../shell/AppHeader'
import { PageIntro } from '../shell/PageIntro'

/** A UTC day (`YYYY-MM-DD`) in words. Days are the relay's, so they are never moved to this device's time zone. */
const dayWords = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
const fullDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })

const percent = (part: number, of: number) => (of > 0 ? `${Math.round((part / of) * 100)}%` : '–')
const people = (n: number) => `${formatAmount(n)} ${n === 1 ? 'person' : 'people'}`

/** What an action is called; one without a name here reads as its own words ("setWorkMode" → "Set work mode"). */
const ACTIONS: Record<string, string> = {
  'command:addAgent': 'Added an agent to a mission',
  'command:approve': 'Approved a request',
  'command:archiveMission': 'Archived a mission',
  'command:connectAgent': 'Connected an agent',
  'command:deny': 'Denied a request',
  'command:merge': 'Asked for a merge',
  'command:pause': 'Paused an agent',
  'command:resume': 'Resumed an agent',
  'command:sendMessage': 'Sent a message to agents',
  'command:startMission': 'Launched a mission',
  'command:switchAgent': 'Switched an agent',
  'command:takeSteering': 'Took over steering',
  'command:testAgent': 'Tested an agent',
  'patch:noteBlock': 'Edited a note',
  'put:mcpServer': 'Added or changed an MCP server',
  'put:message': 'Wrote a message',
  'put:mission': 'Created a mission',
  'put:missionAgent': 'Put an agent on a mission',
  'put:note': 'Created a note',
  'put:noteBlock': 'Wrote in a note',
  'put:repository': 'Added a repository',
  'put:skill': 'Added or changed a skill',
}
const VERBS: Record<string, string> = { put: 'Added', patch: 'Changed', delete: 'Deleted' }

export function actionName(action: string): string {
  const known = ACTIONS[action]
  if (known) return known
  const [type = '', what = ''] = action.split(':')
  const words = what.replace(/([A-Z])/g, ' $1').toLowerCase()
  const verb = VERBS[type]
  return verb ? `${verb}: ${words}` : words.charAt(0).toUpperCase() + words.slice(1)
}

const PLANS: Record<string, string> = { free: 'Free', trial: 'Trial', sync: 'Sync', pro: 'Pro', max: 'Max' }
const planName = (plan: string) => PLANS[plan] ?? plan
const TOPOLOGIES: Record<string, string> = {
  solo: 'Solo',
  pipeline: 'Pipeline',
  swarm: 'Swarm',
  race: 'Race',
  loop: 'Review loop',
  undecided: 'Not decided',
}

function Section({
  title,
  note,
  children,
  className,
}: {
  title: string
  note?: ReactNode
  children: ReactNode
  className?: string
}) {
  const id = `usage-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`
  return (
    <section aria-labelledby={id} className={cx('flex min-w-0 flex-col gap-4', className)}>
      <div className="flex flex-col gap-1">
        <SectionHeading id={id}>{title}</SectionHeading>
        {note ? <p className="m-0 text-body-sm text-ink-muted">{note}</p> : null}
      </div>
      {children}
    </section>
  )
}

const Nothing = ({ children }: { children: ReactNode }) => (
  <p className="m-0 text-body-sm text-ink-muted">{children}</p>
)

function Figure({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 bg-surface p-4">
      <dt className="text-spec font-mono uppercase text-ink-muted">{label}</dt>
      <dd className="m-0 text-metric-sm tabular-nums">{value}</dd>
      <dd className="m-0 text-body-sm text-ink-muted">{note}</dd>
    </div>
  )
}

function Figures({ r }: { r: UsageReport }) {
  const was = (n: string) => `${n} in the ${r.days} days before`
  return (
    <dl className="m-0 grid grid-cols-2 gap-px border border-line bg-line lg:grid-cols-3">
      <Figure
        label="People"
        value={formatAmount(r.people)}
        note={`${formatAmount(r.now.newPeople)} new, ${was(formatAmount(r.before.newPeople))}`}
      />
      <Figure
        label="Weekly active"
        value={formatAmount(r.activeWeek)}
        note={`${formatAmount(r.activeDay)} today, ${formatAmount(r.activeMonth)} in 30 days`}
      />
      <Figure
        label="Missions"
        value={formatAmount(r.now.missions)}
        note={was(formatAmount(r.before.missions))}
      />
      <Figure label="Merges" value={formatAmount(r.now.merges)} note={was(formatAmount(r.before.merges))} />
      <Figure
        label="Messages"
        value={formatAmount(r.now.messages)}
        note={was(formatAmount(r.before.messages))}
      />
      <Figure
        label="Astra credit"
        value={formatCredit(r.now.creditMicros)}
        note={was(formatCredit(r.before.creditMicros))}
      />
    </dl>
  )
}

/** Amounts by name, each with a bar against the largest. */
function Bars({
  rows,
  max,
}: {
  rows: { name: string; value: number; words: string }[]
  /** What a full bar stands for; the largest row unless given. */
  max?: number
}) {
  const top = max ?? Math.max(1, ...rows.map((r) => r.value))
  return (
    <ul className="m-0 flex list-none flex-col gap-3 p-0">
      {rows.map((r) => (
        <li key={r.name} className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-4 text-body-sm">
            <span className="min-w-0">{r.name}</span>
            <span className="shrink-0 tabular-nums text-ink-muted">{r.words}</span>
          </div>
          <Meter value={r.value} max={top} label={r.name} valueText={r.words} />
        </li>
      ))}
    </ul>
  )
}

/** How strongly a share is tinted: five steps of ink over the page, so it follows every theme. */
const shade = (part: number, of: number) => {
  const share = of > 0 ? part / of : 0
  return share === 0
    ? ''
    : share < 0.25
      ? 'bg-ink/10'
      : share < 0.5
        ? 'bg-ink/16'
        : share < 0.75
          ? 'bg-ink/22'
          : 'bg-ink/28'
}

const cellClass = 'border-b border-line-subtle px-3 py-2 text-left font-normal whitespace-nowrap'
const headClass =
  'border-b border-line px-3 py-2 text-left font-mono text-spec whitespace-nowrap uppercase text-ink-muted'

function Retention({ cohorts }: { cohorts: UsageCohort[] }) {
  const joined = cohorts.filter((c) => c.people > 0)
  if (joined.length === 0) return <Nothing>Nobody has joined in the last eight weeks.</Nothing>
  const weeks = Math.max(...joined.map((c) => c.active.length))
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a wide table is scrolled with the keyboard
    <section className="overflow-x-auto" tabIndex={0} aria-label="Weekly retention">
      <table className="w-full border-collapse text-body-sm tabular-nums">
        <thead>
          <tr>
            <th scope="col" className={headClass}>
              Joined
            </th>
            <th scope="col" className={headClass}>
              People
            </th>
            {Array.from({ length: weeks }, (_, w) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the index is the week
              <th key={w} scope="col" className={headClass}>
                Week {w}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {joined.map((c) => (
            <tr key={c.week}>
              <th scope="row" className={cellClass}>
                {dayWords(c.week)}
              </th>
              <td className={cellClass}>{formatAmount(c.people)}</td>
              {Array.from({ length: weeks }, (_, w) => {
                const n = c.active[w]
                return (
                  <td
                    // biome-ignore lint/suspicious/noArrayIndexKey: the index is the week
                    key={w}
                    title={n === undefined ? undefined : `${formatAmount(n)} of ${people(c.people)} active`}
                    className={cx(cellClass, n !== undefined && shade(n, c.people))}
                  >
                    {n === undefined ? '' : percent(n, c.people)}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

function PeopleTable({ r }: { r: UsageReport }) {
  if (r.list.length === 0) return <Nothing>Nobody has signed in yet.</Nothing>
  return (
    <>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a wide table is scrolled with the keyboard */}
      <section className="overflow-x-auto" tabIndex={0} aria-label="People and their usage">
        <table className="w-full border-collapse text-body-sm tabular-nums">
          <thead>
            <tr>
              {[
                'Person',
                'Plan',
                'Joined',
                'Last active',
                'Active days',
                'Missions',
                'Merges',
                'Messages',
                'Credit',
              ].map((h) => (
                <th key={h} scope="col" className={headClass}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {r.list.map((p) => (
              <tr key={p.id}>
                <th scope="row" className={cellClass}>
                  <span className="block max-w-[28ch] truncate">{p.name || p.id}</span>
                  {/* As it is written in ASTRA_ADMINS, where capitals count. */}
                  <span className="block max-w-[28ch] truncate font-mono text-spec text-ink-muted">
                    {p.id}
                  </span>
                </th>
                <td className={cellClass}>{planName(p.plan)}</td>
                <td className={cellClass}>{fullDay(p.joinedAt.slice(0, 10))}</td>
                <td className={cellClass}>{p.lastActive ? fullDay(p.lastActive) : 'Never'}</td>
                <td className={cellClass}>{formatAmount(p.activeDays)}</td>
                <td className={cellClass}>{formatAmount(p.missions)}</td>
                <td className={cellClass}>{formatAmount(p.merges)}</td>
                <td className={cellClass}>{formatAmount(p.messages)}</td>
                <td className={cellClass}>{formatCredit(p.creditMicros)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {r.people > r.list.length ? (
        <Nothing>
          The {formatAmount(r.list.length)} most recently active of {people(r.people)}.
        </Nothing>
      ) : null}
    </>
  )
}

function Report({ r }: { r: UsageReport }) {
  const x = r.daily.map((_, i) => i)
  const day = (i: number) => dayWords(r.daily[Math.round(i)]?.day ?? r.daily[0]?.day ?? '')
  const f = r.funnel
  const step = (name: string, n: number) => ({
    name,
    value: n,
    words: `${formatAmount(n)} · ${percent(n, f.joined)}`,
  })
  return (
    <>
      <Figures r={r} />
      <div className="grid gap-x-12 gap-y-12 lg:grid-cols-2">
        <Section title="People a day">
          <SeriesChart
            label="People a day"
            x={x}
            xName="Day"
            formatX={day}
            whole
            series={[
              { name: 'Active', values: r.daily.map((d) => d.activePeople) },
              { name: 'New', values: r.daily.map((d) => d.newPeople) },
            ]}
          />
        </Section>
        <Section title="Work a day">
          <SeriesChart
            label="Work a day"
            x={x}
            xName="Day"
            formatX={day}
            whole
            series={[
              { name: 'Messages', values: r.daily.map((d) => d.messages) },
              { name: 'Missions', values: r.daily.map((d) => d.missions) },
              { name: 'Merges', values: r.daily.map((d) => d.merges) },
            ]}
          />
        </Section>
        <Section
          title="From joining to merging"
          note={`The ${people(f.joined)} who joined in this range, and how far they got.`}
        >
          {f.joined === 0 ? (
            <Nothing>Nobody joined in this range.</Nothing>
          ) : (
            <Bars
              max={f.joined}
              rows={[
                step('Joined', f.joined),
                step('Did something', f.active),
                step('Created a mission', f.startedMission),
                step('Merged a result', f.merged),
              ]}
            />
          )}
        </Section>
        <Section title="Plans" note="How everyone's plan stands now.">
          {r.plans.length === 0 ? (
            <Nothing>Nobody has signed in yet.</Nothing>
          ) : (
            <Bars
              max={r.people}
              rows={r.plans.map((p) => ({
                name: planName(p.name),
                value: p.people,
                words: `${formatAmount(p.people)} · ${percent(p.people, r.people)}`,
              }))}
            />
          )}
        </Section>
      </div>
      <Section
        title="Coming back"
        note="People by the week they joined, and the share active in each week after. The last week in a row is not over yet."
      >
        <Retention cohorts={r.cohorts} />
      </Section>
      <div className="grid gap-x-12 gap-y-12 lg:grid-cols-2">
        <Section title="What people do" note="By how many of the people active in this range did it.">
          {r.actions.length === 0 ? (
            <Nothing>Nobody did anything in this range.</Nothing>
          ) : (
            <Bars
              max={r.now.activePeople}
              rows={r.actions.slice(0, 10).map((a) => ({
                name: actionName(a.name),
                value: a.people,
                words: `${people(a.people)} · ${formatAmount(a.count)} ${a.count === 1 ? 'time' : 'times'}`,
              }))}
            />
          )}
        </Section>
        <div className="flex flex-col gap-12">
          <Section title="How missions are organised">
            {r.topologies.length === 0 ? (
              <Nothing>No missions in this range.</Nothing>
            ) : (
              <Bars
                rows={r.topologies.map((t) => ({
                  name: TOPOLOGIES[t.name] ?? t.name,
                  value: t.count,
                  words: `${formatAmount(t.count)} · ${people(t.people)}`,
                }))}
              />
            )}
          </Section>
          <Section title="Models on Astra credit">
            {r.models.length === 0 ? (
              <Nothing>No Astra credit was spent in this range.</Nothing>
            ) : (
              <Bars
                rows={r.models.map((m) => ({
                  name: m.model,
                  value: m.costMicros,
                  words: `${formatCredit(m.costMicros)} · ${formatAmount(m.tokens, true)} tokens · ${people(m.people)}`,
                }))}
              />
            )}
          </Section>
        </div>
      </div>
      <Section title="Everyone" note="Counts are for the range; last active is whenever it was.">
        <PeopleTable r={r} />
      </Section>
      <p className="m-0 max-w-[680px] text-body-sm text-ink-muted">
        Counted {new Date(r.generatedAt).toLocaleString()} from the sync server's database, in UTC days. Work
        by people who are not signed in, or whose workspace does not sync, never reaches it. No goals,
        messages or code are read.
      </p>
    </>
  )
}

function Ranges({ days, onChange }: { days: UsageRange; onChange: (d: UsageRange) => void }) {
  const { layout } = usePlatform()
  return (
    <fieldset className="m-0 flex w-fit rounded-sm border border-line-strong p-0">
      <legend className="sr-only">Range</legend>
      {USAGE_RANGES.map((d) => (
        <button
          key={d}
          type="button"
          aria-pressed={d === days}
          onClick={() => onChange(d)}
          className={cx(
            'border-0 px-4 text-label uppercase',
            layout === 'mobile' ? 'h-11' : 'h-8',
            d === days ? 'bg-invert text-on-invert' : 'bg-transparent text-ink',
          )}
        >
          {d} days
        </button>
      ))}
    </fieldset>
  )
}

function Dashboard({ usage }: { usage: NonNullable<HostCapabilities['usage']> }) {
  const [days, setDays] = useState<UsageRange>(30)
  const [report, setReport] = useState<UsageReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // Only the newest read counts: a slow answer for another range is dropped.
  const reads = useRef(0)
  const read = useCallback(() => {
    const id = ++reads.current
    setLoading(true)
    usage
      .report(days)
      .then(
        (r) => {
          if (id !== reads.current) return
          setReport(r)
          setError(null)
        },
        (e: unknown) => {
          if (id === reads.current) setError(explainUsageError(e))
        },
      )
      .finally(() => {
        if (id === reads.current) setLoading(false)
      })
  }, [usage, days])
  useEffect(() => {
    read()
    return () => {
      reads.current++
    }
  }, [read])
  return (
    <>
      <div className="flex flex-wrap items-center gap-4">
        <Ranges days={days} onChange={setDays} />
        <Button variant="outline" size="sm" onClick={read} disabled={loading}>
          Refresh
        </Button>
        <span role="status" className="text-body-sm text-ink-muted">
          {loading ? 'Counting…' : ''}
        </span>
      </div>
      {error ? (
        <p role="alert" className="m-0 text-body-sm text-danger">
          {error}
        </p>
      ) : null}
      {/* The last range read stays, dimmed, until the one asked for is here. */}
      {report ? (
        <div
          aria-busy={loading}
          className={cx('flex flex-col gap-12', (loading || report.days !== days) && 'opacity-60')}
        >
          <Report r={report} />
        </div>
      ) : null}
    </>
  )
}

/** The Usage screen, on desktop and phones (where its columns stack). */
export function Usage() {
  const { usage } = useHost()
  const { layout } = usePlatform()
  return (
    <Page header={<AppHeader title="Usage" />}>
      <div
        className={cx(
          'mx-auto box-border flex w-full max-w-[1200px] flex-col gap-8',
          layout === 'mobile' ? 'px-4 pt-6 pb-10' : 'px-12 py-10',
        )}
      >
        <PageIntro title="Usage">
          <p className="m-0 text-body text-ink-muted">Who uses Astra, how much, and for what.</p>
        </PageIntro>
        {usage ? (
          <Dashboard usage={usage} />
        ) : usage === undefined ? (
          <Nothing>
            Only this sync server's admins can see usage, in the web app. Its owner names them in
            ASTRA_ADMINS.
          </Nothing>
        ) : null}
      </div>
    </Page>
  )
}
