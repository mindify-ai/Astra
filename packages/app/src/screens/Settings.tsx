import {
  ASTRA_MEMBER,
  creditSpendable,
  creditSummary,
  creditUsage,
  explainBillingError,
  explainCreditError,
  explainUpdateError,
  explainWorkspaceError,
  formatCredit,
  formatMinutes,
  isMember,
  memberCreditLeft,
  memberLevel,
  onTrial,
  type PlanLevel,
  planLevel,
  planName,
  planPrice,
  sandboxMinutesLeft,
  trialDaysLeft,
  type WorkspaceSummary,
} from '@astra/client'
import { themeVariants } from '@astra/tokens'
import {
  Avatar,
  Button,
  buttonClass,
  ChevronRightIcon,
  cx,
  Data,
  Field,
  Fieldset,
  inlineLinkClass,
  KVList,
  Meter,
  Radio,
  Spec,
  Status,
  TextArea,
  TextInput,
} from '@astra/ui'
import { Link, useRouterState } from '@tanstack/react-router'
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from 'react'
import {
  useAstraState,
  useClient,
  useConnectivity,
  useHost,
  usePlatform,
  useTelemetry,
  useTelemetryEnabled,
  useUi,
} from '../context'
import { useCredit } from '../credit'
import { useLinkRenderer } from '../mobile/links'
import { BackBar, BrandBar, MobileFrame, MobileTabs } from '../mobile/MobileShell'
import {
  defaultPreferences,
  exportPreferences,
  importPreferences,
  type Side,
  type Theme,
} from '../preferences'
import { Check } from '../shared/check'
import { useClaudeCodeTeam } from '../shared/claudeCode'
import { PlanCards } from '../shared/plans'
import { useSandbox } from '../shared/runsOn'
import { AppHeader, Page } from '../shell/AppHeader'
import { PageIntro } from '../shell/PageIntro'
import { usageTone } from '../shell/UsageMeter'
import { TOOLS, type ToolInfo } from '../tools'
import { progressWords, useUpdates } from '../updates'
import { RemoteAccessSection, RemoteComputersSection } from './RemoteAccess'

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section
      aria-labelledby={`settings-${id}`}
      className="flex scroll-mt-0 flex-col gap-5 border-t border-line pt-8 pb-12"
      id={id}
    >
      <h2 id={`settings-${id}`} className="m-0 text-label uppercase">
        {title}
      </h2>
      {children}
    </section>
  )
}

const relayStatus = {
  connected: { tone: 'success', label: 'Connected' },
  disconnected: { tone: 'needsYou', label: 'Reconnecting' },
  disabled: { tone: 'idle', label: 'Not syncing' },
  proRequired: { tone: 'needsYou', label: 'Paused: Astra Member needed' },
} as const

const platformNames = {
  web: 'Web',
  mac: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  ios: 'iOS',
  android: 'Android',
} as const

const clientLabel = { mock: 'Demo workspace', tauri: 'This machine', remote: 'Hosted' } as const

// ── Account ────────────────────────────────────────────────────────────────

function AccountSection({ mobile }: { mobile?: boolean }) {
  const s = useAstraState()
  const client = useClient()
  const host = useHost()
  const telemetry = useTelemetry()
  const connectivity = useConnectivity()
  const me = s.people[s.me]
  const server = host.account?.person ? host.account.server : (host.syncServer ?? '')
  const signedIn = !!server || client.kind === 'remote'
  const relay = relayStatus[connectivity.relay]
  const github = host.github
  const [githubLogin, setGithubLogin] = useState(github?.login ?? null)
  const [githubBusy, setGithubBusy] = useState(false)
  const size = mobile ? 'touch' : 'sm'

  return (
    <Section id="account" title="Account">
      <div className="flex items-center gap-3">
        {me ? <Avatar initials={me.initials} name={me.name} /> : null}
        <span className="flex flex-col">
          <span className="text-heading">{me ? me.name : 'No one signed in'}</span>
          <Spec>{signedIn ? 'SIGNED IN TO SYNC' : 'LOCAL ONLY'}</Spec>
        </span>
      </div>
      <KVList
        dense
        items={[
          ...(host.membership ? [{ k: 'Astra account', v: host.membership.email ?? 'Signed in' }] : []),
          {
            k: 'Sync server',
            v: server ? <Data className="break-all">{server}</Data> : signedIn ? 'Signed in' : 'None',
          },
          { k: 'Sync', v: <Status tone={relay.tone}>{relay.label}</Status> },
          { k: 'Workspace', v: <Data className="break-all">{s.workspaceId || '—'}</Data> },
          { k: 'This device', v: <Data className="break-all">{client.nodeId}</Data> },
          ...(github
            ? [
                {
                  k: 'GitHub on this machine',
                  v: githubLogin ? <Data>@{githubLogin}</Data> : 'Not signed in',
                },
              ]
            : []),
        ]}
      />
      <div className="flex flex-wrap gap-3">
        {host.account && !host.account.person ? (
          <Link to="/signin" className={buttonClass('primary', size)}>
            Sign in to sync
          </Link>
        ) : null}
        {github && !githubLogin ? (
          <Link to="/signin/github" className={buttonClass('outline', size)}>
            Sign in to GitHub
          </Link>
        ) : null}
        {github && githubLogin ? (
          <Button
            variant="outline"
            size={size}
            disabled={githubBusy}
            onClick={() => {
              setGithubBusy(true)
              github.signOut().then(
                () => {
                  telemetry.capture('github_signed_out')
                  setGithubLogin(null)
                  setGithubBusy(false)
                },
                () => setGithubBusy(false),
              )
            }}
          >
            Sign out of GitHub
          </Button>
        ) : null}
        {host.membership ? (
          <Button variant="outline" size={size} onClick={host.membership.manage}>
            Manage account
          </Button>
        ) : null}
        {host.signOut ? (
          <Button variant="outline" size={size} onClick={host.signOut}>
            Sign out
          </Button>
        ) : null}
      </div>
    </Section>
  )
}

