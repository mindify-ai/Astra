import {
  type ButtonVariant,
  buttonClass,
  cx,
  Eyebrow,
  inlineLinkClass,
  KVList,
  MobileTopBar,
  Spec,
  Status,
} from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useAstraState, usePlatform, useUi } from '../context'
import { MobileFrame, useLinkRenderer } from '../mobile/MobileShell'
import {
  type GuideProgress,
  type GuideStep,
  guideProgress,
  type StepTarget,
  stepTarget,
  targetPath,
  useGuideHidden,
} from '../onboarding'
import { AppHeader, Page } from '../shell/AppHeader'
import { paletteShortcut } from '../shell/CommandPalette'

const pad = (n: number) => String(n).padStart(2, '0')

/** One segment per step: done steps filled, the rest a hairline. Monochrome: progress is not a signal. */
export function GuideMeter({ progress, className }: { progress: GuideProgress; className?: string }) {
  return (
    <div
      role="progressbar"
      aria-label="Getting started progress"
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={progress.done}
      aria-valuetext={`${progress.done} of ${progress.total} steps done`}
      className={cx('flex gap-1', className)}
    >
      {progress.steps.map(({ step, done }) => (
        <span key={step.id} className={cx('h-1 flex-1', done ? 'bg-ink' : 'bg-line')} />
      ))}
    </div>
  )
}

/** Done, next, or still to do: a dot and a word. */
function StepStatus({ done, next }: { done: boolean; next: boolean }) {
  if (done) return <Status tone="success">Done</Status>
  if (next) return <Status tone="working">Up next</Status>
  return <Status tone="idle">To do</Status>
}

/** The step's button: a router link, or the share panel for the teammate step. */
export function StepAction({
  target,
  label,
  variant,
  size = 'sm',
}: {
  target: StepTarget
  label: string
  variant: ButtonVariant
  size?: 'sm' | 'md'
}) {
  const ui = useUi()
  const cls = buttonClass(variant, size)
  const text = `${label} →`
  if ('share' in target)
    return (
      <button type="button" className={cls} onClick={() => ui.openShare(target.share)} aria-haspopup="dialog">
        {text}
      </button>
    )
  if ('missionId' in target)
    return (
      <Link to={target.to} params={{ missionId: target.missionId }} className={cls}>
        {text}
      </Link>
    )
  return (
    <Link to={target.to} className={cls}>
      {text}
    </Link>
  )
}

function StepBody({ step, compact }: { step: GuideStep; compact?: boolean }) {
  return (
    <>
      <p className={cx('m-0 text-ink-muted', !compact && 'max-w-[640px]')}>{step.why}</p>
      <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 marker:font-mono marker:text-ink-muted">
        {step.how.map((h) => (
          <li key={h} className="pl-1">
            {h}
          </li>
        ))}
      </ol>
      <p className="m-0 flex gap-3 text-ink-muted">
        <Spec className="shrink-0 pt-0.5 text-ink">Tip</Spec>
        <span>{step.tip}</span>
      </p>
    </>
  )
}

/** Shortcuts worth learning on day one; the modifier follows the platform. */
function useShortcuts() {
  const { platform } = usePlatform()
  const mac = platform === 'mac' || platform === 'ios'
  const mod = mac ? '⌘' : 'CTRL'
  return [
    { k: 'Go to anything, run any action', v: paletteShortcut(mac) },
    { k: 'Start the mission you are typing', v: `${mod} ENTER` },
    { k: 'Open Settings', v: mac ? '⌘,' : 'CTRL ,' },
    { k: 'Show or hide the terminal (desktop app)', v: 'CTRL `' },
    { k: 'Address one agent in a thread', v: '@' },
    { k: 'Ask a side question without interrupting', v: '/BTW' },
  ]
}

const CONCEPTS = [
  { k: 'Mission', v: 'One goal for your agents, on one repository and branch.' },
  {
    k: 'Auto',
    v: 'Astra reads the goal, picks one of five shapes for the agents and builds the team. It asks you when it is not sure.',
  },
  { k: 'Solo', v: 'One agent does the whole thing.' },
  { k: 'Pipeline', v: 'Agents take roles (plan, build, test, review) and work one after another.' },
  { k: 'Swarm', v: 'A planner slices the work; builders take a slice each, in parallel.' },
  { k: 'Race', v: 'Each builder attempts the whole goal; you pick the best result.' },
  { k: 'Review loop', v: 'A builder and a reviewer go rounds until the work passes.' },
  { k: 'Needs you', v: 'Approvals and choices waiting on you, on every device.' },
  {
    k: 'Runner node',
    v: 'The machine that runs agents and keeps their keys: this app, or astrad on a server.',
  },
  { k: 'Steer', v: 'Message agents mid-mission to change course without starting over.' },
]

