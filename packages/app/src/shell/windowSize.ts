import { useEffect, useState } from 'react'

const windowSize = () =>
  typeof window === 'undefined'
    ? { width: 1440, height: 900 }
    : { width: window.innerWidth, height: window.innerHeight }

/** The window's size, kept current so a panel limited to a share of the window shrinks along with it. */
export function useWindowSize() {
  const [size, setSize] = useState(windowSize)
  useEffect(() => {
    const onResize = () => setSize(windowSize())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return size
}
