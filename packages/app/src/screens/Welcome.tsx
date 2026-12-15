import {
  ASTRA_MEMBER,
  isMember,
  memberLevel,
  onTrial,
  type PlanLevel,
  planLevel,
  trialDaysLeft,
} from '@astra/client'
import { Button, buttonClass, Eyebrow, inlineLinkClass, Spec, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useAstraState, useHost } from '../context'
import { useCredit } from '../credit'
import { useGetStarted, useRunsAgentsHere } from '../getStarted'
import { ASTRA_CLOUD_AGENT_ID, agentCatalog } from '../select'
import { PlanCards } from '../shared/plans'
import { AppHeader, Page } from '../shell/AppHeader'

/** The decorative orbit behind the hero. */
function Orbit() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute top-6 -right-40 h-[540px] w-[760px]">
      <div className="absolute -top-[72px] -left-24 box-border h-[684px] w-[952px] rounded-[50%] border border-line-subtle" />
      <div className="absolute top-0 left-0 box-border h-[540px] w-[760px] rounded-[50%] border border-line" />
      <div className="absolute top-[266px] -left-1 size-2 rounded-full bg-signal" />
    </div>
  )
}

/** "Pro trial, 6 days left", "Max", "Free": the signed-in person's plan in a few words. */
function usePlanWords(): { words: string; member: boolean } | null {
  const s = useAstraState()
  const plan = s.plans[s.me]
  const level = planLevel(plan)
  if (!plan && !level) return null
  if (!level) return { words: 'Free plan', member: false }
  const name = memberLevel(level).name
  if (onTrial(plan)) {
    const days = trialDaysLeft(plan)
    return { words: `${name} trial, ${days} ${days === 1 ? 'day' : 'days'} left`, member: true }
  }
  return { words: `${ASTRA_MEMBER.name} · ${name}`, member: true }
}

/**
 * 1 · Welcome: the entry point. An Astra Member account comes first: signing up starts the free trial (7 days of
 * Pro, no card) where the sync server sells memberships, and with it Astra Agent on Astra Cloud, which works on your
 * code straight away with no key of your own. Then Sync ($10), Pro ($20) or
 * Max ($100) a month; every plan includes syncing. Using Astra without an account stays possible, a line below.
 *
 * Signed in, Welcome says where Astra Agent stands and asks for the repository it works on. Signing in with
 * GitHub on this machine (to clone your repositories) is separate from the Astra account and signs in to neither.
 * The web app signs in before it opens, so it arrives here signed in.
 */
export function Welcome() {
  const { account, github, signOut } = useHost()
  const s = useAstraState()
  const { offer, members } = useCredit()
  // A sync server this app can sign in to, not signed in yet (desktop and mobile apps): the account comes first.
  const signedOut = account !== undefined && account.person === null
  return (
    <Page header={<AppHeader border={false} byline="BY MINDIFY AI" />}>
      <main className="relative flex grow items-end overflow-hidden box-border p-6 sm:p-12">
        <Orbit />
        {signedOut ? (
          <MemberFirst
            trialDays={members?.enabled ? members.trialDays : 0}
            offered={members?.enabled && members.levels.length > 0 ? members.levels : null}
            offer={offer}
            githubSignIn={github !== undefined && !github.login}
          />
        ) : (
          <SignedIn
            syncAs={account?.person?.name ?? (signOut && !account ? s.people[s.me]?.name : undefined) ?? null}
            accountSignedIn={account?.person != null}
            githubLogin={github?.login ?? null}
            githubSignIn={github !== undefined && !github.login}
          />
        )}
      </main>
    </Page>
  )
}

/**
 * Not signed in: the Astra Member account first. Where the sync server sells memberships, signing up starts the
 * free trial and the plans follow; where it only gives credit, the account is free; elsewhere it syncs.
 */
