import { cx } from '@astra/ui'
import type { ReactNode } from 'react'

/** A native checkbox on the design's 32px row (the design system has no checkbox primitive). */
export function Check({
  checked,
  onChange,
  children,
  touch,
  disabled,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
  touch?: boolean
  disabled?: boolean
}) {
  return (
    <label
      className={cx(
        'flex items-center gap-2',
        disabled ? 'cursor-not-allowed text-ink-muted' : 'cursor-pointer',
        touch ? 'min-h-12' : 'min-h-8',
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      {children}
    </label>
  )
}
