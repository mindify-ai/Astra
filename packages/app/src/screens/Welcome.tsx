import {
  ASTRA_MEMBER,
  creditSpendable,
  creditSummary,
  memberLevel,
  onTrial,
  type PlanLevel,
  planLevel,
  trialDaysLeft,
} from '@astra/client'
import { Button, buttonClass, Eyebrow, inlineLinkClass, RadioCard, Spec, Status } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import {
  type AstraAgentChoice,
  storeAgentChoice,
  storedAgentChoice,
  useBuiltinAgent,
  useGetStarted,
  useHostedAgent,
} from '../builtin'
import { useAstraState, useHost } from '../context'
import { offerWords, useCredit } from '../credit'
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
 * Pro, no card) where the sync server sells memberships, and with it Astra's own agents, which work on your code
 * straight away: Astra Code (Claude on Astra credit) or Astra Agent on Astra Cloud. Then Sync ($10), Pro ($20) or
 * Max ($100) a month; every plan includes syncing. Using Astra without an account stays possible, a line below.
 *
 * Signed in, Welcome asks which of Astra's agents should start and which repository it works on. Signing in with
 * GitHub on this machine (to clone your repositories) is separate from the Astra account and signs in to neither.
 * The web app signs in before it opens, so it arrives here signed in.
 */
