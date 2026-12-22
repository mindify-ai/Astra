import { type RefObject, useEffect } from 'react'

/**
 * Keeps the newest message in view: scrolls to the end when one arrives. Messages off screen are only measured once
 * they come near it, so the first scroll can fall short; the frames after it finish the way down.
 */
export function useFollowEnd(end: RefObject<HTMLElement | null>, count: number) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: again whenever a message arrives
  useEffect(() => {
    const go = () => end.current?.scrollIntoView?.({ block: 'end' })
    go()
    let left = 3
    let raf = requestAnimationFrame(function next() {
      go()
      left -= 1
      if (left > 0) raf = requestAnimationFrame(next)
    })
    return () => cancelAnimationFrame(raf)
  }, [count])
}
