import { missionWorkMode, setWorkMode, type WorkMode, workModeInfo, workModeOf } from '@astra/client'
import { cx } from '@astra/ui'
import { useState } from 'react'
import { useAstraState, useClient } from '../context'
import { missionAgents } from '../select'

export const workModes: WorkMode[] = ['build', 'plan', 'chat']

/** Short labels for toggles: BUILD, PLAN, CHAT. */
export const workModeShort: Record<WorkMode, string> = { build: 'Build', plan: 'Plan', chat: 'Chat' }

/** `PLAN ONLY` beside an agent that is not building; nothing for one that is. */
export const workModeTag = (mode: WorkMode) =>
  mode === 'build' ? null : workModeInfo[mode].label.toUpperCase()

/**
 * The work mode of a mission's target (one agent, or every agent when `to` is null) and a setter. `value` is null
 * when the agents differ. The setter resolves with an error to show, or null.
 */
export function useWorkMode(missionId: string, to: string | null) {
  const s = useAstraState()
  const client = useClient()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const value: WorkMode | null = to ? workModeOf(s.missionAgents[to]) : missionWorkMode(s, missionId)
  const set = async (mode: WorkMode) => {
    const ids = to ? [to] : missionAgents(s, missionId).map((ma) => ma.id)
    setBusy(true)
    setError(null)
    try {
      const outcome = await setWorkMode(client, ids, mode)
      if (outcome && !outcome.ok) setError(outcome.error ?? 'The work mode did not change.')
    } finally {
      setBusy(false)
    }
  }
  return { value, set, error, busy }
}

/** Desktop toggles: BUILD · PLAN · CHAT, the current one an invert fill (none when the agents differ). */
export function WorkModeToggles({
  value,
  onChange,
  disabled,
  label = 'Work mode',
  dense = false,
  className,
}: {
  value: WorkMode | null
  onChange: (mode: WorkMode) => void
  disabled?: boolean
  label?: string
  /** For a narrow pane. */
  dense?: boolean
  className?: string
}) {
  return (
    <fieldset
      aria-label={label}
      className={cx('m-0 flex min-w-0 rounded-sm border border-line-strong p-0', className)}
    >
      {workModes.map((m) => (
        <button
          key={m}
          type="button"
          aria-pressed={m === value}
          disabled={disabled}
          title={`${workModeInfo[m].label}: ${workModeInfo[m].description}`}
          onClick={() => onChange(m)}
          className={cx(
            'h-8 border-0 uppercase not-first:border-l not-first:border-line-strong disabled:opacity-50',
            dense ? 'px-2 text-[11px] font-semibold tracking-[0.08em]' : 'px-3 text-label',
            m === value ? 'bg-invert text-on-invert' : 'bg-transparent text-ink hover:bg-surface-raised',
          )}
        >
          {workModeShort[m]}
        </button>
      ))}
    </fieldset>
  )
}
