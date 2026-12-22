import { cx } from '@astra/ui'
import type { ReactNode } from 'react'

/** How a screen opens: one headline in capitals, one short paragraph, and any extra line under them. */
export function PageIntro({
  title,
  children,
  className,
}: {
  title: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cx('flex max-w-[680px] flex-col gap-3', className)}>
      <h1 className="m-0 text-display-sm uppercase">{title}</h1>
      {children}
    </div>
  )
}