// ── Workspaces ─────────────────────────────────────────────────────────────

/**
 * The workspaces you belong to on the sync server: yours, and teammates' you joined with an invite link. Switching
 * reopens the app on that workspace, synced live with everyone in it.
 */
function WorkspacesSection({ mobile }: { mobile?: boolean }) {
  const s = useAstraState()
  const host = useHost()
  const telemetry = useTelemetry()
  const workspaces = host.workspaces
  const size = mobile ? 'touch' : 'sm'
  const [list, setList] = useState<WorkspaceSummary[] | null>(null)
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<PlanNote | null>(null)
  useEffect(() => {
    if (!workspaces) return
    let live = true
    workspaces.list().then(
      (r) => live && setList(r.workspaces),
      (e: unknown) => live && setNote({ tone: 'danger', text: explainWorkspaceError(e) }),
    )
    return () => {
      live = false
    }
  }, [workspaces])
  if (!workspaces) return null
  const isOwner = list?.some((w) => w.id === s.workspaceId && w.role === 'owner')
  const revokeInvites = () => {
    if (
      !window.confirm('Revoke all unused invite links for this workspace? Existing members will keep access.')
    )
      return
    setBusy(true)
    setNote(null)
    workspaces
      .revokeInvites()
      .then(() => setNote({ tone: 'success', text: 'Unused invite links revoked.' }))
      .catch((e: unknown) => setNote({ tone: 'danger', text: explainWorkspaceError(e) }))
      .finally(() => setBusy(false))
  }
  const copyInvite = () => {
    setBusy(true)
    setNote(null)
    workspaces
      .invite(null, null)
      .then(async (link) => {
        if (host.copy) await host.copy(link)
        else await navigator.clipboard?.writeText(link)
        telemetry.capture('workspace_invite_copied')
        setNote({ tone: 'success', text: 'Invite link copied. It works once and expires in 7 days.' })
      })
      .catch((e: unknown) => setNote({ tone: 'danger', text: explainWorkspaceError(e) }))
      .finally(() => setBusy(false))
  }
  const run = (what: 'switched' | 'joined', go: () => Promise<void>) => {
    setBusy(true)
    setNote(null)
    go().then(
      () => {
        telemetry.capture(`workspace_${what}`)
        setBusy(false)
        if (what === 'joined') setLink('')
      },
      (e: unknown) => {
        setBusy(false)
        setNote({ tone: 'danger', text: explainWorkspaceError(e) })
      },
    )
  }
  return (
    <Section id="workspaces" title="Workspaces">
      <p className="m-0 text-ink-muted">
        Only the workspace owner can invite people. Members can run commands on connected computers. Only
        share a workspace with people you trust.
      </p>
      <ul className="m-0 list-none border-t border-line p-0">
        {list === null ? (
          <li className="flex min-h-12 items-center border-b border-line text-ink-muted">Loading…</li>
        ) : (
          list.map((w) => (
            <li key={w.id} className="flex min-h-12 flex-wrap items-center gap-3 border-b border-line py-2">
              <span className="flex min-w-0 grow flex-col">
                <span className="font-medium">{w.name || w.id}</span>
                <Spec>
                  {w.role === 'owner' ? 'YOURS' : 'MEMBER'} · <span className="break-all">{w.id}</span>
                </Spec>
              </span>
              {w.id === s.workspaceId ? (
                <Status tone="success">Open</Status>
              ) : (
                <Button
                  variant="outline"
                  size={size}
                  disabled={busy}
                  onClick={() => run('switched', () => workspaces.switchTo(w.id))}
                >
                  Switch
                </Button>
              )}
            </li>
          ))
        )}
      </ul>
      {isOwner ? (
        <div className="flex flex-wrap gap-3">
          <Button variant="outline" size={size} disabled={busy} onClick={copyInvite}>
            Copy invite link
          </Button>
          <Button variant="outline" size={size} disabled={busy} onClick={revokeInvites}>
            Revoke unused links
          </Button>
        </div>
      ) : null}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (link.trim()) run('joined', () => workspaces.join(link))
        }}
      >
        <Field label="Invite link" className="flex-[1_1_240px]">
          {(id) => (
            <TextInput
              id={id}
              size={size}
              mono
              placeholder="Paste an invite link"
              value={link}
              onChange={(e) => setLink(e.target.value)}
            />
          )}
        </Field>
        <Button type="submit" size={size} disabled={busy || !link.trim()}>
          Join
        </Button>
      </form>
      <div role="status" className="min-h-5 text-[13px]">
        {note ? <Status tone={note.tone}>{note.text}</Status> : null}
      </div>
    </Section>
  )
}

// ── Astra Member ───────────────────────────────────────────────────────────

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

type PlanNote = { tone: 'success' | 'idle' | 'danger'; text: string }

/** The desktop app's BECOME A MEMBER or MANAGE link continues here once per page load. */
let continued = false

/**
 * Astra Member: Sync ($10 a month), Pro ($20) or Max ($100) through Stripe. Every plan syncs through the sync
 * server and opens remote access and monitoring, and adds Astra credit each month where the
 * sync server gives credit (more with Pro and Max). New accounts start on a free trial of Sync, no card; choosing a
 * plan during it pays from the day it ends.
 */