function MemberFirst({
  trialDays,
  offered,
  offer,
  githubSignIn,
}: {
  trialDays: number
  /** The plans the sync server sells; null where it sells none. */
  offered: readonly PlanLevel[] | null
  offer: ReturnType<typeof useCredit>['offer']
  githubSignIn: boolean
}) {
  const { openFolder, begin } = useGetStarted()
  const trial = trialDays > 0
  // Where the sync server sells no membership, Astra Agent is for everyone signed in.
  const agentFree = !trial && offer?.astraAgent === true
  const trialName = memberLevel(ASTRA_MEMBER.trialLevel).name
  const lead = trial
    ? `Sign up and Astra Agent starts working on your code at once, on Astra Cloud with no key of your own. Your first ${trialDays} days of ${trialName} are free, with no card.`
    : agentFree
      ? 'Sign up free and Astra Agent starts working on your code at once, on Astra Cloud with no key of your own.'
      : 'Sign in to your Astra account to sync your workspace across your devices, the web app and your team.'
  return (
    <div className="relative flex w-full max-w-[1040px] flex-col">
      <Eyebrow>{ASTRA_MEMBER.name}</Eyebrow>
      <h1 className="m-0 mt-6 text-display-md uppercase sm:text-display-lg">Every agent. One workspace.</h1>
      <p className="m-0 mt-6 max-w-[680px] text-lead text-ink-muted">{lead}</p>
      <div className="mt-8 flex flex-wrap gap-3">
        <Link to="/signin" className={buttonClass('primary', 'lg')}>
          {trial ? `Start ${trialDays}-day free trial →` : agentFree ? 'Start free →' : 'Sign in to sync →'}
        </Link>
        {trial || agentFree ? (
          <Link to="/signin" className={buttonClass('outline', 'lg')}>
            Log in
          </Link>
        ) : null}
      </div>
      {trial ? (
        <p className="m-0 mt-4 max-w-[680px] text-ink-muted">
          After the trial, choose Sync, Pro or Max. Every plan syncs your workspace across your devices, the
          web app and your team. Cancel any time.
        </p>
      ) : null}
      {offered ? (
        <PlanCards
          className="mt-8"
          compact
          offer={offer}
          offered={offered}
          credit={offer?.enabled === true}
        />
      ) : null}
      <p className="m-0 mt-8 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-muted">
        <span>No account? Astra still runs your own agents on this machine:</span>
        {openFolder ? (
          <button
            type="button"
            className={inlineLinkClass}
            onClick={() => void openFolder().then((id) => id && begin())}
          >
            Open a local folder
          </button>
        ) : (
          <Link to="/setup/repo" search={{ source: 'local' }} className={inlineLinkClass}>
            Open a local folder
          </Link>
        )}
        <span aria-hidden="true">·</span>
        {githubSignIn ? (
          <Link to="/signin/github" className={inlineLinkClass}>
            Clone from GitHub
          </Link>
        ) : (
          <Link to="/setup/repo" search={{ source: 'github' }} className={inlineLinkClass}>
            Choose a GitHub repository
          </Link>
        )}
        <span aria-hidden="true">·</span>
        <Link to="/guide" className={inlineLinkClass}>
          See how it works
        </Link>
      </p>
    </div>
  )
}

/** Signed in (or nothing to sign in to): your plan, where Astra Agent stands, then the repository to work on. */
function SignedIn({
  syncAs,
  accountSignedIn,
  githubLogin,
  githubSignIn,
}: {
  syncAs: string | null
  accountSignedIn: boolean
  githubLogin: string | null
  githubSignIn: boolean
}) {
  const state = useAstraState()
  const runsHere = useRunsAgentsHere()
  const { openFolder, begin } = useGetStarted()
  const plan = usePlanWords()
  const { offer } = useCredit()
  const astraAgent = agentCatalog(state.agents).find((a) => a.id === ASTRA_CLOUD_AGENT_ID)
  // Signed in, on a machine that runs agents: a folder is all that is missing.
  const folderFirst = runsHere && accountSignedIn && openFolder !== null
  const agentWords =
    !folderFirst || !astraAgent || offer?.astraAgent !== true
      ? null
      : astraAgent.status === 'connected'
        ? 'Astra Agent is connected. Pick the folder it should work in, then give it a goal.'
        : isMember(state)
          ? 'Astra Agent on Astra Cloud comes with your membership. Pick a folder, then connect it on the next screen: no key needed.'
          : 'Astra Agent on Astra Cloud comes with Astra Member and its free trial. Pick a folder, then connect an agent.'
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
    <div className="relative flex w-full max-w-[1040px] flex-col">
      <Eyebrow>Multiagent development environment</Eyebrow>
      <h1 className="m-0 mt-6 text-display-md uppercase sm:text-display-lg">Every agent. One workspace.</h1>
      <p className="m-0 mt-6 max-w-[640px] text-lead text-ink-muted">
        Run agents from any vendor or harness on the same repository, together with your team.
      </p>
      {syncAs || githubLogin || plan ? (
        <div role="status" className="m-0 mt-8 flex flex-col gap-2">
          {syncAs ? (
            // In the desktop app an account may be a free one, which does not sync.
            <Status tone="success">
              {accountSignedIn ? `Signed in as ${syncAs}` : `Signed in to sync as ${syncAs}`}
            </Status>
          ) : null}
          {plan ? <Status tone={plan.member ? 'success' : 'idle'}>Plan: {plan.words}</Status> : null}
          {githubLogin ? <Status tone="success">Signed in to GitHub as @{githubLogin}</Status> : null}
        </div>
      ) : null}
      <div className="mt-8 flex flex-wrap gap-3">
        {folderFirst ? localFolder : null}
        {githubSignIn ? (
          <Link to="/signin/github" className={buttonClass(folderFirst ? 'outline' : 'primary', 'lg')}>
            {folderFirst ? 'Clone from GitHub' : 'Continue with GitHub →'}
          </Link>
        ) : (
          <Link
            to="/setup/repo"
            search={{ source: 'github' }}
            className={buttonClass(folderFirst ? 'outline' : 'primary', 'lg')}
          >
            {githubLogin ? 'Choose a GitHub repository' : 'Continue with GitHub →'}
          </Link>
        )}
        {folderFirst ? null : localFolder}
      </div>
      {agentWords ? <p className="m-0 mt-4 max-w-[640px] text-ink-muted">{agentWords}</p> : null}
      <p className="m-0 mt-6 flex flex-wrap gap-x-4">
        <Link to="/guide" className={inlineLinkClass}>
          New to Astra? See how it works, step by step →
        </Link>
        {plan && !plan.member ? (
          <Link to="/settings" hash="membership" className={inlineLinkClass}>
            Become an Astra Member →
          </Link>
        ) : null}
      </p>
      <Spec as="p" className="m-0 mt-12">
        Your code stays in your repository. Agents run where you put them.
      </Spec>
    </div>
  )
}
