// The Astra Member plans side by side: Sync ($10), Pro ($20) and Max ($100), each including the one before it.
// Shown in Settings to choose or change a plan. The way in names the trial only (screens/Onboarding.tsx).

import {
  ASTRA_MEMBER,
  type CreditOffer,
  formatCredit,
  MEMBER_LEVELS,
  type MemberLevel,
  type PlanLevel,
  planName,
  planPrice,
} from '@astra/client'
import { Badge, Button, Card, cx, Spec, Status } from '@astra/ui'

/** The monthly Astra credit of a level: what the sync server says, else the catalog's figure. */
export function monthlyCredit(level: MemberLevel, offer: CreditOffer | null): string {
  const micros = offer?.levels?.[level.level]?.monthlyMicros
  return formatCredit(micros !== undefined && micros > 0 ? micros : level.monthlyCreditUsd * 1_000_000, {
    whole: true,
  })
}

export interface PlanCardsProps {
  /** The plan the signed-in person is on; null when they have none (or nobody is signed in). */
  current?: PlanLevel | null
  /** The current plan is the free trial. */
  trial?: boolean
  /** Credit amounts as this sync server sets them. */
  offer?: CreditOffer | null
  /** The plans this sync server sells; all of them when unknown. */
  offered?: readonly PlanLevel[]
  /** Chooses a plan (Stripe Checkout); without it, the cards only describe the plans. */
  onChoose?: (level: PlanLevel) => void
  busy?: boolean
  /** Phone layout: one column, touch-sized buttons. */
  mobile?: boolean
  /** Fewer words: the pitch and credit only. */
  compact?: boolean
  /** The sync server gives Astra credit; without it, the cards say nothing about credit. */
  credit?: boolean
  /** The lowest plan that includes the cloud sandbox, where the sync server has one; the cards then say so. */
  sandboxFrom?: PlanLevel | null
  className?: string
}

/** Three cards, cheapest first. The plan the free trial is of is marked. */
export function PlanCards({
  current = null,
  trial = false,
  offer = null,
  offered,
  onChoose,
  busy = false,
  mobile = false,
  compact = false,
  credit = true,
  sandboxFrom = null,
  className,
}: PlanCardsProps) {
  const sandboxAt = MEMBER_LEVELS.findIndex((l) => l.level === sandboxFrom)
  return (
    <ul
      aria-label="Astra Member plans"
      className={cx(
        'm-0 grid list-none gap-3 p-0',
        mobile ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-3',
        className,
      )}
    >
      {MEMBER_LEVELS.map((level, i) => {
        const sold = !offered || offered.includes(level.level)
        const mine = current === level.level
        const trialPlan = level.level === ASTRA_MEMBER.trialLevel
        const lower = MEMBER_LEVELS[i - 1]
        return (
          <li key={level.level} className="flex">
            <Card
              emphasis={mine || (!current && trialPlan) ? 'strong' : 'default'}
              aria-label={`${planName(level.level)}, ${planPrice(level.level)}`}
              className="w-full gap-3"
            >
              <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
                <Spec as="h3" className="m-0">
                  {level.name}
                </Spec>
                {mine ? (
                  <Status tone="success">{trial ? 'On your trial' : 'Your plan'}</Status>
                ) : !current && trialPlan ? (
                  <Badge>Free for {ASTRA_MEMBER.trialDays} days</Badge>
                ) : null}
              </div>
              <p className="m-0 flex items-baseline gap-1">
                <span className="text-metric-sm">{level.price}</span>
                <span className="text-ink-muted">a month</span>
              </p>
              <p className="m-0 text-ink-muted">{level.pitch}</p>
              {credit ? (
                <p className="m-0 text-[13px]">
                  <span className="font-mono">{monthlyCredit(level, offer)}</span>
                  <span className="text-ink-muted"> of Astra credit each month</span>
                </p>
              ) : null}
              {compact ? null : (
                <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-[13px] text-ink-muted">
                  {lower ? <li>Everything in {lower.name}</li> : null}
                  {level.adds
                    .filter((line) => credit || !/credit/i.test(line))
                    .map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  {sandboxAt >= 0 && i >= sandboxAt ? (
                    <li>
                      {i === sandboxAt
                        ? 'Cloud sandbox: run missions on Astra Cloud, off your computer'
                        : 'More cloud sandbox time each day'}
                    </li>
                  ) : null}
                </ul>
              )}
              {onChoose && !(mine && !trial) ? (
                <div className="mt-auto pt-1">
                  <Button
                    size={mobile ? 'touch' : 'sm'}
                    variant={!current && trialPlan ? 'primary' : 'outline'}
                    disabled={busy || !sold}
                    onClick={() => onChoose(level.level)}
                    aria-label={sold ? `Choose ${level.name}` : `${level.name} is not offered here`}
                  >
                    {sold ? `Choose ${level.name}` : 'Not offered here'}
                  </Button>
                </div>
              ) : null}
            </Card>
          </li>
        )
      })}
    </ul>
  )
}