function MembershipSection({ mobile }: { mobile?: boolean }) {
  const s = useAstraState()
  const host = useHost()
  const telemetry = useTelemetry()
  const plan = s.plans[s.me]
  const member = isMember(s)
  const level = planLevel(plan)
  const trial = onTrial(plan)
  const daysLeft = trialDaysLeft(plan)
  const paying = member && !trial
  const billing = host.billing
  const size = mobile ? 'touch' : 'sm'
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<PlanNote | null>(() =>
    billing?.returned === 'success'
      ? { tone: 'success', text: 'Thanks! Your membership turns on as soon as Stripe confirms it.' }
      : billing?.returned === 'cancelled'
        ? { tone: 'idle', text: 'Checkout cancelled. Nothing was charged.' }
        : null,
  )
  const go = (action: 'upgrade' | 'manage', chosen?: PlanLevel) => {
    if (!billing) return
    setBusy(true)
    setNote(null)
    telemetry.capture('billing_opened', { action, level: chosen ?? null })
    const opened = action === 'upgrade' ? billing.upgrade(chosen) : billing.manage(chosen)
    opened.then(
      () => {
        setBusy(false)
        // The app stays on screen while Stripe's page is open in the browser: say where to look.
        if (billing.elsewhere) {
          setNote({
            tone: 'idle',
            text:
              action === 'upgrade'
                ? 'Stripe’s checkout page is open in your browser. Your membership turns on as soon as Stripe confirms it.'
                : 'Stripe’s billing page is open in your browser.',
          })
        }
      },
      (e: unknown) => {
        setBusy(false)
        setNote({ tone: 'danger', text: explainBillingError(e) })
      },
    )
  }
  // A paying member changes plan in Stripe's billing portal, on its page for the plan they picked, so nobody holds
  // two subscriptions.
  const choose = (chosen: PlanLevel) => go(paying ? 'manage' : 'upgrade', chosen)
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, for the link this page was opened with
  useEffect(() => {
    const action = billing?.returned
    if (continued || (action !== 'upgrade' && action !== 'manage')) return
    continued = true
    go(action, action === 'upgrade' ? (billing?.returnedLevel ?? undefined) : undefined)
  }, [])
  // Astra credit, where this sync server gives any: the balance, and what the plan adds to it each month.
  const credit = useCredit()
  const balance = credit.balance
  const usage = balance ? creditUsage(balance) : null
  const current = level ? memberLevel(level) : null
  const givesCredit = credit.offer?.enabled === true
  const trialEnded = !member && plan?.trialEndsAt ? plan.trialEndsAt : null
  // The cloud sandbox, where this sync server has one: what is left of today, and a way to stop it.
  const sandbox = useSandbox()
  const box = sandbox.status

  return (
    <Section id="membership" title={ASTRA_MEMBER.name}>
      <p className="m-0 max-w-[640px] text-ink-muted">
        {trial && current
          ? `You are on a free trial of ${current.name}: ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'} left, no card on file. Choose a plan to keep syncing and Astra Agent when it ends; you pay from the day it ends, and can cancel any time.`
          : paying && current
            ? `You are an Astra Member on ${current.name}. Sync, remote access and monitoring are on for your account. Change or cancel your plan in Manage billing.`
            : `${trialEnded ? `Your free trial ended on ${day(trialEnded)}. ` : ''}Choose Sync, Pro or Max, billed monthly in US dollars through Stripe. Every plan syncs your workspace across devices and teammates, and lets you reach and monitor your computers from anywhere${givesCredit ? '; each comes with Astra Agent on Astra Cloud and adds Astra credit, more with Pro and Max' : ''}. Have a promotion code? Add it on Stripe’s checkout page. Astra on this machine, with your own agents and repositories, stays free.`}
      </p>
      <KVList
        dense
        items={[
          {
            k: 'Plan',
            v: current ? (
              <Status tone="success">
                {trial ? `${planName(current.level)} trial` : planName(current.level)}
              </Status>
            ) : (
              <Status tone="idle">Free</Status>
            ),
          },
          ...(current && !trial ? [{ k: 'Price', v: planPrice(current.level) }] : []),
          ...(trial && plan?.trialEndsAt ? [{ k: 'Trial ends', v: day(plan.trialEndsAt) }] : []),
          ...(paying && plan?.renewsAt
            ? [{ k: plan.cancelAtPeriodEnd ? 'Ends' : 'Renews', v: day(plan.renewsAt) }]
            : []),
          ...(balance
            ? [
                {
                  k: 'Astra credit',
                  v: (
                    <div className="flex w-60 flex-col items-end gap-2">
                      <Status tone={creditSpendable(balance) ? 'success' : 'idle'}>
                        {creditSummary(balance)} left
                      </Status>
                      {usage ? (
                        <Meter
                          value={usage.usedMicros}
                          max={usage.totalMicros}
                          label="AI usage"
                          valueText={`${formatCredit(usage.usedMicros)} of ${formatCredit(usage.totalMicros)} used`}
                          tone={usageTone(usage)}
                        />
                      ) : null}
                    </div>
                  ),
                },
                ...(balance.member
                  ? [
                      {
                        k: 'This month',
                        v: `${formatCredit(memberCreditLeft(balance))} of ${formatCredit(balance.member.grantedMicros)} allowance${
                          balance.member.resetsAt ? `, renews ${day(balance.member.resetsAt)}` : ''
                        }`,
                      },
                    ]
                  : []),
              ]
            : credit.error && credit.error.code !== 'notConfigured'
              ? [{ k: 'Astra credit', v: <Status tone="idle">{explainCreditError(credit.error)}</Status> }]
              : []),
          ...(box.enabled
            ? [
                {
                  k: 'Cloud sandbox',
                  v: box.allowed ? (
                    <div className="flex flex-col items-end gap-1">
                      <Status
                        tone={
                          box.state === 'running' ? 'success' : box.state === 'starting' ? 'working' : 'idle'
                        }
                      >
                        {box.state === 'running' ? 'Running' : box.state === 'starting' ? 'Starting' : 'Off'}
                        {' · '}
                        {formatMinutes(sandboxMinutesLeft(box))} of {formatMinutes(box.dailyMinutes)} left
                        today
                      </Status>
                      {box.state !== 'off' ? (
                        <Button size="sm" variant="text" onClick={sandbox.stop} disabled={sandbox.stopping}>
                          {sandbox.stopping ? 'Stopping…' : 'Stop sandbox'}
                        </Button>
                      ) : null}
                    </div>
                  ) : (
                    <Status tone="idle">
                      With {planName(box.minLevel)}
                      {box.minLevel === 'max' ? '' : ' and up'}
                    </Status>
                  ),
                },
              ]
            : []),
        ]}
      />
      <PlanCards
        current={level}
        trial={trial}
        offer={credit.offer}
        offered={credit.members?.enabled ? credit.members.levels : undefined}
        credit={givesCredit}
        sandboxFrom={sandbox.status.enabled ? sandbox.status.minLevel : null}
        onChoose={billing ? choose : undefined}
        busy={busy}
        mobile={mobile}
        className="max-w-[960px]"
      />
      {balance ? (
        <Spec as="p" className="m-0 max-w-[640px]">
          Astra credit pays for Claude requests that Astra makes for you, at Anthropic’s list price. Astra
          Agent on Astra Cloud comes with the membership and its free trial.
        </Spec>
      ) : null}
      <div className="flex flex-wrap gap-3">
        {billing && plan && (paying || plan.tier === 'free') ? (
          <Button variant="outline" size={size} disabled={busy} onClick={() => go('manage')}>
            Manage billing
          </Button>
        ) : null}
        {!billing && host.account && !host.account.person ? (
          // Stripe's page is asked for with your session: sign in first, then choose a plan.
          <Link to="/signin" className={buttonClass('primary', size)}>
            Sign in to become a member
          </Link>
        ) : null}
      </div>
      <div role="status" className="min-h-5 text-[13px]">
        {note ? <Status tone={note.tone}>{note.text}</Status> : null}
      </div>
    </Section>
  )
}