/** Getting started: a step-by-step tutorial whose steps tick themselves off as you do them. */
export function Guide() {
  const s = useAstraState()
  const ui = useUi()
  const progress = guideProgress(s)
  const [hidden, setHidden] = useGuideHidden()
  const shortcuts = useShortcuts()
  const allDone = progress.next === null
  return (
    <Page header={<AppHeader nav={null} />}>
      <main className="mx-auto box-border flex w-full max-w-[1056px] flex-col px-6 pt-16 pb-16 sm:px-12">
        <Eyebrow>Getting started</Eyebrow>
        <h1 className="m-0 mt-6 text-display-md uppercase">Learn Astra in {progress.total} steps.</h1>
        <p className="m-0 mt-6 max-w-[640px] text-lead text-ink-muted">
          Each step takes a minute or two. Steps tick themselves off as you do them, on any device.
        </p>

        <div className="mt-10 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Spec>
              {progress.done} of {progress.total} done
            </Spec>
            <button
              type="button"
              className={buttonClass('text', 'sm')}
              onClick={() => setHidden(!hidden)}
              aria-pressed={!hidden}
            >
              {hidden ? 'Show on Home' : 'Hide from Home'}
            </button>
          </div>
          <GuideMeter progress={progress} />
          {allDone ? (
            <p role="status" className="m-0 mt-2">
              <Status tone="success">Every step done. You know your way around Astra.</Status>
            </p>
          ) : null}
        </div>

        <ol className="m-0 mt-10 flex list-none flex-col p-0">
          {progress.steps.map(({ step, done }, i) => {
            const isNext = progress.next?.id === step.id
            return (
              <li
                key={step.id}
                aria-current={isNext ? 'step' : undefined}
                className="grid grid-cols-[48px_1fr] gap-x-6 border-t border-line py-8 last:border-b sm:grid-cols-[72px_1fr]"
              >
                <span
                  aria-hidden="true"
                  className={cx('font-mono text-metric-sm', done || isNext ? 'text-ink' : 'text-ink-muted')}
                >
                  {pad(i + 1)}
                </span>
                <div className="flex min-w-0 flex-col gap-3">
                  <StepStatus done={done} next={isNext} />
                  <h2 className="m-0 text-heading">
                    <span className="sr-only">Step {i + 1}: </span>
                    {step.title}
                  </h2>
                  <StepBody step={step} />
                  <div className="mt-2">
                    <StepAction
                      target={stepTarget(s, step.id, ui.repoId)}
                      label={step.cta}
                      variant={isNext ? 'primary' : 'outline'}
                    />
                  </div>
                </div>
              </li>
            )
          })}
        </ol>

        <div className="mt-16 flex flex-wrap gap-x-12 gap-y-10">
          <section className="flex min-w-0 flex-[1_1_360px] flex-col gap-4">
            <Eyebrow as="h2">How it fits together</Eyebrow>
            <dl className="m-0 flex flex-col">
              {CONCEPTS.map((c) => (
                <div key={c.k} className="flex flex-col gap-1 border-t border-line py-3 last:border-b">
                  <dt className="text-label uppercase">{c.k}</dt>
                  <dd className="m-0 text-ink-muted">{c.v}</dd>
                </div>
              ))}
            </dl>
          </section>
          <section className="flex min-w-0 flex-[1_1_360px] flex-col gap-4">
            <Eyebrow as="h2">Shortcuts</Eyebrow>
            <KVList
              dense
              items={shortcuts.map((x) => ({ k: x.k, v: <Spec className="text-ink">{x.v}</Spec> }))}
            />
            <p className="m-0 text-ink-muted">Find this guide again from the command palette or Settings.</p>
          </section>
        </div>
      </main>
    </Page>
  )
}

