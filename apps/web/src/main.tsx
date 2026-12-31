import {
  AstraApp,
  accountLead,
  explainSignInError,
  type HostAccount,
  type HostBilling,
  type HostCapabilities,
  type HostCredit,
  type Platform,
  SignIn,
  TrialPerks,
  type WorkspacesHost,
} from '@astra/app'
import {
  type AstraClient,
  billingLevel,
  billingReturn,
  browserFolders,
  browserRedirect,
  type CreditOffer,
  clearPendingBilling,
  clearSession,
  creditOffer,
  DEFAULT_CREDIT_MODELS,
  type DecisionAnswer,
  type DecisionInput,
  decideByRules,
  demoSeed,
  type Entity,
  explainWorkspaceError,
  type FoldersHost,
  type GpuHost,
  INVITE_PARAM,
  type IssuesHost,
  type KnownComputer,
  loadSession,
  loadViewing,
  type MemberOffer,
  MockAgentSecrets,
  MockAuth,
  MockClient,
  MockCredit,
  MockGithub,
  MockGpuHost,
  MockIssuesHost,
  MockRemoteAccess,
  MockSandbox,
  MockSharedNotes,
  MockSshHost,
  MockUpdates,
  memberOfferOf,
  NOTE_PARAM,
  type NoteRole,
  noTelemetry,
  PostHogTelemetry,
  pendingBilling,
  pendingBillingLevel,
  RelayAuth,
  RelayBilling,
  RelayCredit,
  RelaySandbox,
  RelaySharedNotes,
  RelayUsage,
  RelayWorkspaces,
  type RemoteAccessHost,
  RemoteClient,
  type Sandbox,
  type SeedFile,
  type Session,
  SharedNoteClient,
  type SshHost,
  savePendingBilling,
  savePendingInvite,
  savePendingNote,
  saveSession,
  starterSeed,
  type Telemetry,
  takePendingInvite,
  takePendingNote,
  trialLevelOf,
  type UpdatesHost,
  WebRemoteAccess,
  webUpdates,
  workspacesHost,
} from '@astra/client'
import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { Handoff } from './Handoff'
import { type Membership, WithMembership } from './membership'

const params = new URLSearchParams(location.search)

/**
 * A new deploy of this app, noticed while the page is open: the banner under the header offers to reload onto it.
 * `?update` shows the banner with a made-up release, to see it without deploying.
 */
const updates: UpdatesHost | undefined = params.has('update')
  ? new MockUpdates(
      {
        version: __ASTRA_VERSION__,
        currentVersion: __ASTRA_VERSION__,
        notes: '- Updates install from inside the app\n- New screens and features arrive with each release',
        date: null,
      },
      { kind: 'reload' },
    )
  : import.meta.env.PROD
    ? webUpdates({ entry: new URL(import.meta.url).pathname, version: __ASTRA_VERSION__ })
    : undefined
const relayUrl = import.meta.env.VITE_ASTRA_RELAY_URL
const devAuth = import.meta.env.VITE_ASTRA_DEV_AUTH === '1'
/** Astra accounts (Clerk): sign up and log in. Unset: GitHub sign-in only. */
const clerkKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY
/** The desktop app's sign-in, finishing in this browser (`/v1/auth/clerk/begin` sent it here). */
const handoff = params.get('astraHandoff')
  ? { redirect: params.get('astraHandoff') ?? '', challenge: params.get('astraChallenge') ?? '' }
  : null

/**
 * Back from Stripe (`success`, `cancelled`), or sent by the desktop app's UPGRADE / MANAGE link (`upgrade`,
 * `manage`). Taken out of the address bar so a reload doesn't repeat it.
 */
const billingInAddress = billingReturn(location.search)
if (billingInAddress) {
  // A link waits for sign-in, which can replace this page; Stripe's answer ends a link that was waiting.
  if (billingInAddress === 'upgrade' || billingInAddress === 'manage')
    savePendingBilling(billingInAddress, billingLevel(location.search))
  else clearPendingBilling()
  const clean = new URL(location.href)
  clean.searchParams.delete('astraBilling')
  clean.searchParams.delete('astraLevel')
  history.replaceState(history.state, '', clean.toString())
}
const billingReturned = billingInAddress ?? pendingBilling()
/** The plan the desktop app's upgrade link asked for. */
const billingReturnedLevel = pendingBillingLevel()