// ── Features ───────────────────────────────────────────────────────────────

/** Always there: where agents and repositories are set up. */
const CORE = [
  {
    name: 'Connect agents',
    description: 'Claude Code, Codex, Gemini CLI and your own.',
    to: '/setup/agents',
  },
  { name: 'Repositories', description: 'Local folders and GitHub clones.', to: '/setup/repo' },
  { name: 'Getting started', description: 'A short guide to your first mission.', to: '/guide' },
] as const

/** OPEN beside a feature: a button, or on a phone a quiet label at the end of the row. */
const openClass = (mobile?: boolean) =>
  mobile ? buttonClass('text', 'touchSm', 'px-0! text-ink') : buttonClass('outline', 'sm')

function ToolRow({ tool, mobile }: { tool: ToolInfo; mobile?: boolean }) {
  const ui = useUi()
  const telemetry = useTelemetry()
  const on = ui.tools[tool.id]
  const panel =
    tool.id === 'terminal'
      ? () => ui.setTerminalOpen(true)
      : tool.id === 'miniBrowser'
        ? () => ui.setMiniBrowserOpen(true)
        : null
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-2">
      <span className={cx('flex min-w-0 grow flex-col', mobile ? 'basis-0' : 'basis-60')}>
        <Check
          checked={on}
          touch={mobile}
          onChange={(next) => {
            ui.setTool(tool.id, next)
            telemetry.capture('setting_changed', { setting: `tool.${tool.id}`, value: next ? 'on' : 'off' })
          }}
        >
          <span className="font-medium">{tool.name}</span>
        </Check>
        <span className="pl-6 text-[13px] leading-5 text-ink-muted">{tool.description}</span>
      </span>
      {mobile ? null : <Status tone={on ? 'success' : 'idle'}>{on ? 'On' : 'Off'}</Status>}
      {on && tool.to ? (
        <Link to={tool.to} className={openClass(mobile)} aria-label={`Open ${tool.name}`}>
          Open
        </Link>
      ) : on && panel ? (
        <Button variant="outline" size="sm" onClick={panel} aria-label={`Open ${tool.name}`}>
          Open
        </Button>
      ) : null}
    </li>
  )
}

/**
 * Every optional tool in one place: turn each on or off on this device, and open it from here. A tool that is
 * off leaves the sidebar, the command palette and the phone tabs.
 */
function FeaturesSection({ mobile }: { mobile?: boolean }) {
  const host = useHost()
  const { layout } = usePlatform()
  const tools = TOOLS.filter(
    (t) => (!t.needs || host[t.needs]) && (!t.desktopOnly || layout === 'desktop') && (!mobile || t.phone),
  )
  return (
    <Section id="features" title="Features">
      <p className="m-0 max-w-[640px] text-ink-muted">
        Turn tools on or off on this device. A tool that is off leaves the {mobile ? 'tabs' : 'sidebar'} and
        the command palette; your workspace does not change.
      </p>
      <ul className="m-0 flex max-w-[720px] list-none flex-col border-t border-line p-0">
        {CORE.map((c) => (
          <li key={c.to} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-2">
            <span className={cx('flex min-w-0 grow flex-col', mobile ? 'basis-0' : 'basis-60')}>
              <span className="font-medium">{c.name}</span>
              <span className="text-[13px] leading-5 text-ink-muted">{c.description}</span>
            </span>
            {mobile ? null : <Status tone="success">Always on</Status>}
            <Link to={c.to} className={openClass(mobile)} aria-label={`Open ${c.name}`}>
              Open
            </Link>
          </li>
        ))}
        {tools.map((t) => (
          <ToolRow key={t.id} tool={t} mobile={mobile} />
        ))}
      </ul>
    </Section>
  )
}

// ── Agents ─────────────────────────────────────────────────────────────────

/** Which agents new missions seat: every role on Claude Code, or a team from every connected agent. */
function AgentsSection({ mobile }: { mobile?: boolean }) {
  const s = useAstraState()
  const telemetry = useTelemetry()
  const claude = useClaudeCodeTeam(s)
  const size = mobile ? 'touch' : 'sm'
  return (
    <Section id="agents" title="Agents">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
        <Check
          checked={claude.on}
          disabled={!claude.agent}
          touch={mobile}
          onChange={(on) => {
            claude.setOn(on)
            telemetry.capture('setting_changed', { setting: 'claudeCodeOnly', value: on ? 'on' : 'off' })
          }}
        >
          Run every seat on Claude Code
        </Check>
        {claude.agent ? (
          <Status tone={claude.on ? 'success' : 'idle'}>{claude.on ? 'On' : 'Off'}</Status>
        ) : (
          <Status tone="idle">Not connected</Status>
        )}
      </div>
      <p className="m-0 max-w-[640px] text-[13px] leading-5 text-ink-muted">
        New missions put the planner, builder, tester and reviewer all on the Claude Code CLI. Astra's rules
        still pick the shape. Turn it off to build teams from every connected agent. Kept on this device.
      </p>
      {claude.agent ? null : (
        <div>
          <Link to="/setup/agents" className={buttonClass('outline', size)}>
            Connect Claude Code
          </Link>
        </div>
      )}
    </Section>
  )
}

