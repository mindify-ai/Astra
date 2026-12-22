import { explainSignInError } from '@astra/app'
import { isAppRedirect, isPhoneAppRedirect, type MemberExchange } from '@astra/client'
import { Button, buttonClass, Eyebrow, LogoMark, Spec, Status } from '@astra/ui'
import { useState } from 'react'
import type { Membership } from './membership'

type Phase =
  | { kind: 'confirm' }
  | { kind: 'working' }
  | { kind: 'done'; url: string }
  | { kind: 'error'; message: string }

const validChallenge = (c: string) => /^[A-Za-z0-9._~-]{43,128}$/.test(c)

/**
 * The desktop or phone app's sign-in, finished here. The app opened the relay's `/v1/auth/clerk/begin`, which sent
 * this browser here with the app's own address and PKCE challenge. Sign up or log in, confirm, and the relay hands
 * the app a one-time code that only it can trade in.
 */
export function Handoff({
  membership,
  auth,
  redirect,
  challenge,
}: {
  membership: Membership | null
  auth: MemberExchange
  redirect: string
  challenge: string
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'confirm' })
  const valid = isAppRedirect(redirect) && validChallenge(challenge)
  const phone = isPhoneAppRedirect(redirect)
  const app = phone ? 'phone app' : 'desktop app'

  const handOff = async () => {
    if (!membership) return
    setPhase({ kind: 'working' })
    try {
      const token = await membership.token()
      if (!token) throw new Error('signed out')
      const url = await auth.memberHandoff(token, redirect, challenge)
      setPhase({ kind: 'done', url })
      location.assign(url)
    } catch (e) {
      setPhase({ kind: 'error', message: explainSignInError(e, 'astra') })
    }
  }

  let body: React.ReactNode
  if (!valid) {
    body = (
      <p role="alert" className="m-0">
        <Status tone="danger">This sign-in link is not valid. Start again from the Astra app.</Status>
      </p>
    )
  } else if (!membership) {
    body = (
      <p role="alert" className="m-0">
        <Status tone="danger">Astra accounts are not set up on this web app.</Status>
      </p>
    )
  } else if (membership.failed) {
    body = (
      <p role="alert" className="m-0">
        <Status tone="danger">
          Astra accounts are unavailable right now. Try again later, or continue with GitHub in the app.
        </Status>
      </p>
    )
  } else if (!membership.loaded) {
    body = <Status tone="working">Loading</Status>
  } else if (!membership.signedIn) {
    body = (
      <>
        <p className="m-0 max-w-[640px] text-ink-muted">
          Sign up or log in to your Astra account to finish signing in to the {app}.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button size="lg" onClick={() => membership.signUp()}>
            Sign up →
          </Button>
          <Button size="lg" variant="outline" onClick={() => membership.logIn()}>
            Log in
          </Button>
        </div>
      </>
    )
  } else if (phase.kind === 'done') {
    body = (
      <>
        <p role="status" className="m-0">
          <Status tone="success">You're signed in. Go back to the Astra app; you can close this tab.</Status>
        </p>
        {phone ? (
          // A phone's browser may not open the app by itself.
          <a href={phase.url} className={buttonClass('primary', 'lg', 'self-start')}>
            Open Astra
          </a>
        ) : null}
      </>
    )
  } else {
    body = (
      <>
        <p className="m-0 max-w-[640px] text-ink-muted">
          Sign in to the Astra {app} on this {phone ? 'phone' : 'computer'} as{' '}
          <b className="font-semibold text-ink">{membership.name ?? membership.email ?? 'you'}</b>? Continue
          only if you just chose to sign in from the app.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button size="lg" disabled={phase.kind === 'working'} onClick={() => void handOff()}>
            {phase.kind === 'working' ? 'Signing in…' : 'Continue →'}
          </Button>
          <Button
            size="lg"
            variant="outline"
            disabled={phase.kind === 'working'}
            onClick={() => void membership.signOut()}
          >
            Use another account
          </Button>
        </div>
        {phase.kind === 'error' ? (
          <p role="alert" className="m-0">
            <Status tone="danger">{phase.message}</Status>
          </p>
        ) : null}
      </>
    )
  }

  return (
    <div className="flex min-h-dvh flex-col bg-surface text-ink">
      <header className="flex min-h-14 items-center gap-x-6 box-border px-6">
        <span className="flex items-center gap-3">
          <LogoMark />
          <span className="text-label tracking-[0.22em]">ASTRA</span>
        </span>
        <div className="grow" />
        <Spec>By Mindify AI</Spec>
      </header>
      <main className="flex grow items-end box-border p-6 sm:p-12">
        <div className="flex max-w-[960px] flex-col gap-6">
          <Eyebrow>{phone ? 'Phone app' : 'Desktop app'}</Eyebrow>
          <h1 className="m-0 text-display-md uppercase">Sign in to Astra</h1>
          {body}
          <Spec as="p" className="m-0 mt-6">
            Astra never sees your password. The {app} gets its own session.
          </Spec>
        </div>
      </main>
    </div>
  )
}