// Keep the link across sign-in, then ask before joining. Strip it before the app starts telemetry.
const fragment = new URLSearchParams(location.hash.slice(1))
const inviteInAddress = fragment.get(INVITE_PARAM) ?? params.get(INVITE_PARAM)
if (inviteInAddress) {
  savePendingInvite(inviteInAddress)
  const clean = new URL(location.href)
  clean.searchParams.delete(INVITE_PARAM)
  if (fragment.has(INVITE_PARAM)) {
    fragment.delete(INVITE_PARAM)
    clean.hash = fragment.toString()
  }
  history.replaceState(history.state, '', clean.toString())
}

/**
 * A shared note's link (`?astraNote=<code>`): this tab shows that one note, to whoever opens it, as far as the
 * link's role goes. It stays in the address bar, so a reload opens the note again.
 */
const sharedNote = params.get(NOTE_PARAM)

/** The workspace each person last had open in this browser, reopened when they sign in again. */
const LAST_WORKSPACE = 'astra.lastWorkspace'
function lastWorkspace(personId: string): string | null {
  try {
    return (
      (JSON.parse(localStorage.getItem(LAST_WORKSPACE) ?? '{}') as Record<string, string>)[personId] ?? null
    )
  } catch {
    return null
  }
}
function rememberWorkspace(session: Session) {
  try {
    const all = JSON.parse(localStorage.getItem(LAST_WORKSPACE) ?? '{}') as Record<string, string>
    all[session.person.id] = session.workspaceId
    localStorage.setItem(LAST_WORKSPACE, JSON.stringify(all))
  } catch {
    /* storage blocked: sign-in opens your own workspace */
  }
}

/** `?platform=mac|windows|linux|ios|android` previews another platform's chrome (design review, screenshots). */
function platformFromUrl(): Platform {
  const p = params.get('platform')
  return p === 'mac' || p === 'windows' || p === 'linux' || p === 'ios' || p === 'android' ? p : 'web'
}

/** Usage data goes to PostHog when the build has a key; the person can turn it off in Settings. */
const telemetry: Telemetry = import.meta.env.VITE_POSTHOG_KEY
  ? new PostHogTelemetry({
      key: import.meta.env.VITE_POSTHOG_KEY,
      host: import.meta.env.VITE_POSTHOG_HOST,
      // Screens become `$pageview`s at this origin (route templates only), which Web analytics is built on.
      site: location.origin,
      superProperties: { app: 'web', platform: platformFromUrl(), version: __ASTRA_VERSION__ },
      logs: {
        serviceName: 'astra-web',
        serviceVersion: __ASTRA_VERSION__,
        environment: import.meta.env.MODE,
      },
    })
  : noTelemetry

function nodeId(): string {
  let id = localStorage.getItem('astra.nodeId')
  if (!id) {
    id = `n-web-${crypto.randomUUID().slice(0, 8)}`
    localStorage.setItem('astra.nodeId', id)
  }
  return id
}