// ── Appearance and workbench ───────────────────────────────────────────────

const themes: { value: Theme; label: string }[] = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'Match the system' },
]

function AppearanceSection() {
  const ui = useUi()
  const telemetry = useTelemetry()
  return (
    <Section id="appearance" title="Appearance">
      <Fieldset legend="Theme">
        <div className="flex flex-wrap gap-x-6">
          {themes.map((t) => (
            <Radio
              key={t.value}
              name="theme"
              checked={ui.theme === t.value}
              onChange={() => {
                ui.setTheme(t.value)
                telemetry.capture('setting_changed', { setting: 'theme', value: t.value })
              }}
            >
              {t.label}
            </Radio>
          ))}
        </div>
      </Fieldset>
      <VariantPicker theme="dark" legend="Dark theme" />
      <VariantPicker theme="light" legend="Light theme" />
    </Section>
  )
}

/** The three looks of one theme, each drawn as a small preview in its own colours. */
function VariantPicker({ theme, legend }: { theme: 'dark' | 'light'; legend: string }) {
  const ui = useUi()
  const telemetry = useTelemetry()
  const options = themeVariants.filter((v) => v.theme === theme)
  const chosen = ui.themeVariants[theme]
  return (
    <Fieldset legend={legend}>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(176px,1fr))] gap-3">
        {options.map((v) => (
          <VariantCard
            key={v.id}
            theme={theme}
            id={v.id}
            name={v.name}
            description={v.description}
            checked={chosen === v.id}
            onChange={() => {
              ui.setThemeVariants({ ...ui.themeVariants, [theme]: v.id })
              telemetry.capture('setting_changed', { setting: `theme.${theme}`, value: v.id })
            }}
          />
        ))}
      </div>
    </Fieldset>
  )
}

function VariantCard({
  theme,
  id,
  name,
  description,
  checked,
  onChange,
}: {
  theme: 'dark' | 'light'
  id: string
  name: string
  description: string
  checked: boolean
  onChange: () => void
}) {
  const key = useId()
  return (
    <label
      className={cx(
        'flex cursor-pointer flex-col border bg-surface-raised',
        checked ? 'border-ink' : 'border-line',
      )}
    >
      <ThemePreview theme={theme} variant={id} />
      <span className="flex items-start gap-2 p-3">
        <input
          type="radio"
          name={`theme-${theme}`}
          checked={checked}
          onChange={onChange}
          aria-labelledby={`${key}-name`}
          aria-describedby={`${key}-about`}
          className="mt-1"
        />
        <span className="flex flex-col">
          <b id={`${key}-name`} className="font-semibold">
            {name}
          </b>
          <span id={`${key}-about`} className="text-[13px] leading-5 text-ink-muted">
            {description}
          </span>
        </span>
      </span>
    </label>
  )
}

/**
 * A miniature window in a variant's own tokens: `data-theme` and `data-variant` on the element scope the
 * theme's variables to it, whatever the page is drawn in.
 */
function ThemePreview({ theme, variant }: { theme: 'dark' | 'light'; variant: string }) {
  return (
    <span
      aria-hidden
      data-theme={theme}
      data-variant={variant}
      className="flex h-[84px] gap-2 border-b border-line bg-surface p-2 text-ink"
    >
      <span className="flex w-1/4 flex-col gap-1.5 bg-surface-alt p-1.5">
        <span className="h-1 w-full bg-ink" />
        <span className="h-1 w-3/4 bg-line-strong" />
        <span className="h-1 w-3/4 bg-line-strong" />
      </span>
      <span className="flex flex-1 flex-col gap-1.5 border border-line bg-surface-raised p-2">
        <span className="font-semibold text-[13px] leading-4">Aa</span>
        <span className="h-1 w-3/4 bg-ink-muted" />
        <span className="mt-auto flex items-center gap-1.5">
          <span className="size-1.5 rounded-full bg-signal" />
          <span className="h-1 w-6 bg-ink-muted" />
          <span className="ml-auto h-2.5 w-6 bg-invert" />
        </span>
      </span>
    </span>
  )
}

function SidePicker({
  legend,
  name,
  value,
  onChange,
}: {
  legend: string
  name: string
  value: Side
  onChange: (side: Side) => void
}) {
  return (
    <Fieldset legend={legend}>
      <div className="flex gap-x-6">
        <Radio name={name} checked={value === 'left'} onChange={() => onChange('left')}>
          Left
        </Radio>
        <Radio name={name} checked={value === 'right'} onChange={() => onChange('right')}>
          Right
        </Radio>
      </div>
    </Fieldset>
  )
}

