import { ClerkProvider, useAuth, useClerk, useUser } from '@clerk/react'
import { type ReactNode, useMemo } from 'react'

/**
 * Astra accounts (Clerk), as the web shell uses them. Only this file and `main.tsx` know about Clerk; the
 * shared UI gets plain callbacks (`SignIn`'s `member`, `HostCapabilities.membership`).
 */
export interface Membership {
  /** False until Clerk has loaded; nothing else is meaningful before. */
  loaded: boolean
  /** Clerk could not load (offline, blocked, or a wrong key): Astra accounts are unavailable. */
  failed: boolean
  signedIn: boolean
  name: string | null
  email: string | null
  /** Opens Clerk's sign-up dialog; after a redirect (OAuth) the browser comes back to `returnTo`. */
  signUp: (returnTo?: string) => void
  logIn: (returnTo?: string) => void
  /** Opens the account's own page (profile, email, password, connected accounts, sessions). */
  manage: () => void
  signOut: () => Promise<void>
  /** The current Clerk session token, for the relay to trade in. */
  token: () => Promise<string | null>
}

/**
 * Clerk's dialogs drawn with Astra's tokens. The values are the theme's CSS variables, so the dialogs follow
 * the light and dark themes: square corners (2px inputs), invert-filled primary buttons, the overlay surface.
 */
const appearance = {
  variables: {
    colorPrimary: 'var(--invert)',
    colorPrimaryForeground: 'var(--on-invert)',
    colorBackground: 'var(--surface-overlay)',
    colorForeground: 'var(--ink)',
    colorMuted: 'var(--surface-raised)',
    colorMutedForeground: 'var(--ink-muted)',
    colorInput: 'var(--surface-raised)',
    colorInputForeground: 'var(--ink)',
    colorBorder: 'var(--line-strong)',
    colorRing: 'var(--signal)',
    colorNeutral: 'var(--ink)',
    colorDanger: 'var(--danger)',
    colorSuccess: 'var(--success)',
    colorWarning: 'var(--warning)',
    colorModalBackdrop: 'var(--scrim)',
    fontFamily: 'var(--font-sans)',
    borderRadius: '2px',
  },
  elements: {
    cardBox: { borderRadius: 0, border: '1px solid var(--line)', boxShadow: 'var(--elevation-lg)' },
    card: { borderRadius: 0, boxShadow: 'none' },
    formButtonPrimary: {
      borderRadius: 0,
      textTransform: 'uppercase',
      letterSpacing: '0.14em',
      fontWeight: 600,
      boxShadow: 'none',
    },
    socialButtonsBlockButton: { borderRadius: 0 },
    footer: { background: 'var(--surface-alt)' },
  },
} as const

function Bridge({ children }: { children: (m: Membership) => ReactNode }) {
  const { isLoaded, isSignedIn, getToken } = useAuth()
  const clerk = useClerk()
  const { user } = useUser()
  const membership = useMemo<Membership>(
    () => ({
      loaded: isLoaded,
      failed: clerk.status === 'error',
      signedIn: isLoaded && isSignedIn === true,
      name: user?.fullName || user?.username || null,
      email: user?.primaryEmailAddress?.emailAddress ?? null,
      signUp: (returnTo = location.href) =>
        clerk.openSignUp({ forceRedirectUrl: returnTo, signInForceRedirectUrl: returnTo }),
      logIn: (returnTo = location.href) =>
        clerk.openSignIn({ forceRedirectUrl: returnTo, signUpForceRedirectUrl: returnTo }),
      manage: () => clerk.openUserProfile(),
      signOut: () => clerk.signOut(),
      token: () => getToken(),
    }),
    [isLoaded, isSignedIn, user, clerk, clerk.status, getToken],
  )
  return <>{children(membership)}</>
}

/** Clerk around the hosted web app; `children` gets the membership to sign in with. */
export function WithMembership({
  publishableKey,
  children,
}: {
  publishableKey: string
  children: (m: Membership) => ReactNode
}) {
  return (
    <ClerkProvider publishableKey={publishableKey} appearance={appearance} afterSignOutUrl="/">
      <Bridge>{children}</Bridge>
    </ClerkProvider>
  )
}