/** Getting started on phones: the same steps, one column, plain-path links. */
export function MobileGuide() {
  const s = useAstraState()
  const ui = useUi()
  const { mobileVariant } = usePlatform()
  const render = useLinkRenderer()
  const progress = guideProgress(s)
  const [hidden, setHidden] = useGuideHidden()
  return (
    <MobileFrame
      top={
        <MobileTopBar
          variant={mobileVariant}
          title="Getting started"
          back={{ to: '/', label: 'Home' }}
          renderLink={render}
        />
      }
      className="flex flex-col gap-5 px-4 pt-2 pb-[max(env(safe-area-inset-bottom),24px)]"
    >
      <div className="flex flex-col gap-3">
        <h1 className="m-0 text-display-sm uppercase">Learn Astra in {progress.total} steps.</h1>
        <p className="m-0 text-ink-muted">Steps tick themselves off as you do them, on any device.</p>
        <div className="flex items-center justify-between gap-3">
          <Spec>
            {progress.done} of {progress.total} done
          </Spec>
          <button
            type="button"
            className={buttonClass('text', 'touchSm')}
            onClick={() => setHidden(!hidden)}
            aria-pressed={!hidden}
          >
            {hidden ? 'Show on Home' : 'Hide from Home'}
          </button>
        </div>
        <GuideMeter progress={progress} />
      </div>
      <ol className="m-0 flex list-none flex-col p-0">
        {progress.steps.map(({ step, done }, i) => {
          const isNext = progress.next?.id === step.id
          const target = stepTarget(s, step.id, ui.repoId)
          return (
            <li
              key={step.id}
              aria-current={isNext ? 'step' : undefined}
              className="flex flex-col gap-3 border-t border-line py-5 last:border-b"
            >
              <div className="flex items-center justify-between gap-3">
                <Spec aria-hidden="true">{pad(i + 1)}</Spec>
                <StepStatus done={done} next={isNext} />
              </div>
              <h2 className="m-0 text-heading">
                <span className="sr-only">Step {i + 1}: </span>
                {step.title}
              </h2>
              <StepBody step={step} compact />
              {'share' in target ? (
                <button
                  type="button"
                  className={buttonClass(isNext ? 'primary' : 'outline', 'touchSm')}
                  onClick={() => ui.openShare(target.share)}
                >
                  {step.cta} →
                </button>
              ) : (
                render({
                  to: targetPath(target),
                  className: buttonClass(isNext ? 'primary' : 'outline', 'touchSm'),
                  children: `${step.cta} →`,
                })
              )}
            </li>
          )
        })}
      </ol>
    </MobileFrame>
  )
}

/**
 * Home's Getting started card: how far you've got and the one thing to do next. Hides itself when every step is
 * done, or when you hide it (it stays a click away in the guide).
 */
export function GettingStartedCard({ mobile }: { mobile?: boolean }) {
  const s = useAstraState()
  const ui = useUi()
  const render = useLinkRenderer()
  const [hidden, setHidden] = useGuideHidden()
  const progress = guideProgress(s)
  const next = progress.next
  if (hidden || !next) return null
  const target = stepTarget(s, next.id, ui.repoId)
  const size = mobile ? 'touchSm' : 'sm'
  return (
    <section
      aria-labelledby="getting-started-title"
      className={cx(
        'flex flex-col gap-4 rounded-sm border border-line bg-surface-raised',
        mobile ? 'p-4' : 'mt-8 p-5',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Eyebrow as="h2" id="getting-started-title">
          Getting started · {progress.done} of {progress.total}
        </Eyebrow>
        <button
          type="button"
          className={buttonClass('text', mobile ? 'touchSm' : 'sm')}
          onClick={() => setHidden(true)}
          aria-label="Hide getting started"
        >
          Hide
        </button>
      </div>
      <GuideMeter progress={progress} />
      <div className="flex flex-col gap-1">
        <Status tone="working">Up next</Status>
        <p className="m-0 text-heading">{next.title}</p>
        <p className="m-0 max-w-[640px] text-ink-muted">{next.why}</p>
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        {mobile ? (
          'share' in target ? (
            <button
              type="button"
              className={buttonClass('primary', size)}
              onClick={() => ui.openShare(target.share)}
            >
              {next.cta} →
            </button>
          ) : (
            render({
              to: targetPath(target),
              className: buttonClass('primary', size),
              children: `${next.cta} →`,
            })
          )
        ) : (
          <StepAction target={target} label={next.cta} variant="primary" />
        )}
        {mobile ? (
          render({ to: '/guide', className: inlineLinkClass, children: 'See every step →' })
        ) : (
          <Link to="/guide" className={inlineLinkClass}>
            See every step →
          </Link>
        )}
      </div>
    </section>
  )
}