function Workspace({
  client,
  onSignOut,
  ssh,
  gpu,
  issues,
  remoteAccess,
  syncServer,
  membership,
  billing,
  credit,
  sandbox,
  workspaces,
  usage,
  folders,
}: {
  client: AstraClient
  onSignOut?: () => void
  /** The demo's mock SSH hosts; the hosted web app has none. */
  ssh?: SshHost
  /** The demo's mock GPU providers; the hosted web app rents nothing. */
  gpu?: GpuHost
  issues?: IssuesHost
  /** Your computers, to open from this browser (the demo's are mocks). */
  remoteAccess?: RemoteAccessHost
  /** The relay this workspace syncs through (shown in Settings). */
  syncServer?: string
  /** The Astra account signed in with, if any (shown in Settings). */
  membership?: HostCapabilities['membership']
  /** Astra Pro through the relay's Stripe billing. */
  billing?: HostBilling
  /** Astra credit kept by the relay: the balance, shown in Settings (the demo's is a mock). */
  credit?: HostCredit
  /** The cloud sandbox the relay starts for an Astra Member (the demo's is a mock). */
  sandbox?: Sandbox
  /** Shared workspaces on the relay: invite links, joining, switching. */
  workspaces?: WorkspacesHost
  /** How the relay's people use Astra, for its admins; null until the relay has said whether this is one. */
  usage?: HostCapabilities['usage']
  /** Folders on this computer, for the code editor. */
  folders?: FoldersHost
}) {
  ;(window as unknown as { astra?: AstraClient }).astra = client
  const host = useMemo(
    () => ({
      signOut: onSignOut,
      ssh,
      gpu,
      issues,
      remoteAccess,
      syncServer,
      membership,
      billing,
      credit,
      sandbox,
      workspaces,
      usage,
      folders,
      appVersion: __ASTRA_VERSION__,
      updates,
      // Shared notes open in this web app.
      noteShareOrigin: location.origin,
    }),
    [
      onSignOut,
      ssh,
      gpu,
      issues,
      remoteAccess,
      syncServer,
      membership,
      billing,
      credit,
      sandbox,
      workspaces,
      usage,
      folders,
    ],
  )
  return <AstraApp client={client} platform={platformFromUrl()} host={host} telemetry={telemetry} />
}

