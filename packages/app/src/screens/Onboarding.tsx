// The way in, in three steps: an account, a project, a first mission. These are the pieces every step is built
// from. They take everything as props (no client, router or host), so the web app can draw the account step
// before there is a workspace to open.

import { ASTRA_MEMBER, memberLevel, type PlanLevel } from '@astra/client'
import { Badge, CheckIcon, cx, LogoMark, Spec } from '@astra/ui'
import type { ReactNode } from 'react'

export type OnboardingStep = 'account' | 'project' | 'mission'

const STEPS: readonly { id: OnboardingStep; label: string }[] = [
  { id: 'account', label: 'Account' },
  { id: 'project', label: 'Project' },
  { id: 'mission', label: 'First mission' },
]

/** Where you are on the way in: done steps are ticked, the current one carries the signal. */
export function Steps({ current }: { current: OnboardingStep }) {
  const at = STEPS.findIndex((s) => s.id === current)
  return (
    <ol aria-label="Getting started" className="m-0 flex list-none gap-2 p-0">
      {STEPS.map((s, i) => {
        const done = i < at
        const active = i === at
        return (
          <li
            key={s.id}
            aria-current={active ? 'step' : undefined}
            className={cx(
              'flex flex-1 items-center gap-2 border-t-2 pt-3 font-mono text-spec uppercase',
              active ? 'border-signal text-ink' : done ? 'border-ink text-ink' : 'border-line text-ink-muted',
            )}
          >
            <span aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
            <span>{s.label}</span>
            {done ? (
              <>
                <CheckIcon size={12} />
                <span className="sr-only">done</span>
              </>
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}

/** The decorative orbit: an arc at the window's edge, clear of the column so no line runs behind the words. */
function Orbit() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute top-1/2 left-1/2 ml-[480px] hidden h-[640px] w-[900px] -translate-y-1/2 lg:block"
    >
      <div className="absolute -top-[72px] -left-24 box-border h-[784px] w-[1092px] rounded-[50%] border border-line-subtle" />
      <div className="absolute inset-0 box-border rounded-[50%] border border-line" />
      <div className="absolute top-[316px] -left-1 size-2 rounded-full bg-signal" />
    </div>
  )
}

/** The plain brand bar, for a step drawn outside the app (the web app's sign-in). */
function BrandHeader() {
  return (
    <header className="flex min-h-14 items-center gap-x-6 box-border px-6">
      <span className="flex items-center gap-3">
        <LogoMark />
        <span className="text-label tracking-[0.22em]">ASTRA</span>
      </span>
      <div className="grow" />
      <Spec>By Mindify AI</Spec>
    </header>
  )
}

export interface OnboardingShellProps {
  /** Replaces the plain brand bar (the app's own header, with its window controls). */
  header?: ReactNode
  /** The step this screen is; leave it out for a screen that is not on the way in (connecting GitHub later). */
  step?: OnboardingStep
  /** One short imperative line: the only thing this screen asks. */
  title: string
  lead?: ReactNode
  /** Room for a list (the project step); the account step stays narrow. */
  wide?: boolean
  children: ReactNode
}

/** One step: a single column in the middle of the window, with one thing to do. */
export function OnboardingShell({ header, step, title, lead, wide = false, children }: OnboardingShellProps) {
  return (
    <div className="flex min-h-dvh flex-col bg-surface text-ink">
      {header ?? <BrandHeader />}
      <main className="relative box-border flex grow flex-col items-center overflow-hidden px-6 pt-8 pb-12 sm:justify-center sm:pt-12">
        <Orbit />
        <div className={cx('relative flex w-full flex-col', wide ? 'max-w-[720px]' : 'max-w-[560px]')}>
          {step ? <Steps current={step} /> : null}
          <h1 className={cx('m-0 text-display-sm uppercase sm:text-display-md', step ? 'mt-10' : 'mt-0')}>
            {title}
          </h1>
          {lead ? <p className="m-0 mt-4 text-lead text-ink-muted">{lead}</p> : null}
          {children}
        </div>
      </main>
    </div>
  )
}

/** What the account step promises, in one sentence under its title. */
export function accountLead(opts: {
  trialDays: number
  trialLevel?: PlanLevel
  /** The sync server runs Astra Agent for everyone signed in (it sells no membership). */
  astraAgent?: boolean
}): string {
  if (opts.trialDays > 0)
    return `New here? Your account starts with ${opts.trialDays} days of ${memberLevel(opts.trialLevel ?? ASTRA_MEMBER.trialLevel).name}, free. No card.`
  if (opts.astraAgent)
    return 'Your account is free, and Astra Agent works on your code right away, with no API key.'
  return 'Sign in to sync your workspace across your devices, the web app and your team.'
}

/**
 * What the free trial gives you, said once: three lines and what happens when it ends. The plans themselves are
 * in Settings, where you choose one.
 */
export function TrialPerks({
  days,
  level = ASTRA_MEMBER.trialLevel,
  astraAgent = true,
  className,
}: {
  days: number
  level?: PlanLevel
  /** The sync server runs Astra Agent on Astra Cloud. */
  astraAgent?: boolean
  className?: string
}) {
  const plan = memberLevel(level)
  const perks = [
    ...(astraAgent ? ['Astra Agent works on your code right away, with no API key'] : []),
    'Your workspace on every device, the web app and your phone',
    'Follow your agents and approve their commands from anywhere',
  ]
  return (
    <section
      aria-label={`${days}-day free trial`}
      className={cx('flex flex-col gap-4 border border-line bg-surface-raised p-5', className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-kicker uppercase">
          {days} days of {plan.name}, free
        </h2>
        <Badge>No card</Badge>
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {perks.map((line) => (
          <li key={line} className="flex items-start gap-3">
            <CheckIcon className="mt-1 shrink-0 text-signal" />
            <span>{line}</span>
          </li>
        ))}
      </ul>
      <p className="m-0 border-t border-line pt-3 text-[13px] leading-5 text-ink-muted">
        After {days} days, keep {plan.name} for {plan.price} a {ASTRA_MEMBER.interval}, or carry on without
        syncing. Nothing is charged unless you choose a plan.
      </p>
    </section>
  )
}