export function Welcome() {
  const { account, github, signOut } = useHost()
  const s = useAstraState()
  const { offer, balance, members } = useCredit()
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
            balanceWords={balance ? creditSummary(balance) : null}
            balanceSpendable={balance ? creditSpendable(balance) : false}
            offerWords={offer ? offerWords(offer) : null}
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
  const credit = offer?.enabled ? offerWords(offer) : null
  const trialName = memberLevel(ASTRA_MEMBER.trialLevel).name
  const lead = trial
    ? `Sign up and Astra’s own agents start working on your code at once: Astra Code, or Astra Agent on Astra Cloud. Your first ${trialDays} days of ${trialName} are free, with no card.`
    : credit
      ? 'Sign up and Astra Code starts working on your code at once, on Astra credit: no key of your own needed.'
      : 'Sign in to your Astra account to sync your workspace across your devices, the web app and your team.'
  return (
    <div className="relative flex w-full max-w-[1040px] flex-col">
      <Eyebrow>{ASTRA_MEMBER.name}</Eyebrow>
      <h1 className="m-0 mt-6 text-display-md uppercase sm:text-display-lg">Every agent. One workspace.</h1>
      <p className="m-0 mt-6 max-w-[680px] text-lead text-ink-muted">{lead}</p>
      <div className="mt-8 flex flex-wrap gap-3">
        <Link to="/signin" className={buttonClass('primary', 'lg')}>
          {trial ? `Start ${trialDays}-day free trial →` : credit ? 'Start free →' : 'Sign in to sync →'}
        </Link>
        {trial || credit ? (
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
      ) : credit ? (
        <p className="m-0 mt-4 max-w-[680px] text-ink-muted">{credit} for the built-in agent. No card.</p>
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

/** Signed in (or nothing to sign in to): which of Astra's agents starts, then the repository it works on. */
function SignedIn({
  syncAs,
  accountSignedIn,
  githubLogin,
  githubSignIn,
  balanceWords,
  balanceSpendable,
  offerWords: grant,
}: {
  syncAs: string | null
  accountSignedIn: boolean
  githubLogin: string | null
  githubSignIn: boolean
  balanceWords: string | null
  balanceSpendable: boolean
  offerWords: string | null
}) {
  const builtin = useBuiltinAgent()
  const hosted = useHostedAgent()
  const { openFolder, begin } = useGetStarted()
  const plan = usePlanWords()
  // Astra's agents can run here (the desktop app): choose one. Astra Agent only where the sync server offers it.
  const choose = builtin.here && accountSignedIn
  const [choice, setChoiceState] = useState<AstraAgentChoice>(storedAgentChoice)
  const setChoice = (c: AstraAgentChoice) => {
    storeAgentChoice(c)
    setChoiceState(c)
  }
  const chosen: AstraAgentChoice = choice === 'viorant' && hosted.offered ? 'viorant' : 'cloud'
  const ready = chosen === 'viorant' ? hosted.canRun : builtin.canRun
  const go = () => begin(chosen)
  return (
    <div className="relative flex w-full max-w-[1040px] flex-col">
      <Eyebrow>Multiagent development environment</Eyebrow>
      <h1 className="m-0 mt-6 text-display-md uppercase sm:text-display-lg">Every agent. One workspace.</h1>
      <p className="m-0 mt-6 max-w-[640px] text-lead text-ink-muted">
        {choose
          ? 'Choose which of Astra’s agents starts, then the repository it works on. Add agents from any vendor beside it whenever you like.'
          : 'Run agents from any vendor or harness on the same repository, together with your team.'}
      </p>
      {syncAs || githubLogin || plan ? (
        <div role="status" className="m-0 mt-8 flex flex-col gap-2">
          {syncAs ? (
            <Status tone="success">
              {accountSignedIn ? `Signed in as ${syncAs}` : `Signed in to sync as ${syncAs}`}
            </Status>
          ) : null}
          {plan ? <Status tone={plan.member ? 'success' : 'idle'}>Plan: {plan.words}</Status> : null}
          {githubLogin ? <Status tone="success">Signed in to GitHub as @{githubLogin}</Status> : null}
          {balanceWords ? (
            <Status tone={balanceSpendable ? 'success' : 'idle'}>Astra credit: {balanceWords}</Status>
          ) : null}
        </div>
      ) : null}
      {choose ? (
        <fieldset className="m-0 mt-8 flex max-w-[880px] flex-wrap gap-3 border-0 p-0">
          <legend className="mb-3 p-0">
            <Spec>Astra’s agent</Spec>
          </legend>
          <RadioCard
            name="astra-agent"
            checked={chosen === 'cloud'}
            onChange={() => setChoice('cloud')}
            title="Astra Code"
            description={
              builtin.connected
                ? 'Connected. The built-in coding agent works in your repository on this machine, on Claude paid from your Astra credit.'
                : 'The built-in coding agent works in your repository on this machine, in its own git worktree, on Claude paid from your Astra credit or your own Anthropic key.'
            }
          />
          <RadioCard
            name="astra-agent"
            checked={chosen === 'viorant'}
            onChange={() => setChoice('viorant')}
            title="Astra Agent on Astra Cloud"
            description={
              hosted.offered
                ? 'Astra’s own agent, hosted on Viorant and run by Astra Cloud. It comes with your membership and its free trial: no key needed.'
                : 'Not offered by this sync server yet.'
            }
          />
        </fieldset>
      ) : null}
      <div className="mt-8 flex flex-wrap gap-3">
        {openFolder ? (
          <Button size="lg" onClick={() => void openFolder().then((id) => id && go())}>
            Open a local folder →
          </Button>
        ) : (
          <Link to="/setup/repo" search={{ source: 'local' }} className={buttonClass('outline', 'lg')}>
            Open a local folder
          </Link>
        )}
        {githubSignIn ? (
          <Link to="/signin/github" className={buttonClass('outline', 'lg')}>
            Clone from GitHub
          </Link>
        ) : (
          <Link
            to="/setup/repo"
            search={{ source: 'github' }}
            className={buttonClass(openFolder ? 'outline' : 'primary', 'lg')}
          >
            {githubLogin ? 'Choose a GitHub repository' : 'Continue with GitHub →'}
          </Link>
        )}
      </div>
      {choose ? (
        <p className="m-0 mt-4 max-w-[640px] text-ink-muted">
          {ready
            ? 'Your agent is ready. Pick the folder it should work in, then give it a goal.'
            : grant && !balanceSpendable
              ? `Your Astra credit is used up. Choose a plan in Settings, or add your own key in Connect.`
              : 'Pick a folder, then connect an agent: Astra Code needs Astra credit or a key of your own.'}
        </p>
      ) : null}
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
