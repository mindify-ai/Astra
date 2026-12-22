import { cx } from '@astra/ui'
import type { OnboardingStep } from './Onboarding'

const captions: Record<OnboardingStep, string> = {
  account: 'You set the goal, and you decide what merges.',
  project: 'Main is your project. It changes only when you merge.',
  mission: 'Each agent works on its own branch.',
}

/** The branches: where each runs, and how it ends. The middle one is merged; the others are kept. */
const BRANCHES = [
  { x: 176, label: 'BUILDER A', end: 384, commits: [236, 292, 340] },
  { x: 288, label: 'BUILDER B', end: 420, commits: [224, 268, 324, 376] },
  { x: 400, label: 'TESTER', end: 360, commits: [252, 312] },
] as const
const MAIN = 64
const FORK = 104
const MERGE = 488

/**
 * How Astra works, as the git graph it makes: a goal on main, a branch for each agent, one of them merged by you.
 * The part the current step is about carries the signal. Drawn for the eye; the step's own words say the same.
 */
export function BranchDiagram({
  step,
  bare = false,
  className,
}: {
  step: OnboardingStep
  /** Only the drawing, where the words around it already say it. */
  bare?: boolean
  className?: string
}) {
  const on = (s: OnboardingStep) => step === s
  const line = (lit: boolean) => (lit ? 'stroke-signal' : 'stroke-line-strong')
  const words = (lit: boolean) => (lit ? 'fill-signal' : 'fill-ink-muted')
  return (
    <figure aria-hidden="true" className={cx('m-0 flex flex-col gap-6', className)}>
      <svg
        viewBox="0 0 480 592"
        fill="none"
        className="h-auto w-full font-mono text-[11px] tracking-[0.08em]"
      >
        <path d={`M${MAIN} 16V576`} strokeWidth={on('project') ? 2 : 1.5} className={line(on('project'))} />
        <text x={MAIN - 16} y={572} textAnchor="end" className={words(on('project'))}>
          MAIN
        </text>
        {BRANCHES.map((b, i) => {
          const merged = i === 1
          return (
            <g key={b.label}>
              <path
                d={`M${MAIN} ${FORK}C${MAIN} ${FORK + 56} ${b.x} ${FORK + 16} ${b.x} ${FORK + 80}V${b.end}`}
                strokeWidth={1.5}
                className={cx(line(on('mission')), on('mission') && 'astra-flow')}
                strokeDasharray={on('mission') ? '6 6' : undefined}
              />
              {merged ? (
                <path
                  d={`M${b.x} ${b.end}C${b.x} ${b.end + 52} ${MAIN} ${b.end + 16} ${MAIN} ${MERGE}`}
                  strokeWidth={1.5}
                  className={line(on('account'))}
                />
              ) : (
                <>
                  <circle cx={b.x} cy={b.end + 5} r={5} strokeWidth={1.5} className="stroke-line-strong" />
                  <text x={b.x + 14} y={b.end + 9} className="fill-ink-muted">
                    KEPT
                  </text>
                </>
              )}
              {b.commits.map((y) => (
                <circle
                  key={y}
                  cx={b.x}
                  cy={y}
                  r={3.5}
                  className={on('mission') ? 'fill-signal' : 'fill-ink-muted'}
                />
              ))}
              <text x={b.x + 14} y={FORK + 88} className={on('mission') ? 'fill-ink' : 'fill-ink-muted'}>
                {b.label}
              </text>
            </g>
          )
        })}
        {[
          { y: FORK, label: 'YOU SET A GOAL' },
          { y: MERGE, label: 'YOU MERGE' },
        ].map((n) => (
          <g key={n.y}>
            <circle
              cx={MAIN}
              cy={n.y}
              r={7}
              strokeWidth={2}
              className={cx('fill-surface-alt', on('account') ? 'stroke-signal' : 'stroke-ink')}
            />
            <text
              x={MAIN + 22}
              y={n.y - (n.y === FORK ? 14 : -20)}
              className={on('account') ? 'fill-ink' : 'fill-ink-muted'}
            >
              {n.label}
            </text>
          </g>
        ))}
      </svg>
      {bare ? null : <figcaption className="text-body-sm text-ink-muted">{captions[step]}</figcaption>}
    </figure>
  )
}
