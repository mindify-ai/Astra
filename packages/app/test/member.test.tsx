import { type Auth, AuthError, demoSeed, MockClient, type Session } from '@astra/client'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp, explainSignInError, SignIn } from '../src'

const session: Session = {
  token: 't',
  workspaceId: 'ws-ck-user_1',
  person: { kind: 'person', id: 'p-ck-user_1', name: 'Lin Park', initials: 'LP' },
  expiresAt: '2099-01-01T00:00:00Z',
}
const noDevice: Auth = {
  start: () => Promise.reject(new AuthError('network')),
  poll: () => Promise.reject(new AuthError('network')),
}

describe('Astra accounts on the sign-in screen', () => {
  it('web: SIGN UP and LOG IN lead, and GitHub stays as an alternative', () => {
    const signUp = vi.fn()
    const logIn = vi.fn()
    render(<SignIn auth={noDevice} onSignedIn={vi.fn()} member={{ kind: 'modal', signUp, logIn }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign up →' }))
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(signUp).toHaveBeenCalledOnce()
    expect(logIn).toHaveBeenCalledOnce()
    // GitHub is no longer the primary button.
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeTruthy()
  })

  it('web: shows the shell trading the account in, and its errors', () => {
    const props = { signUp: vi.fn(), logIn: vi.fn() }
    const { rerender } = render(
      <SignIn auth={noDevice} onSignedIn={vi.fn()} member={{ kind: 'modal', ...props, working: true }} />,
    )
    expect(screen.getByText('Signing you in…')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Sign up →' }) as HTMLButtonElement).disabled).toBe(true)
    rerender(
      <SignIn
        auth={noDevice}
        onSignedIn={vi.fn()}
        member={{
          kind: 'modal',
          ...props,
          error: explainSignInError(new AuthError('memberRejected'), 'astra'),
        }}
      />,
    )
    expect(screen.getByRole('alert').textContent).toMatch(/did not accept your Astra account/)
  })

  it('desktop: signs up or logs in in the browser and comes back signed in', async () => {
    let deliver: (s: Session) => void = () => {}
    const memberSignIn = vi.fn(
      (opts?: { onOpened?: (url: string) => void }) =>
        new Promise<Session>((resolve) => {
          opts?.onOpened?.('https://sync.example.com/v1/auth/clerk/begin?redirect=x&challenge=y')
          deliver = resolve
        }),
    )
    const openUrl = vi.fn()
    const onSignedIn = vi.fn()
    render(
      <SignIn
        auth={{ ...noDevice, memberSignIn }}
        onSignedIn={onSignedIn}
        openUrl={openUrl}
        member={{ kind: 'browser' }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign up or log in →' }))
    expect(await screen.findByText('Waiting for you to sign in')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Use a code instead' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open the sign-in page again' }))
    expect(openUrl).toHaveBeenCalledWith(
      'https://sync.example.com/v1/auth/clerk/begin?redirect=x&challenge=y',
    )
    await act(async () => deliver(session))
    expect(await screen.findByText(/Signed in as Lin Park/)).toBeTruthy()
    expect(onSignedIn).toHaveBeenCalledWith(session)
  })

  it('desktop: hides the button when the auth cannot sign in an Astra account', () => {
    render(<SignIn auth={noDevice} onSignedIn={vi.fn()} member={{ kind: 'browser' }} />)
    expect(screen.queryByRole('button', { name: 'Sign up or log in →' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeTruthy()
  })
})

describe('Astra account in Settings', () => {
  it('shows the account and opens its page', async () => {
    const manage = vi.fn()
    render(
      <AstraApp
        client={new MockClient({ seed: demoSeed, latency: 0 })}
        platform="mac"
        history={{ memory: '/settings' }}
        host={{ membership: { email: 'lin@example.com', manage }, signOut: vi.fn() }}
      />,
    )
    const account = await screen.findByRole('region', { name: 'Account' })
    expect(within(account).getByText('lin@example.com')).toBeTruthy()
    fireEvent.click(within(account).getByRole('button', { name: 'Manage account' }))
    expect(manage).toHaveBeenCalledOnce()
  })
})