/** Signed in to a relay: the real workspace, synced and cached in IndexedDB. */
function Hosted({ relay, membership }: { relay: string; membership?: Membership }) {
  const [session, setSession] = useState<Session | null>(() => loadSession(relay))
  // Remote access: the computer this tab is showing instead of your hosted workspace, if any.
  const [viewing, setViewing] = useState<KnownComputer | null>(() =>
    session ? loadViewing(relay, session.person.id) : null,
  )
  // One click: GitHub's sign-in page in this tab, then back here (the device flow when the relay can't).
  const auth = useMemo(() => new RelayAuth(relay, undefined, browserRedirect), [relay])
  const [member, setMember] = useState<{ working: boolean; error: string | null }>({
    working: false,
    error: null,
  })
  // This sync server's no-card trial, and whether it runs Astra Agent, to say so on the sign-in page.
  const [members, setMembers] = useState<MemberOffer | null>(null)
  const [astraAgent, setAstraAgent] = useState(false)
  useEffect(() => {
    if (session) return
    let live = true
    void memberOfferOf(relay).then((m) => live && setMembers(m.enabled ? m : null))
    void creditOffer(relay).then((o) => live && setAstraAgent(o.astraAgent === true))
    return () => {
      live = false
    }
  }, [relay, session])
  const signOut = () => {
    clearSession()
    setViewing(null)
    setSession(null)
  }
  // Opens a session's workspace (another one you belong to, or one you just joined), remembered for next time.
  const shown = useRef<RemoteClient | null>(null)
  const open = useCallback(
    (s: Session, membership = false) => {
      // The workspace on screen stops syncing; addresses belong to one workspace, so start from the home, or
      // from the membership in Settings when the desktop app's UPGRADE / MANAGE link is waiting to continue.
      shown.current?.close()
      history.replaceState(
        null,
        '',
        membership ? `/settings${location.search}#membership` : `/${location.search}`,
      )
      saveSession(relay, s)
      rememberWorkspace(s)
      setViewing(null)
      setSession(s)
    },
    [relay],
  )
  const signedIn = (s: Session, method: 'github' | 'member') => {
    telemetry.capture('signed_in', { app: 'web', method })
    telemetry.log?.('info', 'web sign-in completed', { method })
    // Sign-in opens your own workspace; go back to the one you had open last, if you still belong to it.
    const last = lastWorkspace(s.person.id)
    // Membership belongs to the account, not to a workspace: a waiting link continues in whichever opens.
    const membership = pendingBilling() !== null
    if (!last || last === s.workspaceId) return open(s, membership)
    new RelayWorkspaces(relay, s.token).switchTo(last).then(
      (to) => open(to, membership),
      () => open(s, membership),
    )
  }
  // A shared note that asked for sign-in: back to it, signed in.
  useEffect(() => {
    if (!session) return
    const code = takePendingNote()
    if (!code) return
    const back = new URL(location.origin)
    back.searchParams.set(NOTE_PARAM, code)
    location.replace(back.toString())
  }, [session])
  // An invite link opened in this browser: once signed in, ask, then join that workspace.
  // Defer taking the code until the effect is live, including under Strict Mode's setup/cleanup cycle.
  useEffect(() => {
    if (!session || handoff) return
    let live = true
    const timer = window.setTimeout(() => {
      const code = takePendingInvite()
      if (!code) return
      new RelayWorkspaces(relay, session.token)
        .confirmInvite(code, (message) => live && window.confirm(message))
        .then(
          (joined) => {
            if (!live || !joined) return
            telemetry.capture('workspace_joined', { app: 'web' })
            telemetry.log?.('info', 'workspace invite accepted')
            open(joined)
          },
          (e: unknown) => {
            if (!live) return
            telemetry.log?.('warn', 'workspace invite could not be accepted')
            window.alert(explainWorkspaceError(e))
          },
        )
    }, 0)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [session, relay, open])
  // Signed in to an Astra account (now, or still from before): trade its token for an Astra session.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per Clerk sign-in, not per render
  useEffect(() => {
    if (session || !membership?.signedIn) return
    let live = true
    setMember({ working: true, error: null })
    membership
      .token()
      .then((token) => {
        if (!token) throw new Error('no Clerk session')
        return auth.memberExchange(token)
      })
      .then(
        (s) => {
          if (!live) return
          setMember({ working: false, error: null })
          signedIn(s, 'member')
        },
        (e: unknown) => {
          if (!live) return
          telemetry.log?.('error', 'astra account sign-in exchange failed')
          setMember({ working: false, error: explainSignInError(e, 'astra') })
        },
      )
    return () => {
      live = false
    }
  }, [membership?.signedIn, session, auth])
  // biome-ignore lint/correctness/useExhaustiveDependencies: new ones only when the session or the computer shown changes
  const [client, remoteAccess] = useMemo(() => {
    if (!session) return [null, undefined]
    let current: RemoteClient | null = null
    // Thread addresses belong to one workspace: start the other from its home.
    const show = (computer: KnownComputer | null) => {
      current?.close()
      history.replaceState(null, '', `/${location.search}`)
      setViewing(computer)
    }
    const remoteAccess = new WebRemoteAccess({ relay, session, nodeId: nodeId(), viewing, open: show })
    current = viewing
      ? // One of your computers, through the relay: the session is end to end with it, and the relay's token
        // only opens the socket.
        new RemoteClient({
          url: relay,
          token: null,
          dial: remoteAccess.dial(viewing),
          cache: `astra-remote-${viewing.nodeId}`,
          workspaceId: viewing.workspaceId,
          me: viewing.personId,
          nodeId: nodeId(),
          onUnauthorized: (reason) => {
            if (reason === 'sessionExpired') return signOut()
            // The computer no longer knows this browser: it needs a new pairing key.
            if (reason === 'unauthorized') void remoteAccess.unpair(viewing.nodeId)
            void remoteAccess.disconnect()
          },
        })
      : new RemoteClient({
          url: relay,
          token: session.token,
          workspaceId: session.workspaceId,
          me: session.person.id,
          nodeId: nodeId(),
          onUnauthorized: signOut,
        })
    return [current, remoteAccess]
  }, [session, relay, viewing])
  shown.current = client
  // Stripe's pages, in this tab; they come back to where you were (Settings).
  const billing = useMemo<HostBilling | undefined>(() => {
    if (!session) return undefined
    const relayBilling = new RelayBilling(relay, session.token)
    const back = () => `${location.origin}${location.pathname}`
    return {
      upgrade: async (level) => {
        clearPendingBilling()
        location.assign(await relayBilling.checkout(back(), level))
      },
      manage: async (level) => {
        clearPendingBilling()
        location.assign(await relayBilling.portal(back(), level))
      },
      returned: billingReturned,
      returnedLevel: billingReturnedLevel,
    }
  }, [session, relay])
  const credit = useMemo<HostCredit | undefined>(() => {
    if (!session) return undefined
    const relayCredit = new RelayCredit(relay, session.token)
    return {
      balance: () => relayCredit.balance(),
      offer: () => creditOffer(relay),
      members: () => memberOfferOf(relay),
    }
  }, [session, relay])
  // The cloud sandbox runs in the workspace you are signed in to, not in one of your computers' workspaces.
  const sandbox = useMemo<Sandbox | undefined>(
    () => (session && !viewing ? new RelaySandbox(relay, session.token) : undefined),
    [session, viewing, relay],
  )
  const workspaces = useMemo<WorkspacesHost | undefined>(
    () => (session && !viewing ? workspacesHost(new RelayWorkspaces(relay, session.token), open) : undefined),
    [session, viewing, relay, open],
  )
  const [usage, setUsage] = useState<HostCapabilities['usage']>(null)
  useEffect(() => {
    setUsage(null)
    if (!session) return
    let live = true
    const relayUsage = new RelayUsage(relay, session.token)
    void relayUsage.allowed().then((yes) => live && setUsage(yes ? relayUsage : undefined))
    return () => {
      live = false
    }
  }, [session, relay])
  // The code editor's folders, kept per person and workspace (repository ids are only unique within one).
  const folderScope = session
    ? `${session.person.id}/${viewing ? `${viewing.nodeId}/${viewing.workspaceId}` : session.workspaceId}`
    : null
  const folders = useMemo(() => (folderScope ? browserFolders(folderScope) : undefined), [folderScope])
  const hostMembership = useMemo(
    () => (membership?.signedIn ? { email: membership.email, manage: membership.manage } : undefined),
    [membership?.signedIn, membership?.email, membership?.manage],
  )
  if (handoff) {
    return (
      <Handoff
        membership={membership ?? null}
        auth={auth}
        redirect={handoff.redirect}
        challenge={handoff.challenge}
      />
    )
  }
  if (!session || !client) {
    return (
      <SignIn
        auth={auth}
        devAuth={devAuth}
        member={
          membership
            ? {
                kind: 'modal',
                signUp: () => membership.signUp(),
                logIn: () => membership.logIn(),
                loading: !membership.loaded,
                working: member.working,
                error: membership.failed
                  ? 'Astra accounts are unavailable right now. Try again in a moment.'
                  : member.error,
              }
            : undefined
        }
        onSignedIn={(s) => signedIn(s, 'github')}
        title="Welcome to Astra."
        onEvent={(event, props) => telemetry.capture(event, props)}
        trialDays={members?.trialDays ?? 0}
        // Only an Astra account starts a trial: a server with GitHub sign-in alone keeps the plain sentence.
        lead={
          membership
            ? accountLead({
                trialDays: members?.trialDays ?? 0,
                trialLevel: trialLevelOf(members),
                astraAgent,
              })
            : undefined
        }
        perks={
          membership && members && members.trialDays > 0 ? (
            <TrialPerks days={members.trialDays} level={trialLevelOf(members)} astraAgent={astraAgent} />
          ) : undefined
        }
      />
    )
  }
  return (
    <Workspace
      // A different workspace: nothing on screen carries over.
      key={viewing?.nodeId ?? session.workspaceId}
      client={client}
      remoteAccess={remoteAccess}
      syncServer={relay}
      membership={hostMembership}
      billing={billing}
      credit={credit}
      sandbox={sandbox}
      workspaces={workspaces}
      usage={usage}
      folders={folders}
      onSignOut={() => {
        client.close()
        void client.forget()
        // This browser's key and pairings go with the account.
        void remoteAccess?.reset()
        // So does what this browser remembers of the folders on this computer.
        void folders?.reset()
        // Out of the Astra account first, so its session isn't traded in again on the way out.
        void (membership?.signedIn ? membership.signOut() : Promise.resolve()).finally(signOut)
      }}
    />
  )
}

/** One shared note, for whoever opened its link: no workspace around it. */
function Guest({ make, signIn }: { make: () => SharedNoteClient; signIn?: () => void }) {
  const [client, setClient] = useState<SharedNoteClient | null>(null)
  useEffect(() => {
    const c = make()
    setClient(c)
    return () => c.close()
  }, [make])
  const host = useMemo(() => ({ noteSignIn: signIn, appVersion: __ASTRA_VERSION__ }), [signIn])
  if (!client) return null
  return <AstraApp client={client} platform={platformFromUrl()} host={host} telemetry={telemetry} />
}

/** A shared note through the relay: read as whoever this browser is signed in as, or as nobody. */
function SharedNoteGuest({ relay, code }: { relay: string; code: string }) {
  const make = useCallback(() => {
    const session = loadSession(relay)
    return new SharedNoteClient(new RelaySharedNotes(relay, session?.token ?? null), code, {
      session,
      nodeId: nodeId(),
    })
  }, [relay, code])
  // Signing in happens on the app's own page, which comes back here when it is done.
  const signIn = useCallback(() => {
    savePendingNote(code)
    location.assign(`${location.origin}/`)
  }, [code])
  return <Guest make={make} signIn={loadSession(relay) ? undefined : signIn} />
}

/**
 * The demo's shared note: `?astraNote=demo` opens the demo workspace's "Product ideas" as a guest who may
 * comment; `&role=view|comment|edit` picks the role and `&anon` reads it signed out.
 */
function SharedNoteDemo({ code }: { code: string }) {
  const make = useCallback(() => {
    const source = new MockClient({ seed: demoSeed, latency: 0 })
    const asked = params.get('role')
    const role: NoteRole = asked === 'view' || asked === 'edit' ? asked : 'comment'
    const anon = params.has('anon')
    const me = anon
      ? null
      : ({ kind: 'person', id: 'p-gh-priya', name: 'Priya Nair', initials: 'PN' } as const)
    const notes = new MockSharedNotes(source, {
      role: anon ? 'view' : role,
      me,
      signInFor: anon && role !== 'view' ? role : null,
    })
    const full = code.includes('~') ? code : `ns-demo~nt-ideas~${demoSeed.workspaceId}`
    return new SharedNoteClient(notes, full, { session: me ? { person: me } : null, pollMs: 1000 })
  }, [code])
  const signIn = useCallback(() => {
    const next = new URL(location.href)
    next.searchParams.delete('anon')
    location.assign(next.toString())
  }, [])
  return <Guest make={make} signIn={params.has('anon') ? signIn : undefined} />
}

/** No relay configured: the design's demo workspace, fully in the browser. `?signin` previews the sign-in flow. */
function Demo() {
  const [signedIn, setSignedIn] = useState(!params.has('signin'))
  const client = useMemo(
    () =>
      new MockClient({
        seed: demoSeed,
        latency: params.has('instant') ? 0 : 600,
        decisionModel: demoDecisionModel,
      }),
    [],
  )
  const auth = useMemo(() => new MockAuth(), [])
  // Demo SSH hosts so the Remote hosts screen, the palette and the header show real states.
  const ssh = useMemo(
    () =>
      new MockSshHost(
        true,
        ['build-box', 'gpu-01', 'bare-vm', 'down-host'],
        'ws-local',
        params.has('instant') ? 0 : 600,
      ),
    [],
  )
  // Demo GPU providers, so the GPU compute screen shows offers, a rental and an attach without a real account.
  // Glows.AI is set up too, so the image picker and the detailed configuration can be tried.
  const gpu = useMemo(() => new MockGpuHost(['lambda', 'glows']), [])
  // Demo trackers, so Mission Control's issues can be tried without an account; nothing leaves the page.
  const issues = useMemo(() => new MockIssuesHost(['github', 'linear']), [])
  // Demo remote access: a laptop to open from the phone layouts, and this computer's offer on the desktop.
  const remoteAccess = useMemo(() => new MockRemoteAccess(), [])
  // The code editor opens real folders here too, beside the demo's files.
  const folders = useMemo(() => browserFolders('demo'), [])
  // Demo credit: some of the grant spent, so the meter has something to show.
  const credit = useMemo<HostCredit>(() => {
    // Mark is a Pro member: this month's allowance, partly spent, on top of what is left of the grant.
    const now = new Date()
    const mock = new MockCredit({
      balanceMicros: 4_120_000 + 11_800_000,
      member: {
        period: now.toISOString().slice(0, 7),
        grantedMicros: 15_000_000,
        usedMicros: 3_200_000,
        resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(),
      },
    })
    return { balance: () => mock.balance(), offer: async () => DEMO_OFFER }
  }, [])
  // Demo cloud sandbox: it comes up after a moment and joins the workspace as a runner node.
  const sandbox = useMemo(
    () =>
      new MockSandbox({
        usedMinutes: 42,
        startupReads: params.has('instant') ? 1 : 2,
        onRunning: (nodeId) =>
          void client.submit([
            {
              type: 'put',
              entity: {
                kind: 'node',
                id: nodeId,
                name: 'Astra Cloud sandbox',
                ownerId: client.getState().me,
                platform: 'linux',
                startedAt: new Date().toISOString(),
              },
            },
          ]),
      }),
    [client],
  )
  if (!signedIn)
    return (
      <SignIn
        auth={auth}
        devAuth={devAuth}
        onSignedIn={() => {
          setTimeout(() => setSignedIn(true), 600)
        }}
      />
    )
  return (
    <Workspace
      gpu={gpu}
      issues={issues}
      client={client}
      ssh={ssh}
      remoteAccess={remoteAccess}
      credit={credit}
      sandbox={sandbox}
      folders={folders}
      onSignOut={params.has('signin') ? () => setSignedIn(false) : undefined}
    />
  )
}

const DEMO_OFFER: CreditOffer = {
  enabled: true,
  grantMicros: 5_000_000,
  memberMonthlyMicros: 5_000_000,
  levels: {
    sync: { monthlyMicros: 5_000_000 },
    pro: { monthlyMicros: 15_000_000 },
    max: { monthlyMicros: 90_000_000 },
  },
  astraAgent: true,
  decisions: true,
  models: DEFAULT_CREDIT_MODELS,
}

/**
 * The demo has no relay to ask, so the rules stand in for the decision model: sure when one shape leads
 * clearly, unsure when two are close, so the demo shows both a decided mission and one that asks.
 */
function demoDecisionModel(input: DecisionInput): DecisionAnswer {
  const answer = decideByRules(input)
  const [first, second] = answer.probabilities
  const lead = (first?.p ?? 0) - (second?.p ?? 0)
  return { ...answer, confidence: Math.min(99, answer.confidence + lead), model: 'demo' }
}

/** The demo sync server sells all three memberships, with the no-card trial of Sync. */
const DEMO_MEMBERS: MemberOffer = {
  enabled: true,
  levels: ['sync', 'pro', 'max'],
  trialDays: 7,
  trialLevel: 'sync',
}

/**
 * A first launch that starts signed in is on day one of the trial, as the relay records it at sign-up.
 * `&trial=3` puts it three days from its end instead (`&trial=1`: its last day), to see the reminder to set up
 * billing.
 */
function trialPlan(personId: string): Entity {
  const left = Number(params.get('trial'))
  const ends = new Date(
    Date.now() + (left >= 1 && left < 7 ? left * 86_400_000 - 6 * 3_600_000 : 7 * 86_400_000),
  ).toISOString()
  return {
    kind: 'plan',
    id: personId,
    personId,
    tier: 'pro',
    renewsAt: ends,
    cancelAtPeriodEnd: true,
    level: 'sync',
    trialEndsAt: ends,
  }
}

/** A new workspace on a machine that runs agents: the catalog, no repository, and this browser as its runner. */
const firstRunSeed: SeedFile = {
  ...starterSeed,
  entities: [
    ...starterSeed.entities,
    {
      kind: 'node',
      id: 'n-browser',
      name: 'This computer',
      ownerId: starterSeed.me,
      platform: 'macos',
      startedAt: new Date().toISOString(),
    },
  ],
}

/**
 * `?firstrun`: the desktop app's first launch, in the browser, to try and to screenshot the way in. Nothing is
 * real: signing in is a click, and the folder picker answers with a made-up path.
 * `?firstrun=in` starts signed in.
 */
const startsSignedIn = params.get('firstrun') === 'in'
const DEMO_PERSON = { name: 'Ada Lovelace', initials: 'AL' }

function FirstRun() {
  const [signedIn, setSignedIn] = useState(startsSignedIn)
  // Signing in reopens the app on the account's workspace, where the relay has started the trial.
  const client = useMemo(
    () =>
      new MockClient({
        seed: signedIn
          ? {
              ...firstRunSeed,
              entities: [
                // The account's own name, as the sync server would have it.
                ...firstRunSeed.entities.map((e) =>
                  e.kind === 'person' && e.id === firstRunSeed.me ? { ...e, ...DEMO_PERSON } : e,
                ),
                trialPlan(firstRunSeed.me),
              ],
            }
          : firstRunSeed,
        latency: params.has('instant') ? 0 : 600,
        decisionModel: demoDecisionModel,
      }),
    [signedIn],
  )
  const mock = useMemo(() => new MockCredit(), [])
  // GitHub on this machine, signed out: approving the code (a moment, here) signs it in.
  const github = useMemo(() => {
    const gh = new MockGithub(null, new MockAuth(undefined, params.has('instant') ? 1 : 3))
    gh.afterSignIn = () => gh.signedInAs('octocat')
    return gh
  }, [])
  const host = useMemo<HostCapabilities>(() => {
    const account: HostAccount = {
      server: 'goastra.cloud.run',
      person: signedIn ? { kind: 'person', id: starterSeed.me, ...DEMO_PERSON } : null,
      // An Astra account, as on goastra.cloud.run: SIGN UP opens the account page; here it signs in at once.
      auth: () =>
        Object.assign(new MockAuth(), {
          memberSignIn: async () => ({
            token: 'demo',
            workspaceId: firstRunSeed.workspaceId,
            person: { kind: 'person' as const, id: starterSeed.me, ...DEMO_PERSON },
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          }),
        }),
      signIn: async () => setSignedIn(true),
    }
    return {
      account,
      github,
      pickFolder: async () => '/Users/you/code/gateway',
      agentSecrets: new MockAgentSecrets(),
      // Stripe's page would open in the browser; here nothing opens, and the app says where to look.
      billing: signedIn ? { upgrade: async () => {}, manage: async () => {}, elsewhere: true } : undefined,
      credit: {
        balance: signedIn ? () => mock.balance() : undefined,
        offer: async () => DEMO_OFFER,
        members: async () => DEMO_MEMBERS,
      },
      appVersion: __ASTRA_VERSION__,
      updates,
    }
  }, [signedIn, mock, github])
  return (
    <AstraApp
      // A different workspace: nothing on screen carries over.
      key={signedIn ? 'in' : 'out'}
      client={client}
      platform={platformFromUrl()}
      host={host}
      telemetry={telemetry}
    />
  )
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    /* offline cache unavailable; the app still works online */
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {sharedNote ? (
      relayUrl ? (
        <SharedNoteGuest relay={relayUrl} code={sharedNote} />
      ) : (
        <SharedNoteDemo code={sharedNote} />
      )
    ) : relayUrl && clerkKey ? (
      <WithMembership publishableKey={clerkKey}>
        {(membership) => <Hosted relay={relayUrl} membership={membership} />}
      </WithMembership>
    ) : relayUrl ? (
      <Hosted relay={relayUrl} />
    ) : params.has('firstrun') ? (
      <FirstRun />
    ) : (
      <Demo />
    )}
  </StrictMode>,
)
