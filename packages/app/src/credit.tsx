// Astra credit in the UI: one read of the balance shared by every screen that shows it (Settings, the phone's
// agents list), refreshed when the window comes back, with what the sync server offers: credit, the memberships it
// sells and whether it runs Astra Agent.

import { type CreditBalance, CreditError, type CreditOffer, type MemberOffer } from '@astra/client'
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
  /** The memberships the sync server sells and its trial; null until it has answered, and where it sells none. */
  members: MemberOffer | null
  /** The sync server offers Astra Agent on Astra Cloud, even where it gives no Claude credit. */
  astraAgent: boolean
  /** The sync server asks a decision model how to organise a mission's agents (Astra Members). */
  decisions: boolean
  /** Reads the balance again. */
  refresh: () => void
}

const none: CreditState = {
  balance: null,
  error: null,
  offer: null,
  members: null,
  astraAgent: false,
  decisions: false,
  refresh: () => {},
}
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
  const [members, setMembers] = useState<MemberOffer | null>(null)
  const [astraAgent, setAstraAgent] = useState(false)
  const [decisions, setDecisions] = useState(false)
  const readBalance = credit?.balance
  const readOffer = credit?.offer
  const readMembers = credit?.members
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
      setAstraAgent(false)
      setDecisions(false)
      return
    }
    let live = true
    readOffer().then(
      (o) => {
        if (!live) return
        setOffer(o.enabled ? o : null)
        setAstraAgent(o.astraAgent === true)
        setDecisions(o.decisions === true)
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [readOffer])

  useEffect(() => {
    if (!readMembers) {
      setMembers(null)
      return
    }
    let live = true
    readMembers().then(
      (m) => live && setMembers(m.enabled ? m : null),
      () => {},
    )
    return () => {
      live = false
    }
  }, [readMembers])

  const value = useMemo<CreditState>(
    () => ({ balance, error, offer, members, astraAgent, decisions, refresh }),
    [balance, error, offer, members, astraAgent, decisions, refresh],
  )
  return <CreditContext.Provider value={value}>{children}</CreditContext.Provider>
}