function WorkbenchSection() {
  const ui = useUi()
  const host = useHost()
  const { layout, setLayout } = ui
  return (
    <Section id="workbench" title="Workbench">
      <p className="m-0 max-w-[640px] text-ink-muted">
        Where the panes sit around the code editor. You can also drag them there from the editor.
      </p>
      <div className="flex flex-wrap gap-x-12 gap-y-4">
        <SidePicker
          legend="Chat"
          name="chat-side"
          value={layout.chat.side}
          onChange={(side) => setLayout((l) => ({ ...l, chat: { ...l.chat, side } }))}
        />
        <SidePicker
          legend="Browser"
          name="browser-side"
          value={layout.browser.side}
          onChange={(side) => setLayout((l) => ({ ...l, browser: { ...l.browser, side } }))}
        />
        {host.terminal ? (
          <Fieldset legend="Terminal">
            <div className="flex gap-x-6">
              <Radio
                name="terminal-edge"
                checked={layout.terminal === 'bottom'}
                onChange={() => setLayout((l) => ({ ...l, terminal: 'bottom' }))}
              >
                Bottom
              </Radio>
              <Radio
                name="terminal-edge"
                checked={layout.terminal === 'right'}
                onChange={() => setLayout((l) => ({ ...l, terminal: 'right' }))}
              >
                Right
              </Radio>
            </div>
          </Fieldset>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <Check checked={ui.browserIsolated} onChange={ui.setBrowserIsolated}>
          Open pages in the isolated sandbox
        </Check>
        <p className="m-0 max-w-[640px] text-[13px] leading-5 text-ink-muted">
          Pages in the in-app browser run without their own origin: no cookies, storage or sign-ins.
        </p>
      </div>
    </Section>
  )
}

// ── Privacy ────────────────────────────────────────────────────────────────

function PrivacySection({ mobile }: { mobile?: boolean }) {
  const telemetry = useTelemetry()
  const enabled = useTelemetryEnabled()
  return (
    <Section id="privacy" title="Usage data">
      {telemetry.available ? (
        <>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
            <Check checked={enabled} onChange={(on) => telemetry.setEnabled(on)} touch={mobile}>
              Share usage data to help improve Astra
            </Check>
            <Status tone={enabled ? 'success' : 'idle'}>{enabled ? 'Sharing' : 'Off'}</Status>
          </div>
          <KVList
            dense
            items={[
              {
                k: 'Sent',
                v: 'Screens opened, actions taken (mission created, command sent), the days the app is used, the plan you are on, platform and version',
              },
              {
                k: 'Never sent',
                v: 'Code, diffs, goals, messages, file or repository names, URLs, names, emails or keys',
              },
              { k: 'Who you are', v: 'A one-way hash of your Astra id, only once you sign in to sync' },
            ]}
          />
          <Spec as="p" className="m-0">
            Sent to PostHog. This choice is kept on this device.
          </Spec>
        </>
      ) : (
        <p className="m-0 text-ink-muted">This build of Astra does not send usage data.</p>
      )}
    </Section>
  )
}

// ── Configuration (export, import, reset) ──────────────────────────────────

function ConfigurationSection() {
  const ui = useUi()
  const host = useHost()
  const telemetry = useTelemetry()
  const [text, setText] = useState('')
  const [note, setNote] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const exported = exportPreferences(ui.preferences)

  const download = () => {
    try {
      const url = URL.createObjectURL(new Blob([exported], { type: 'application/json' }))
      const a = document.createElement('a')
      a.href = url
      a.download = 'astra-preferences.json'
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 0)
      setNote({ tone: 'success', text: 'Preferences downloaded.' })
    } catch {
      setNote({ tone: 'danger', text: 'This app could not save a file. Copy the preferences instead.' })
    }
  }

  const apply = (raw: string) => {
    try {
      ui.setPreferences(importPreferences(raw))
      telemetry.capture('preferences_imported')
      setText('')
      setNote({ tone: 'success', text: 'Preferences imported.' })
    } catch (e) {
      setNote({
        tone: 'danger',
        text: e instanceof Error ? e.message : 'Could not import these preferences.',
      })
    }
  }

  return (
    <Section id="configuration" title="Configuration">
      <p className="m-0 max-w-[640px] text-ink-muted">
        Move this device's preferences to another one: theme, workbench layout and the browser sandbox. Your
        account, keys and workspace are not included.
      </p>
      <div className="flex flex-wrap gap-3">
        {host.copy ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void host.copy?.(exported).then(
                () => setNote({ tone: 'success', text: 'Preferences copied.' }),
                () => setNote({ tone: 'danger', text: 'Could not copy the preferences.' }),
              )
            }
          >
            Copy preferences
          </Button>
        ) : (
          <Button variant="outline" size="sm" onClick={download}>
            Export preferences
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={() => file.current?.click()}>
          Import from file
        </Button>
        <input
          ref={file}
          type="file"
          accept="application/json,.json"
          aria-label="Preferences file"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (!f) return
            f.text().then(apply, () => setNote({ tone: 'danger', text: 'Could not read that file.' }))
          }}
        />
        <Button
          variant="text"
          size="sm"
          onClick={() => {
            ui.setPreferences(defaultPreferences)
            telemetry.capture('preferences_reset')
            setNote({ tone: 'success', text: 'Preferences reset to the defaults.' })
          }}
        >
          Reset to defaults
        </Button>
      </div>
      <form
        className="flex max-w-[640px] flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          apply(text)
        }}
      >
        <Field label="Or paste exported preferences">
          {(id) => (
            <TextArea
              id={id}
              value={text}
              spellCheck={false}
              className="font-mono text-code"
              placeholder={'{ "format": "astra.preferences", … }'}
              onChange={(e) => {
                setText(e.target.value)
                setNote(null)
              }}
            />
          )}
        </Field>
        <Button type="submit" variant="outline" size="sm" className="self-start" disabled={!text.trim()}>
          Import
        </Button>
      </form>
      <div role="status" className="min-h-5 text-[13px]">
        {note ? <Status tone={note.tone}>{note.text}</Status> : null}
      </div>
    </Section>
  )
}

// ── About ──────────────────────────────────────────────────────────────────

function AboutSection() {
  const host = useHost()
  const updates = useUpdates()
  const client = useClient()
  const { platform } = usePlatform()
  return (
    <Section id="about" title="About">
      <KVList
        dense
        items={[
          { k: 'Version', v: <Data>{host.appVersion ?? '—'}</Data> },
          ...(updates.supported ? [{ k: 'Updates', v: <UpdatesRow /> }] : []),
          { k: 'Platform', v: platformNames[platform] },
          { k: 'Runs on', v: clientLabel[client.kind] },
          {
            k: 'New to Astra',
            v: (
              <Link to="/guide" className={inlineLinkClass}>
                Getting started guide →
              </Link>
            ),
          },
        ]}
      />
    </Section>
  )
}

