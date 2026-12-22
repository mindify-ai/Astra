import { cx } from '@astra/ui'
import { type ReactNode, useEffect, useRef, useState } from 'react'

/** Open state for a popover: a click outside or Escape closes it. */
export function usePopover<T extends HTMLElement = HTMLDivElement>() {
  const [open, setOpen] = useState(false)
  const ref = useRef<T>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])
  return { open, setOpen, ref }
}

/** The ground every menu and popover shares: raised, a hairline, and the one shadow. */
export const popoverClass = 'absolute z-50 flex flex-col border border-line bg-surface-overlay shadow-lg'

export const menuItemClass =
  'flex h-9 w-full items-center gap-3 border-0 bg-transparent px-4 text-left text-body-sm text-ink no-underline hover:bg-surface-raised'

/** A square 32px button that holds one icon. */
export function IconButton({
  label,
  title,
  pressed,
  expanded,
  popup,
  onClick,
  children,
  className,
}: {
  label: string
  title?: string
  pressed?: boolean
  expanded?: boolean
  popup?: 'menu' | 'dialog'
  onClick: () => void
  children: ReactNode
  className?: string
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-haspopup={popup}
      onClick={onClick}
      className={cx(
        'flex size-8 shrink-0 items-center justify-center border-0 bg-transparent p-0 transition-colors hover:bg-surface-raised hover:text-ink',
        pressed || expanded ? 'text-ink' : 'text-ink-muted',
        className,
      )}
    >
      {children}
    </button>
  )
}
