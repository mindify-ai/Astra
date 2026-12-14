import { creditSpendable, creditSummary } from '@astra/client'
import { Button, buttonClass, Eyebrow, inlineLinkClass, Spec, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useBuiltinAgent, useGetStarted } from '../builtin'
import { useAstraState, useHost } from '../context'
import { offerWords, useCredit } from '../credit'
import { AppHeader, Page } from '../shell/AppHeader'

/**
 * 1 · Welcome. Signing in with GitHub on this machine (to clone your repositories) and signing in with an Astra
 * account (on a sync server, goastra.cloud.run by default) are separate, and neither signs in to the other.
 * GitLab is hidden for now. The web app signs in before it opens, so it goes straight on to choosing a repository.
 *
 * Where this app runs agents itself and the sync server gives new accounts credit (the desktop app), the first
 * button is "Start free": an Astra account, whose credit pays for the built-in agent. Once signed in, the first
 * button opens a folder, and the built-in agent connects itself.
 */
export function Welcome() {
  const { account, github, signOut } = useHost()
  const s = useAstraState()
  const { offer, balance } = useCredit()
  const builtin = useBuiltinAgent()
  const { openFolder, begin } = useGetStarted()
  // GitHub on this machine (desktop app), not signed in yet: "Continue with GitHub" signs in to it.
  const githubSignIn = github !== undefined && !github.login
  // A sync server this app can sign in to, not signed in yet (desktop and mobile apps).
  const syncSignIn = account !== undefined && account.person === null
  const syncAs = account?.person?.name ?? (signOut && !account ? s.people[s.me]?.name : undefined) ?? null
  // An account is worth having before anything else: its credit runs the agent that ships in this app.
  const startFree = syncSignIn && builtin.here && offer !== null
  // Signed in, on a machine that runs agents: a folder is all that is missing.
  const folderFirst = builtin.here && account?.person != null && openFolder !== null
  const localFolder = openFolder ? (
    <Button
      variant={folderFirst ? 'primary' : 'outline'}
      size="lg"
      onClick={() => void openFolder().then((id) => id && begin())}
    >
      {folderFirst ? 'Open a local folder →' : 'Open a local folder'}
    </Button>
  ) : (
    <Link to="/setup/repo" search={{ source: 'local' }} className={buttonClass('outline', 'lg')}>
      Open a local folder
    </Link>
  )
  return (
    <Page header={<AppHeader border={false} byline="BY MINDIFY AI" />}>
      <main className="relative flex grow items-end overflow-hidden box-border p-6 sm:p-12">
        <div aria-hidden="true" className="pointer-events-none absolute top-6 -right-40 h-[540px] w-[760px]">
          <div className="absolute -top-[72px] -left-24 box-border h-[684px] w-[952px] rounded-[50%] border border-line-subtle" />
          <div className="absolute top-0 left-0 box-border h-[540px] w-[760px] rounded-[50%] border border-line" />
          <div className="absolute top-[266px] -left-1 size-2 rounded-full bg-signal" />
        </div>
        <div className="relative flex max-w-[960px] flex-col">
          <Eyebrow>Multiagent development environment</Eyebrow>
          <h1 className="m-0 mt-6 text-display-md uppercase sm:text-display-lg">
            Every agent. One workspace.
          </h1>
          <p className="m-0 mt-6 max-w-[640px] text-lead text-ink-muted">
            Run agents from any vendor or harness on the same repository, together with your team.
          </p>
          {syncAs || github?.login ? (
            <div role="status" className="m-0 mt-8 flex flex-col gap-2">
              {syncAs ? (
                // In the desktop app an account may be a free one, which has credit and does not sync.
                <Status tone="success">
                  {account?.person ? `Signed in as ${syncAs}` : `Signed in to sync as ${syncAs}`}
                </Status>
              ) : null}
              {github?.login ? <Status tone="success">Signed in to GitHub as @{github.login}</Status> : null}
              {balance ? (
                <Status tone={creditSpendable(balance) ? 'success' : 'idle'}>
                  Astra credit: {creditSummary(balance)}
                </Status>
              ) : null}
            </div>
          ) : null}
          {startFree || folderFirst ? (
            <div className="mt-8 flex flex-wrap gap-3">
              {startFree ? (
                <Link to="/signin" className={buttonClass('primary', 'lg')}>
                  Start free →
                </Link>
              ) : null}
              {localFolder}
              {githubSignIn ? (
                <Link to="/signin/github" className={buttonClass('outline', 'lg')}>
                  Clone from GitHub
                </Link>
              ) : github?.login ? (
                <Link to="/setup/repo" search={{ source: 'github' }} className={buttonClass('outline', 'lg')}>
                  Choose a GitHub repository
                </Link>
              ) : null}
            </div>
          ) : (
            <div className="mt-8 flex flex-wrap gap-3">
              {githubSignIn ? (
                <Link to="/signin/github" className={buttonClass('primary', 'lg')}>
                  Continue with GitHub →
                </Link>
              ) : github?.login ? (
                <Link to="/setup/repo" search={{ source: 'github' }} className={buttonClass('primary', 'lg')}>
                  Choose a GitHub repository →
                </Link>
              ) : syncSignIn ? (
                // No GitHub on this device (phones): signing in to sync comes first.
                <Link to="/signin" className={buttonClass('primary', 'lg')}>
                  Sign in to sync →
                </Link>
              ) : (
                <Link to="/setup/repo" search={{ source: 'github' }} className={buttonClass('primary', 'lg')}>
                  Continue with GitHub →
                </Link>
              )}
              {localFolder}
              {syncSignIn && github !== undefined ? (
                <Link to="/signin" className={buttonClass('outline', 'lg')}>
                  Sign in to sync
                </Link>
              ) : null}
            </div>
          )}
          {startFree && offer ? (
            <p className="m-0 mt-4 max-w-[640px] text-ink-muted">
              {offerWords(offer)} for the built-in agent. No card. Or open a folder now and use your own
              Anthropic key, or any agent you already have.
            </p>
          ) : folderFirst && builtin.canRun ? (
            <p className="m-0 mt-4 max-w-[640px] text-ink-muted">
              The built-in agent is ready. Pick the folder it should work in, then give it a goal.
            </p>
          ) : null}
          <p className="m-0 mt-6">
            <Link to="/guide" className={inlineLinkClass}>
              New to Astra? See how it works, step by step →
            </Link>
          </p>
          <Spec as="p" className="m-0 mt-12">
            Your code stays in your repository. Agents run where you put them.
          </Spec>
        </div>
      </main>
    </Page>
  )
}
