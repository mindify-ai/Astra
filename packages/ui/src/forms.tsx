import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { useId } from 'react'
import { cx } from './cx'

// Inputs: raised ground, line-strong edge, 2px radius. 40px on desktop, 48px on phones.

export const controlClass = (
  opts: { size?: 'sm' | 'md' | 'touch'; mono?: boolean; ground?: 'raised' | 'page' } = {},
) =>
  cx(
    'box-border min-w-0 rounded-sm border border-line-strong text-ink transition-colors hover:border-ink-muted',
    opts.ground === 'page' ? 'bg-surface' : 'bg-surface-raised',
    opts.size === 'sm' ? 'h-8 px-2' : opts.size === 'touch' ? 'h-12 px-3 text-[16px]' : 'h-10 px-3',
    opts.mono ? 'font-mono text-data' : opts.size === 'touch' ? '' : 'text-body-sm',
  )

/** A control's label: the capitals voice, a size under a button's. */
export const fieldLabelClass = 'text-[12px] leading-4 font-semibold tracking-[0.14em] text-ink uppercase'

export function Field({
  label,
  children,
  className,
}: {
  label: ReactNode
  children: (id: string) => ReactNode
  className?: string
}) {
  const id = useId()
  return (
    <div className={cx('flex flex-col gap-2', className)}>
      <label htmlFor={id} className={fieldLabelClass}>
        {label}
      </label>
      {children(id)}
    </div>
  )
}

export function TextInput({
  size,
  mono,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<'input'>, 'size'> & { size?: 'sm' | 'md' | 'touch'; mono?: boolean }) {
  return <input className={cx(controlClass({ size, mono }), className)} {...props} />
}

export function Select({
  size,
  mono,
  ground,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<'select'>, 'size'> & {
  size?: 'sm' | 'md' | 'touch'
  mono?: boolean
  ground?: 'raised' | 'page'
}) {
  return <select className={cx(controlClass({ size, mono, ground }), className)} {...props} />
}

export function TextArea({ className, ...props }: ComponentPropsWithoutRef<'textarea'>) {
  return (
    <textarea
      className={cx(
        'box-border min-h-22 resize-y rounded-sm border border-line-strong bg-surface-raised px-3 py-2.5 text-body text-ink',
        className,
      )}
      {...props}
    />
  )
}

/**
 * On or off, taking effect at once (a choice that waits for a Save button is a checkbox). It has no words of its own:
 * `label` names what it turns on, and the state is written beside it.
 */
export function Switch({
  checked,
  onChange,
  label,
  touch,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  /** A 44px target around the same track, for phones. */
  touch?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cx(
        'group flex shrink-0 items-center justify-center border-0 bg-transparent p-0',
        touch ? 'size-11' : 'h-8 w-9',
      )}
    >
      <span
        className={cx(
          'flex h-[18px] w-8 items-center rounded-sm border px-[3px] transition-colors duration-200',
          checked
            ? 'border-signal bg-signal-soft'
            : 'border-line-strong bg-transparent group-hover:border-ink-muted',
        )}
      >
        <span
          className={cx(
            'size-2.5 rounded-[1px] transition-[translate,background-color] duration-200 ease-out motion-reduce:transition-none',
            checked ? 'translate-x-3.5 bg-signal' : 'bg-ink-muted',
          )}
        />
      </span>
    </button>
  )
}

/** A radio presented as a selectable card (Launch: "Split the work" / "Race"). */
export function RadioCard({
  name,
  checked,
  onChange,
  title,
  description,
}: {
  name: string
  checked: boolean
  onChange: () => void
  title: ReactNode
  description: ReactNode
}) {
  return (
    <label
      className={cx(
        'flex flex-[1_1_280px] cursor-pointer items-start gap-3 border bg-surface-raised p-4',
        checked ? 'border-ink' : 'border-line',
      )}
    >
      <input type="radio" name={name} checked={checked} onChange={onChange} className="mt-1" />
      <span className="flex flex-col">
        <b className="font-semibold">{title}</b>
        <span className="text-ink-muted">{description}</span>
      </span>
    </label>
  )
}

export function Radio({
  name,
  checked,
  onChange,
  children,
}: {
  name: string
  checked: boolean
  onChange: () => void
  children: ReactNode
}) {
  return (
    <label className="flex min-h-8 cursor-pointer items-center gap-2">
      <input type="radio" name={name} checked={checked} onChange={onChange} />
      {children}
    </label>
  )
}

export function Fieldset({
  legend,
  children,
  className,
}: {
  legend: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <fieldset className={cx('m-0 flex flex-col border-0 p-0', className)}>
      <legend className={cx('mb-2 p-0', fieldLabelClass)}>{legend}</legend>
      {children}
    </fieldset>
  )
}
