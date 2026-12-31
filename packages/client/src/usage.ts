// How Astra is used, for the people who run it (docs/PROTOCOL.md "Usage"): counts of people, activity, missions and
// credit from the relay's own database. Only the relay's admins (`ASTRA_ADMINS`) may read it.

/** The ranges the relay counts, in days. */
export const USAGE_RANGES = [7, 30, 90] as const
export type UsageRange = (typeof USAGE_RANGES)[number]

/** The numbers of one stretch of days. */
export interface UsageTotals {
  newPeople: number
  activePeople: number
  missions: number
  merges: number
  messages: number
  creditMicros: number
}

/** One UTC day (`YYYY-MM-DD`). */
export interface UsageDay extends UsageTotals {
  day: string
}

/** How far the people who joined in the range got; each step counts only people who took the one before. */
export interface UsageFunnel {
  joined: number
  active: number
  startedMission: number
  merged: number
}

/** People who joined in the week from `week` (a Monday), and how many were active that week and each one after. */
export interface UsageCohort {
  week: string
  people: number
  active: number[]
}

/** Something counted, and how many people it was. */
export interface UsageTally {
  name: string
  count: number
  people: number
}

export interface UsageModel {
  model: string
  requests: number
  tokens: number
  costMicros: number
  people: number
}

export type UsagePlan = 'free' | 'trial' | 'sync' | 'pro' | 'max'

export interface UsagePerson {
  id: string
  name: string
  joinedAt: string
  plan: UsagePlan | (string & {})
  /** The last day they did anything, whenever it was; null for never. */
  lastActive: string | null
  /** The rest is within the range. */
  activeDays: number
  missions: number
  merges: number
  messages: number
  creditMicros: number
}

export interface UsageReport {
  generatedAt: string
  days: number
  /** Accounts, ever. */
  people: number
  /** Active today, in the last 7 days and in the last 30, whatever the range. */
  activeDay: number
  activeWeek: number
  activeMonth: number
  now: UsageTotals
  /** The same number of days before the range. */
  before: UsageTotals
  daily: UsageDay[]
  funnel: UsageFunnel
  cohorts: UsageCohort[]
  plans: UsageTally[]
  /** `<op type>:<command or entity kind>`, the most people first. */
  actions: UsageTally[]
  /** `undecided` where a mission has no topology. */
  topologies: UsageTally[]
  models: UsageModel[]
  /** The most recently active first; the relay lists at most 200. */
  list: UsagePerson[]
}

export type UsageErrorCode =
  /** The Astra session is missing or expired: sign in again. */
  | 'unauthorized'
  /** This account is not one of the relay's admins. */
  | 'forbidden'
  /** The relay keeps its data in memory: there is nothing to count. */
  | 'noDatabase'
  | 'network'
  | 'server'

export class UsageError extends Error {
  constructor(
    readonly code: UsageErrorCode,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'UsageError'
  }
}

/** Plain-language text for a failed read. */
export function explainUsageError(e: unknown): string {
  switch (e instanceof UsageError ? e.code : 'server') {
    case 'unauthorized':
      return 'Your session has ended. Sign in again to see usage.'
    case 'forbidden':
      return "Only this sync server's admins can see usage."
    case 'noDatabase':
      return 'This sync server has no database, so there is no usage to count.'
    case 'network':
      return 'Could not reach the sync server. Check your connection and try again.'
    default:
      return 'The sync server could not count usage. Try again in a moment.'
  }
}

/** Reads usage. Rejects with a `UsageError`. */
export interface Usage {
  report(days: UsageRange): Promise<UsageReport>
}

type Fetch = typeof fetch

const KNOWN: UsageErrorCode[] = ['unauthorized', 'forbidden', 'noDatabase']

export class RelayUsage implements Usage {
  constructor(
    private readonly relayUrl: string,
    private readonly token: string,
    private readonly fetchImpl: Fetch = (...args) => fetch(...args),
  ) {}

  private async get(path: string): Promise<unknown> {
    let res: Response
    try {
      res = await this.fetchImpl(new URL(path, this.relayUrl), {
        headers: { authorization: `Bearer ${this.token}` },
      })
    } catch (e) {
      throw new UsageError('network', `Could not reach the sync server (${String(e)}).`)
    }
    const json = (await res.json().catch(() => null)) as { error?: string } | null
    if (res.ok && json) return json
    throw new UsageError(KNOWN.find((c) => c === json?.error) ?? 'server')
  }

  async report(days: UsageRange): Promise<UsageReport> {
    return (await this.get(`/v1/admin/usage?days=${days}`)) as UsageReport
  }

  /**
   * Whether this account may read usage, to offer the screen only then. Never rejects: a relay that cannot be
   * reached, or one from before usage existed, has no admins.
   */
  async allowed(): Promise<boolean> {
    try {
      return ((await this.get('/v1/me')) as { admin?: unknown }).admin === true
    } catch {
      return false
    }
  }
}

/** Usage for tests: a report you give, or an error to answer with. */
export class MockUsage implements Usage {
  /** Set to make `report()` reject. */
  error: UsageError | null = null
  /** The ranges asked for, in order. */
  readonly asked: UsageRange[] = []

  constructor(private readonly answer: (days: UsageRange) => UsageReport) {}

  async report(days: UsageRange): Promise<UsageReport> {
    this.asked.push(days)
    if (this.error) throw this.error
    return this.answer(days)
  }
}
