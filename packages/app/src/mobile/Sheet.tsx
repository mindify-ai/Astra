import { cx } from '@astra/ui'
import { type ReactNode, useEffect, useRef } from 'react'
import { usePlatform } from '../context'

/**
 * A sheet from the bottom of the phone: details and choices for the screen behind it. Closes by its button, a tap
 * outside, the system's back or Escape. iOS puts Done on the right of a centred title; Android starts from the left.
 */
export function MobileSheet({
  title,
  open,
  onClose,
  children,
}: {
  title: string
  open: boolean
  onClose: () => void
  children: ReactNode
}) {
  const ios = usePlatform().mobileVariant === 'ios'
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      if (d.showModal) d.showModal()
      else d.setAttribute('open', '')
    }
    if (!open && d.open) {
      if (d.close) d.close()
      else d.removeAttribute('open')
    }
  }, [open])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose()
      }}
      className="astra-sheet mx-0 mt-auto mb-0 max-h-[85dvh] w-full max-w-none border-0 border-t border-line-strong bg-surface-raised p-0 text-ink shadow-lg backdrop:bg-scrim"
    >
      {open ? (
        <div className="flex max-h-[85dvh] flex-col">
          <span aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 bg-line-strong" />
          <div className="flex h-12 shrink-0 items-center px-4">
            {ios ? <span className="flex-1" /> : null}
            <h2 className={cx('m-0 text-heading', !ios && 'grow')}>{title}</h2>
            <span className={cx('flex justify-end', ios && 'flex-1')}>
              <button
                type="button"
                className="h-11 border-0 bg-transparent p-0 text-heading text-ink"
                onClick={onClose}
              >
                {ios ? 'Done' : 'Close'}
              </button>
            </span>
          </div>
          <div className="flex min-h-0 flex-col gap-6 overflow-y-auto px-4 pt-2 pb-[max(env(safe-area-inset-bottom),24px)]">
            {children}
          </div>
        </div>
      ) : null}
    </dialog>
  )
}