/** "Checked just now", "Checked 12 min ago", "Checked at 09:41". */
function checkedWords(at: number, now = Date.now()): string {
  const min = Math.floor((now - at) / 60_000)
  if (min < 1) return 'checked just now'
  if (min < 60) return `checked ${min} min ago`
  return `checked at ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

/**
 * Whether a newer Astra is ready, with CHECK FOR UPDATES and UPDATE NOW: the same as the banner under the header,
 * and still here after LATER put the banner away.
 */
function UpdatesRow() {
  const u = useUpdates()
  const update = u.update
  const reload = u.kind === 'reload'
  let line: ReactNode
  if (u.unavailable) line = <Status tone="idle">This build can’t update itself</Status>
  else if (u.installing) line = <Status tone="working">{progressWords(u.progress, u.kind)}</Status>
  else if (u.error) line = <Status tone="danger">{explainUpdateError(u.error)}</Status>
  else if (update)
    line = (
      <Status tone="success">
        {reload || update.version === update.currentVersion
          ? 'A new version is ready'
          : `Astra ${update.version} is ready`}
      </Status>
    )
  else if (u.checking) line = <Status tone="working">Checking…</Status>
  else if (u.checkedAt) line = <Status tone="success">Up to date, {checkedWords(u.checkedAt)}</Status>
  else line = <Status tone="idle">Not checked yet</Status>
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {line}
      {u.unavailable || u.installing ? null : update ? (
        <Button variant="text" size="sm" onClick={() => u.install('settings')}>
          {reload ? 'Reload →' : 'Update now →'}
        </Button>
      ) : (
        <Button variant="text" size="sm" disabled={u.checking} onClick={() => u.check(true)}>
          Check for updates
        </Button>
      )}
    </div>
  )
}

interface SectionLink {
  id: string
  label: string
  /** Only with shared workspaces on a sync server. */
  workspaces?: true
  /** Remote access: a computer offers itself, a viewer opens your computers. */
  remote?: 'offer' | 'view'
}

/** The sections, grouped as the side navigation shows them. */
const GROUPS: { label: string; sections: SectionLink[] }[] = [
  {
    label: 'Account',
    sections: [
      { id: 'account', label: 'Account' },
      { id: 'membership', label: ASTRA_MEMBER.name },
      { id: 'workspaces', label: 'Workspaces', workspaces: true },
    ],
  },
  {
    label: 'Features',
    sections: [
      { id: 'features', label: 'Features' },
      { id: 'agents', label: 'Agents' },
      { id: 'remote', label: 'Remote access', remote: 'offer' },
      { id: 'computers', label: 'Your computers', remote: 'view' },
    ],
  },
  {
    label: 'This device',
    sections: [
      { id: 'appearance', label: 'Appearance' },
      { id: 'workbench', label: 'Workbench' },
      { id: 'privacy', label: 'Usage data' },
      { id: 'configuration', label: 'Configuration' },
      { id: 'about', label: 'About' },
    ],
  },
]

/** Shows only the sections whose words match what is typed; null while nothing is. */
function useSettingSearch(body: RefObject<HTMLElement | null>, query: string): string[] | null {
  const [found, setFound] = useState<string[] | null>(null)
  useEffect(() => {
    const words = query.trim().toLowerCase()
    const sections = [...(body.current?.querySelectorAll<HTMLElement>(':scope > section[id]') ?? [])]
    const hits = sections.filter((el) => (el.textContent ?? '').toLowerCase().includes(words))
    for (const el of sections) el.hidden = words !== '' && !hits.includes(el)
    setFound(words ? hits.map((el) => el.id) : null)
  }, [body, query])
  return found
}

/** The section being read: the last one whose top has passed the top of the window. */
function useSectionInView(body: RefObject<HTMLElement | null>): string | null {
  const [at, setAt] = useState<string | null>(null)
  useEffect(() => {
    const scroller = document.getElementById('astra-screen')
    if (!scroller) return
    const read = () => {
      const top = scroller.getBoundingClientRect().top + 96
      const sections = [
        ...(body.current?.querySelectorAll<HTMLElement>(':scope > section[id]') ?? []),
      ].filter((el) => !el.hidden)
      const end =
        scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2
      const passed = sections.filter((el) => el.getBoundingClientRect().top <= top)
      setAt((end ? sections.at(-1) : (passed.at(-1) ?? sections[0]))?.id ?? null)
    }
    read()
    scroller.addEventListener('scroll', read, { passive: true })
    return () => scroller.removeEventListener('scroll', read)
  }, [body])
  return at
}

/**
 * Settings: your account and membership, the features you use (turned on or off here, and opened from here),
 * remote access, and this device's preferences.
 */
export function Settings() {
  const host = useHost()
  const body = useRef<HTMLElement>(null)
  const [query, setQuery] = useState('')
  const found = useSettingSearch(body, query)
  const at = useSectionInView(body)
  // The web app opens your computers; a computer offers itself.
  const remote = host.remoteAccess ? (host.remoteAccess.viewerOnly ? 'view' : 'offer') : null
  const groups = GROUPS.map((g) => ({
    ...g,
    sections: g.sections.filter(
      (sec) => (!sec.remote || sec.remote === remote) && (!sec.workspaces || host.workspaces),
    ),
  }))
  return (
    <Page header={<AppHeader title="Settings" />}>
      <div className="flex min-w-0 grow gap-12 px-6 py-8">
        <nav
          aria-label="Settings sections"
          className="sticky top-8 hidden max-h-[calc(100dvh-120px)] w-48 shrink-0 flex-col gap-6 self-start overflow-y-auto md:flex"
        >
          <TextInput
            type="search"
            size="sm"
            aria-label="Find a setting"
            placeholder="Find a setting"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('')
            }}
          />
          {groups.map((g) => {
            const shown = g.sections.filter((sec) => !found || found.includes(sec.id))
            if (shown.length === 0) return null
            return (
              <div key={g.label} className="flex flex-col gap-2">
                <Spec>{g.label.toUpperCase()}</Spec>
                <ul className="m-0 flex list-none flex-col border-l border-line p-0">
                  {shown.map((sec) => (
                    <li key={sec.id}>
                      <a
                        href={`#${sec.id}`}
                        aria-current={at === sec.id ? 'true' : undefined}
                        onClick={(e) => {
                          // Hash routing owns the address bar on the desktop app: scroll instead of navigating.
                          e.preventDefault()
                          document.getElementById(sec.id)?.scrollIntoView?.({ block: 'start' })
                        }}
                        className={cx(
                          '-ml-px flex h-8 items-center border-l pl-4 no-underline transition-colors hover:text-ink',
                          at === sec.id ? 'border-signal text-ink' : 'border-transparent text-ink-muted',
                        )}
                      >
                        {sec.label}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            )
          })}
        </nav>
        <main ref={body} className="flex min-w-0 max-w-[720px] grow flex-col">
          <PageIntro title="Settings" className="pb-10">
            <p className="m-0 text-ink-muted">
              Turn features on or off and open them from here. Preferences are kept on this device; workspace
              data syncs as before.
            </p>
          </PageIntro>
          {found?.length === 0 ? (
            <p role="status" className="m-0 border-t border-line pt-8 text-ink-muted">
              No setting matches “{query.trim()}”.
            </p>
          ) : null}
          <AccountSection />
          <MembershipSection />
          <WorkspacesSection />
          <FeaturesSection />
          <AgentsSection />
          {remote === 'view' ? <RemoteComputersSection /> : <RemoteAccessSection />}
          <AppearanceSection />
          <WorkbenchSection />
          <PrivacySection />
          <ConfigurationSection />
          <AboutSection />
        </main>
      </div>
    </Page>
  )
}

