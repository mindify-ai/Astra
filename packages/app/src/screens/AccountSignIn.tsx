import { type Auth, AuthError, DEFAULT_SYNC_SERVER, type Provider, serverBaseUrl } from '@astra/client'
import { buttonClass } from '@astra/ui'
import { Link, Navigate } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { useHost } from '../context'
import { AppHeader } from '../shell/AppHeader'
import { SignIn } from './SignIn'

/** Stands in until there is a way to sign in (the buttons are disabled meanwhile). */
const noServer: Auth = {
  start: () => Promise.reject(new AuthError('network')),
  poll: () => Promise.reject(new AuthError('network')),
}

const localFolder = (
  <Link to="/setup/repo" search={{ source: 'local' }} className={buttonClass('outline', 'lg')}>
    Open a local folder
  </Link>
)

/**
 * "Sign in to sync" in the desktop and mobile apps: always through a sync server (goastra.cloud.run unless you
 * signed in to another, or type one), which reopens the app on that workspace so teammates, the web and phones
 * join it. It never signs in to GitHub on this machine; that is `GithubSignIn`. Without the capability (web,
 * tests) it goes on to choosing a repository.
 */
export function AccountSignIn({ provider }: { provider?: Provider }) {
  const { account, openUrl, copy, focusWindow } = useHost()
  const [server, setServer] = useState(account?.server || DEFAULT_SYNC_SERVER)
  const base = serverBaseUrl(server)
  const auth = useMemo(() => (account && base ? account.auth(base) : null), [account, base])
  if (!account) return <Navigate to="/setup/repo" search={provider ? { source: provider } : {}} />
  return (
    <SignIn
      auth={auth ?? noServer}
      server={{ value: server, onChange: setServer, valid: auth !== null }}
      lead="Sign in to sync this workspace with your team, the web app and your phone. This does not sign you in to GitHub on this machine."
      autoStart={auth ? provider : undefined}
      openUrl={openUrl}
      copyText={copy}
      onSignedIn={(session) => {
        focusWindow?.()
        return account.signIn(base ?? '', session)
      }}
      header={<AppHeader border={false} byline="SIGN IN TO SYNC" />}
      // An Astra account (sign up or log in in the browser), or GitHub as the identity, through the server.
      member={auth?.memberSignIn ? { kind: 'browser' } : undefined}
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
