// Astra credit in the UI: one read of the balance shared by every screen that shows it (Settings, the phone's
// agents list), refreshed when the window comes back.

import { type CreditBalance, CreditError, type CreditOffer } from '@astra/client'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { HostCredit } from './context'

export interface CreditState {
  /** The signed-in person's credit; null until it is read, when signed out, and where there is none. */
  balance: CreditBalance | null
  /** Why the balance could not be read; null when it was, and before the first read. */
  error: CreditError | null
  /** What the sync server gives a new account; null until it has answered, and where it offers nothing. */
  offer: CreditOffer | null
  /** Reads the balance again. */
  refresh: () => void
}

const none: CreditState = { balance: null, error: null, offer: null, refresh: () => {} }
const CreditContext = createContext<CreditState>(none)

/** Astra credit, as this app knows it now. */
export const useCredit = () => useContext(CreditContext)

export function CreditProvider({
  credit,
  children,
}: {
  credit: HostCredit | undefined
  children: ReactNode
}) {
  const [balance, setBalance] = useState<CreditBalance | null>(null)
  const [error, setError] = useState<CreditError | null>(null)
  const [offer, setOffer] = useState<CreditOffer | null>(null)
  const readBalance = credit?.balance
  const readOffer = credit?.offer
  // Only the newest read counts: an answer that arrives after a later one started is dropped.
  const reads = useRef(0)

  const refresh = useCallback(() => {
    const read = ++reads.current
    const current = () => read === reads.current
    if (readBalance) {
      readBalance().then(
        (b) => {
          if (!current()) return
          setBalance(b)
          setError(null)
        },
        (e: unknown) => {
          if (!current()) return
          // The last balance read stays on screen while the server cannot be reached.
          const err = e instanceof CreditError ? e : new CreditError('server')
          if (err.code !== 'network') setBalance(null)
          setError(err)
        },
      )
    } else {
      setBalance(null)
      setError(null)
    }
  }, [readBalance])

  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])

  useEffect(() => {
    if (!readOffer) {
      setOffer(null)
      return
    }
    let live = true
    readOffer().then(
      (o) => live && setOffer(o.enabled ? o : null),
      () => {},
    )
    return () => {
      live = false
    }
  }, [readOffer])

  const value = useMemo<CreditState>(
    () => ({ balance, error, offer, refresh }),
    [balance, error, offer, refresh],
  )
  return <CreditContext.Provider value={value}>{children}</CreditContext.Provider>
}
