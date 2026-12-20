import { memberLevel, onTrial, planLevel, trialDaysLeft, trialLevelOf } from '@astra/client'
import { inlineLinkClass, Status } from '@astra/ui'
import { Link, Navigate } from '@tanstack/react-router'
import { useAstraState, useHost } from '../context'
import { useCredit } from '../credit'
import { AppHeader } from '../shell/AppHeader'
import { SyncPaused } from '../shell/SyncPaused'
import { AccountSignIn } from './AccountSignIn'
import { OnboardingShell } from './Onboarding'
import { ProjectPicker } from './ProjectPicker'

/**
 * The way in to a workspace with no project yet, one question at a time:
 *
 * 1. **Account.** Signed out of a sync server this app can sign in to (the desktop and mobile apps): sign up or
 *    log in, in one click. A new account starts on the free trial, with no card. Going on without an account
 *    stays possible, a line below.
 * 2. **Project.** A folder git manages, or one of your GitHub repositories, cloned here.
 * 3. **First mission.** Home's goal box. On the trial Astra Agent is connected on the way there.
 *
 * The web app signs in before it opens, so it arrives at the second step.
 */
export function Welcome() {
  const { account } = useHost()
  return account && account.person === null ? <AccountSignIn /> : <ProjectStep />
}

/** Step 2: the project agents work on. `source` opens it on GitHub. */
export function ProjectStep({ source }: { source?: 'github' | 'gitlab' | 'local' }) {
  const { pickFolder, github } = useHost()
  const s = useAstraState()
  const here = pickFolder !== undefined || github !== undefined
  // An app that cannot open a project waits for one opened elsewhere, and goes Home when it arrives.
  if (!here && Object.keys(s.repositories).length > 0) return <Navigate to="/" replace />
  return (
    <OnboardingShell
      header={
        <>
          <AppHeader border={false} byline="BY MINDIFY AI" />
          <SyncPaused />
        </>
      }
      step="project"
      wide
      title="Choose a project."
      lead={
        here
          ? 'Agents work on a git repository, each on its own branch. Your code stays on this computer.'
          : 'Agents work on a git repository, on the computer that holds it.'
      }
    >
      <ProjectPicker first initial={source === 'github' ? 'github' : undefined} className="mt-8" />
      <AccountLine />
    </OnboardingShell>
  )
}

/** Who is signed in and how their trial stands, in a line; signed out, where the free trial is. */
function AccountLine() {
  const s = useAstraState()
  const { account, signOut } = useHost()
  const { members } = useCredit()
  const plan = s.plans[s.me]
  const level = planLevel(plan)
  // The desktop app says who signed in; the web app is signed in before it opens, as the person in the workspace.
  const name = account ? account.person?.name : signOut ? s.people[s.me]?.name : undefined
  const days = trialDaysLeft(plan)
  const planWords = !level
    ? null
    : onTrial(plan)
      ? `${memberLevel(level).name} trial, ${days} ${days === 1 ? 'day' : 'days'} left`
      : `${memberLevel(level).name} plan`
  const trialDays = members?.trialDays ?? 0
  return (
    <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-line pt-4">
      {name ? (
        <span role="status" className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <Status tone="success">Signed in as {name}</Status>
          {planWords ? <Status tone="success">{planWords}</Status> : null}
        </span>
      ) : account ? (
        <>
          <Status tone="idle">Not signed in</Status>
          <Link to="/signin" className={inlineLinkClass}>
            {trialDays > 0
              ? `Sign in for ${trialDays} days of ${memberLevel(trialLevelOf(members)).name}, free →`
              : 'Sign in to sync →'}
          </Link>
        </>
      ) : null}
      <div className="grow" />
      <Link to="/guide" className={inlineLinkClass}>
        See how Astra works →
      </Link>
    </div>
  )
}
