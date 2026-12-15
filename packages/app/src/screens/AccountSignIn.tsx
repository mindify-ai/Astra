import {
  ASTRA_MEMBER,
  type Auth,
  AuthError,
  DEFAULT_SYNC_SERVER,
  memberLevel,
  type Provider,
  serverBaseUrl,
} from '@astra/client'
import { buttonClass } from '@astra/ui'
import { Link, Navigate } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { useHost } from '../context'
import { offerWords, useCredit } from '../credit'
import { PlanCards } from '../shared/plans'
import { AppHeader } from '../shell/AppHeader'
import { SignIn } from './SignIn'

/** Stands in until there is a server to sign in to (the Astra account button is disabled meanwhile). */
export const noServer: Auth = {
  start: () => Promise.reject(new AuthError('network')),
  poll: () => Promise.reject(new AuthError('network')),
  memberSignIn: () => Promise.reject(new AuthError('network')),
}

const localFolder = (
  <Link to="/setup/repo" search={{ source: 'local' }} className={buttonClass('outline', 'lg')}>
    Open a local folder
  </Link>
)

/**
 * "Start free" and "Sign in to sync" in the desktop and mobile apps: your Astra account, on a sync server (goastra.cloud.run unless
 * you signed in to another, or type one), which reopens the app on that workspace so teammates, the web and phones
 * join it. It never signs in with GitHub; that is `GithubSignIn`, for your repositories on this machine. Without the capability (web,
 * tests) it goes on to choosing a repository.
 */
export function AccountSignIn({ provider }: { provider?: Provider }) {
  const { account, openUrl, copy, focusWindow } = useHost()
  // What the sync server this app would sign in to gives a new account, when it gives anything.
  const { offer, members } = useCredit()
  const trialDays = members?.trialDays ?? 0
  const [server, setServer] = useState(account?.server || DEFAULT_SYNC_SERVER)
  const base = serverBaseUrl(server)
  const auth = useMemo(() => (account && base ? account.auth(base) : null), [account, base])
  if (!account) return <Navigate to="/setup/repo" search={provider ? { source: provider } : {}} />
  return (
    <SignIn
      auth={auth ?? noServer}
      server={{ value: server, onChange: setServer, valid: auth !== null }}
      lead={
        trialDays > 0
          ? `Sign up with your Astra account and your first ${trialDays} days of ${memberLevel(ASTRA_MEMBER.trialLevel).name} are free, no card: Astra’s own agents work on your code at once, Astra Code and Astra Agent on Astra Cloud${offer ? `, with ${offerWords(offer)}` : ''}, and this workspace syncs with your team, the web app and your phone. Signing in with GitHub is separate: it only lists and clones your repositories on this machine.`
          : offer
            ? `Sign in with your Astra account. It is free, and comes with ${offerWords(offer)} for the built-in agent: no card. Astra Members also sync this workspace with their team, the web app and their phone. Signing in with GitHub is separate: it only lists and clones your repositories on this machine.`
            : 'Sign in with your Astra account to sync this workspace with your team, the web app and your phone. Signing in with GitHub is separate: it only lists and clones your repositories on this machine.'
      }
      trialDays={trialDays}
      plans={
        members ? (
          <PlanCards compact offer={offer} offered={members.levels} credit={offer?.enabled === true} />
        ) : undefined
      }
      openUrl={openUrl}
      copyText={copy}
      onSignedIn={(session) => {
        focusWindow?.()
        return account.signIn(base ?? '', session)
      }}
      header={<AppHeader border={false} byline={offer ? 'YOUR ASTRA ACCOUNT' : 'SIGN IN TO SYNC'} />}
      // An Astra account, in the browser. GitHub is not offered here: it is its own sign-in (`GithubSignIn`).
      member={{ kind: 'browser' }}
      localAction={localFolder}
    />
  )
}

/**
 * Signing in with GitHub on this machine (desktop app): the app's own OAuth client, so the Repo screen can list
 * and clone your repositories. It never signs in to a sync server; that is `AccountSignIn`. Without the
 * capability (web, phones) it goes on to choosing a repository.
 */
export function GithubSignIn() {
  const { github, openUrl, copy, focusWindow } = useHost()
  // Already signed in (or no GitHub here): straight on to your repositories.
  if (!github || github.login) return <Navigate to="/setup/repo" search={{ source: 'github' }} />
  return (
    <SignIn
      auth={github.auth}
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
      localAction={localFolder}
    />
  )
}
