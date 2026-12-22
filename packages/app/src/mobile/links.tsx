import type { LinkRenderer } from '@astra/ui'
import { useRouter } from '@tanstack/react-router'
import { useState } from 'react'

const plainClick = (e: React.MouseEvent) => !(e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)

/** Anchor that navigates through the router with a plain path (works with hash or browser history). */
export function useLinkRenderer(): LinkRenderer {
  const router = useRouter()
  return ({ to, className, children, ariaLabel, current }) => (
    <a
      key={to}
      href={router.history.createHref(to)}
      aria-label={ariaLabel}
      aria-current={current ? 'page' : undefined}
      className={className}
      onClick={(e) => {
        if (!plainClick(e)) return
        e.preventDefault()
        router.history.push(to)
      }}
    >
      {children}
    </a>
  )
}

/** The same for a Back button: the screen you came from, or the address given when this one was opened directly. */
export function useBackRenderer(): LinkRenderer {
  const router = useRouter()
  return ({ to, className, children, ariaLabel }) => (
    <a
      href={router.history.createHref(to)}
      aria-label={ariaLabel}
      className={className}
      onClick={(e) => {
        if (!plainClick(e)) return
        e.preventDefault()
        if (router.history.canGoBack()) router.history.back()
        else router.history.push(to)
      }}
    >
      {children}
    </a>
  )
}

let lastIndex = 0

/** Whether this screen was opened from another one, rather than returned to: it then arrives with the push motion. */
export function useArrivedForward(): boolean {
  const router = useRouter()
  const [forward] = useState(() => {
    const index = router.history.location.state.__TSR_index ?? 0
    const ahead = index > lastIndex
    lastIndex = index
    return ahead
  })
  return forward
}
