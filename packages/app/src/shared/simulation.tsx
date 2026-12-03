import type { SimulationSeries } from '@astra/client'
import { cx, Data, Eyebrow, SeriesChart, Spec } from '@astra/ui'

/** One simulation run of a result: the `*.sim.csv` an agent committed, charted. */
export function SimulationPanel({
  sim,
  compact,
  className,
}: {
  sim: SimulationSeries
  /** Phone and in-file form: shorter plot, own border. */
  compact?: boolean
  className?: string
}) {
  return (
    <figure
      aria-label={`Simulation ${sim.path}`}
      className={cx('m-0 flex min-w-0 flex-col gap-3', compact ? 'border border-line p-3' : 'p-4', className)}
    >
      <figcaption className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Eyebrow>Simulation</Eyebrow>
        <Data className="min-w-0 break-all">{sim.path}</Data>
        <Spec>
          {sim.rows} points · {sim.species.length} series
        </Spec>
      </figcaption>
      <SeriesChart x={sim.time} series={sim.species} label={sim.path} height={compact ? 168 : 208} />
    </figure>
  )
}
