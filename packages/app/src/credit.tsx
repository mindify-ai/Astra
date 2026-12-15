// Astra credit in the UI: one read of the balance shared by every screen that shows it (Welcome, Home, Connect,
// Settings, the strip under the header), refreshed when the window comes back and while the built-in agent works.

import {
  type AgentSecretsHost,
  ANTHROPIC_API_KEY,
  type AstraClient,
  BUILTIN_AGENT_ID,
  type CreditBalance,
  CreditError,
  type CreditOffer,
  creditSpendable,
  creditSummary,
  creditTotalMicros,
  creditUsedUp,
  formatCredit,
  type MemberOffer,
} from '@astra/client'
import { cx, Meter, Spec } from '@astra/ui'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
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
  /** An Anthropic key of your own is saved on this machine: the built-in agent uses it, not credit. */
  ownKey: boolean
  /** Reads the balance and the saved key again (after saving a key, after a mission). */
  refresh: () => void
}

const none: CreditState = {
  balance: null,
  error: null,
  offer: null,
  members: null,
  astraAgent: false,
  ownKey: false,
  refresh: () => {},
}
const CreditContext = createContext<CreditState>(none)

/** Astra credit and how the built-in agent is paid, as this app knows it now. */
export const useCredit = () => useContext(CreditContext)

/** How often the balance is read while the built-in agent is working. */
const WORKING_REFRESH_MS = 15_000

const builtinWorking = (client: AstraClient): boolean =>
  Object.values(client.getState().missionAgents).some(
    (ma) => ma.agentId === BUILTIN_AGENT_ID && ma.status === 'working',
  )

export function CreditProvider({
  credit,
  secrets,
  client,
  children,
}: {
  credit: HostCredit | undefined
  secrets: AgentSecretsHost | undefined
  client: AstraClient
  children: ReactNode
}) {
  const [balance, setBalance] = useState<CreditBalance | null>(null)
  const [error, setError] = useState<CreditError | null>(null)
  const [offer, setOffer] = useState<CreditOffer | null>(null)
  const [members, setMembers] = useState<MemberOffer | null>(null)
  const [astraAgent, setAstraAgent] = useState(false)
  const [ownKey, setOwnKey] = useState(false)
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
    if (secrets) {
      secrets.has(ANTHROPIC_API_KEY).then(
        (has) => current() && setOwnKey(has),
        () => {},
      )
    } else {
      setOwnKey(false)
    }
  }, [readBalance, secrets])

  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])

  useEffect(() => {
    if (!readOffer) {
      setOffer(null)
      setAstraAgent(false)
      return
    }
    let live = true
    readOffer().then(
      (o) => {
        if (!live) return
        setOffer(o.enabled ? o : null)
        setAstraAgent(o.astraAgent === true)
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

  // While the built-in agent works the balance moves; read it now and then, and once more when it stops.
  const working = useSyncExternalStore(client.subscribe, () => builtinWorking(client))
  const wasWorking = useRef(false)
  useEffect(() => {
    if (!readBalance) return
    if (!working) {
      if (wasWorking.current) refresh()
      wasWorking.current = false
      return
    }
    wasWorking.current = true
    const timer = setInterval(refresh, WORKING_REFRESH_MS)
    return () => clearInterval(timer)
  }, [working, readBalance, refresh])

  const value = useMemo<CreditState>(
    () => ({ balance, error, offer, members, astraAgent, ownKey, refresh }),
    [balance, error, offer, members, astraAgent, ownKey, refresh],
  )
  return <CreditContext.Provider value={value}>{children}</CreditContext.Provider>
}

/** "$5 of Claude credit": what a new account gets on this sync server, in words. */
export const offerWords = (offer: CreditOffer): string =>
  `${formatCredit(offer.grantMicros, { whole: true })} of Claude credit`

/** The balance as a label, an amount and a bar: "ASTRA CREDIT   $4.12 of $5.00". */
export function CreditMeter({ balance, className }: { balance: CreditBalance; className?: string }) {
  const summary = creditSummary(balance)
  const spendable = creditSpendable(balance)
  return (
    <div className={cx('flex flex-col gap-1.5', className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <Spec>Astra credit</Spec>
        <span className="font-mono text-data">{summary}</span>
      </div>
      <Meter
        label="Astra credit"
        value={balance.balanceMicros}
        max={creditTotalMicros(balance)}
        valueText={summary}
        tone={spendable ? undefined : 'danger'}
      />
      {creditUsedUp(balance) ? null : balance.paused && !spendable ? (
        <span className="text-[13px] text-ink-muted">
          Free credit is paused for today on this sync server. It is back tomorrow (UTC).
        </span>
      ) : null}
    </div>
  )
}
