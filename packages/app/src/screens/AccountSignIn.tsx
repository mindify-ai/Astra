import {
  type Auth,
  AuthError,
  DEFAULT_SYNC_SERVER,
  type Provider,
  serverBaseUrl,
  trialLevelOf,
} from '@astra/client'
import { inlineLinkClass } from '@astra/ui'
import { Link, Navigate } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { useAstraState, useHost, usePlatform, useTelemetry } from '../context'
import { useCredit } from '../credit'
import { AppHeader } from '../shell/AppHeader'
import { useStandAlone } from '../shell/Frame'
import { accountLead, TrialPerks } from './Onboarding'
import { SignIn } from './SignIn'

/** Stands in until there is a server to sign in to (the Astra account button is disabled meanwhile). */
export const noServer: Auth = {
  start: () => Promise.reject(new AuthError('network')),
  poll: () => Promise.reject(new AuthError('network')),
  memberSignIn: () => Promise.reject(new AuthError('network')),
}

/**
 * Step 1 of the way in, in the desktop and mobile apps: your Astra account, on a sync server (goastra.cloud.run
 * unless you signed in to another, or change it), which reopens the app on that workspace so teammates, the web and
 * phones join it. One button signs up or logs in, in the browser; a new account starts on the free trial. It never
 * signs in with GitHub; that is GitHub on this machine, for your repositories. Without the capability (web, tests)
 * it goes on to choosing a project.
 */
export function AccountSignIn({ provider }: { provider?: Provider }) {
  useStandAlone()
  const { account, openUrl, copy, focusWindow } = useHost()
  const telemetry = useTelemetry()
  const state = useAstraState()
  const { layout } = usePlatform()
  // What the sync server this app would sign in to sells, and whether it runs Astra Agent.
  const { members, astraAgent } = useCredit()
  const trialDays = members?.trialDays ?? 0
  const [server, setServer] = useState(account?.server || DEFAULT_SYNC_SERVER)
  const base = serverBaseUrl(server)
  const auth = useMemo(() => (account && base ? account.auth(base) : null), [account, base])
  if (!account) return <Navigate to="/setup/repo" search={provider ? { source: provider } : {}} />
  // A workspace with projects is past the way in, and a phone follows projects rather than opening them: signing
  // in there is just signing in.
  const firstRun = layout === 'desktop' && Object.keys(state.repositories).length === 0
  return (
    <SignIn
      auth={auth ?? noServer}
      server={{ value: server, onChange: setServer, valid: auth !== null }}
      step={firstRun ? 'account' : undefined}
      // The first thing a new person reads: a welcome, and how short the way in is.
      title={firstRun ? 'Welcome to Astra.' : undefined}
      eyebrow={firstRun ? 'Three steps to your first mission' : undefined}
      lead={accountLead({ trialDays, trialLevel: trialLevelOf(members), astraAgent })}
      trialDays={trialDays}
      perks={
        trialDays > 0 ? (
          <TrialPerks days={trialDays} level={trialLevelOf(members)} astraAgent={astraAgent} />
        ) : undefined
      }
      openUrl={openUrl}
      copyText={copy}
      onSignedIn={(session) => {
        focusWindow?.()
        return account.signIn(base ?? '', session)
      }}
      header={<AppHeader border={false} byline="BY MINDIFY AI" />}
      // An Astra account, in the browser. GitHub is not offered here: it is its own sign-in (`GithubSignIn`).
      member={{ kind: 'browser' }}
      localAction={
        firstRun ? (
          <Link
            to="/setup/repo"
            className={inlineLinkClass}
            onClick={() => telemetry.capture('onboarding_account_skipped')}
          >
            Use Astra without an account →
          </Link>
        ) : (
          <Link to="/" className={inlineLinkClass}>
            ← Not now
          </Link>
        )
      }
    />
  )
}

/**
 * Signing in with GitHub on this machine (desktop app), from Settings: the app's own OAuth client, so Astra can
 * list and clone your repositories. On the way in the project step does this in place. It never signs in to a sync
 * server; that is `AccountSignIn`. Without the capability (web, phones) it goes on to choosing a project.
 */
export function GithubSignIn() {
  useStandAlone()
  const { github, openUrl, copy, focusWindow } = useHost()
  // Already signed in (or no GitHub here): straight on to your repositories.
  if (!github || github.login) return <Navigate to="/setup/repo" search={{ source: 'github' }} />
  return (
    <SignIn
      auth={github.auth}
      title="Connect GitHub."
      lead="Sign in with GitHub on this machine to list and clone your repositories. This does not sign you in to sync."
      purpose="see your profile and list and clone your repositories"
      autoStart="github"
      openUrl={openUrl}
      copyText={copy}
      // No client secret can ship in an app, so GitHub uses a code: open GitHub with the code already copied,
      // and come back to the front once it is approved.
      openOnCode={openUrl !== undefined}
      onSignedIn={async () => {
        focusWindow?.()
        await github.afterSignIn?.()
      }}
      header={<AppHeader border={false} byline="SIGN IN WITH GITHUB" />}
      localAction={
        <Link to="/setup/repo" search={{ source: 'local' }} className={inlineLinkClass}>
          Open a local folder instead →
        </Link>
      }
    />
  )
}