/**
 * Settings on phones, as the system's own settings are: a list of places with what each is set to, and each one its
 * own screen (`/settings#features`), which a link from elsewhere opens directly.
 */
export function MobileSettings() {
  const { mobileVariant } = usePlatform()
  const s = useAstraState()
  const ui = useUi()
  const host = useHost()
  const render = useLinkRenderer()
  const hash = useRouterState({ select: (r) => r.location.hash })
  const ios = mobileVariant === 'ios'
  const me = s.people[s.me]
  const groups: { label: string; rows: { id: string; label: string; value?: string; body: ReactNode }[] }[] =
    [
      {
        label: 'You',
        rows: [
          { id: 'account', label: 'Account', value: me?.name, body: <AccountSection mobile /> },
          { id: 'membership', label: ASTRA_MEMBER.name, body: <MembershipSection mobile /> },
          ...(host.workspaces
            ? [{ id: 'workspaces', label: 'Workspaces', body: <WorkspacesSection mobile /> }]
            : []),
          ...(host.remoteAccess
            ? [
                {
                  id: 'computers',
                  label: 'Your computers',
                  value: host.remoteAccess.viewing?.name,
                  body: <RemoteComputersSection />,
                },
              ]
            : []),
        ],
      },
      {
        label: 'Astra',
        rows: [
          { id: 'features', label: 'Features', body: <FeaturesSection mobile /> },
          { id: 'agents', label: 'Agents', body: <AgentsSection mobile /> },
        ],
      },
      {
        label: 'This phone',
        rows: [
          {
            id: 'appearance',
            label: 'Appearance',
            value: ui.theme === 'system' ? 'Automatic' : ui.theme === 'dark' ? 'Dark' : 'Light',
            body: <AppearanceSection />,
          },
          { id: 'privacy', label: 'Usage data', body: <PrivacySection mobile /> },
          { id: 'about', label: 'About', body: <AboutSection /> },
        ],
      },
    ]
  const open = groups.flatMap((g) => g.rows).find((r) => r.id === hash)
  if (open)
    return (
      <MobileFrame
        key={open.id}
        top={<BackBar title={open.label} to="/settings" />}
        pushed
        className="px-4 pb-[max(env(safe-area-inset-bottom),24px)] [&>section]:border-t-0 [&>section]:pt-4 [&>section>h2]:sr-only"
      >
        {open.body}
      </MobileFrame>
    )
  const row = (to: string, label: string, value?: string) =>
    render({
      to,
      className:
        'flex min-h-13 items-center gap-3 border-b border-line-subtle text-ink no-underline last:border-b-0 active:bg-surface-overlay',
      children: (
        <>
          <span className="grow text-[16px] leading-6">{label}</span>
          {value ? <span className="max-w-[45%] truncate text-ink-muted">{value}</span> : null}
          {ios ? <ChevronRightIcon className="shrink-0 text-ink-muted" /> : null}
        </>
      ),
    })
  return (
    <MobileFrame
      top={<BrandBar />}
      bottom={<MobileTabs active="settings" />}
      className="flex flex-col gap-6 px-4 pt-2 pb-8"
    >
      <h1 className="m-0 text-display-sm uppercase">Settings</h1>
      {groups.map((g) => (
        <section key={g.label} aria-label={g.label} className="flex flex-col gap-2">
          <Spec>{g.label}</Spec>
          {/* iOS groups its rows in a panel; Android runs them the full width. */}
          <div className={ios ? 'border border-line bg-surface-raised px-4' : 'border-t border-line'}>
            {g.rows.map((r) => row(`/settings#${r.id}`, r.label, r.value))}
            {g.label === 'Astra' ? (
              <>
                {row('/people', 'People')}
                {row('/guide', 'Getting started')}
                {host.usage ? row('/usage', 'Usage of Astra') : null}
              </>
            ) : null}
          </div>
        </section>
      ))}
    </MobileFrame>
  )
}
