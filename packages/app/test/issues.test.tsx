import { demoSeed, type Entity, type Issue, MockClient, MockIssuesHost } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

beforeEach(() => localStorage.clear())

const ISSUE = 'https://linear.app/acme/issue/ENG-198/audit-log-export'

function mount({
  issues = new MockIssuesHost(),
  platform = 'mac',
  goal,
}: {
  issues?: MockIssuesHost | null
  platform?: 'mac' | 'ios' | 'android'
  /** The goal of mission 014. */
  goal?: string
} = {}) {
  const client = new MockClient({ seed: demoSeed, latency: 0 })
  const m = client.getState().missions['m-014']
  if (goal && m) void client.submit([{ type: 'put', entity: { ...m, goal } as Entity }])
  render(
    <AstraApp
      client={client}
      platform={platform}
      host={issues ? { issues } : {}}
      history={{ memory: '/control' }}
    />,
  )
  return { client, issues: issues ?? new MockIssuesHost([]) }
}
const openIssues = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: 'Issues' }))
  return screen.findByRole('list', { name: 'Open issues' })
}
const choose014 = async (user: ReturnType<typeof userEvent.setup>) => {
  const radar = await screen.findByRole('region', { name: 'Radar' })
  await user.click(within(radar).getByRole('button', { name: /^014 / }))
  return screen.findByRole('region', { name: 'Issue' })
}

describe('issues in Mission Control', () => {
  it('stays as it was where there are no trackers to ask', async () => {
    mount({ issues: null })
    await screen.findByRole('region', { name: 'Radar' })
    expect(screen.queryByRole('button', { name: 'Issues' })).toBeNull()
  })

  it('lists what is assigned to you, then everyone’s, and finds one', async () => {
    const user = userEvent.setup()
    mount()
    const list = await openIssues(user)
    await within(list).findByText(/Retry-After/)
    expect(within(list).queryByText(/Audit log/)).toBeNull()
    await user.selectOptions(screen.getByLabelText('Whose issues'), 'all')
    await within(list).findByText(/Audit log/)
    await user.type(screen.getByLabelText('Find an issue'), 'gateway bug')
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByText(/Health check fails/)).toBeTruthy()
  })

  it('starts a mission from an issue, in its repository, and shows that mission on it', async () => {
    const user = userEvent.setup()
    const { client, issues } = mount()
    localStorage.setItem('astra.repo', 'r-atlas')
    const list = await openIssues(user)
    await user.click(await within(list).findByRole('button', { name: /Health check fails/ }))
    await user.click(within(list).getByRole('link', { name: 'Start a mission' }))
    await user.click(await screen.findByRole('button', { name: /^Start mission/ }))
    await waitFor(() => expect(Object.keys(client.getState().missions)).toHaveLength(4))
    const m = Object.values(client.getState().missions).find((x) => x.number === 16)
    expect(m?.title).toBe('Resolve #87: Health check fails while migrations run')
    expect(m?.repoId).toBe('r-gateway')
    // Starting a mission tells the tracker nothing.
    expect(issues.calls).toEqual([])
    await user.click(screen.getByRole('link', { name: 'Mission Control' }))
    const again = await openIssues(user)
    await user.click(await within(again).findByRole('button', { name: /Mission 016.*Health check/ }))
    await user.click(within(again).getByRole('button', { name: 'Show mission 016' }))
    expect(await screen.findByRole('region', { name: 'Mission 016' })).toBeTruthy()
  })

  it('posts the update you edited, and finishes the issue, only when told to', async () => {
    const user = userEvent.setup()
    // Someone else's issue: it is in no list, so its tracker is asked about it.
    const { issues } = mount({ goal: `Fix the export.\n\nIssue: ${ISSUE}` })
    const strip = await choose014(user)
    expect(await within(strip).findByText('Todo')).toBeTruthy()
    await user.click(within(strip).getByRole('button', { name: 'Post an update' }))
    const box = within(strip).getByLabelText('Update')
    expect((box as HTMLTextAreaElement).value).toBe('Work has started on `astra/rate-limit`.')
    await user.clear(box)
    await user.type(box, 'On it.')
    expect(issues.calls).toEqual([])
    await user.click(within(strip).getByRole('button', { name: 'Post to Linear' }))
    expect(await within(strip).findByText('Posted to Linear.')).toBeTruthy()
    await user.click(within(strip).getByRole('button', { name: 'Mark started' }))
    expect(await within(strip).findByText('In Progress')).toBeTruthy()
    await user.click(within(strip).getByRole('button', { name: 'Mark done' }))
    expect(await within(strip).findByText('ENG-198 is done.')).toBeTruthy()
    expect(within(strip).queryByRole('button', { name: 'Mark done' })).toBeNull()
    expect(issues.calls).toEqual([
      'comment ENG-198 On it.',
      'advance ENG-198 started',
      'advance ENG-198 done',
    ])
  })

  it('never acts on an issue of the same name in another workspace', async () => {
    const user = userEvent.setup()
    mount({ goal: 'Issue: https://linear.app/other/issue/ENG-198/theirs' })
    const strip = await choose014(user)
    await waitFor(() => expect(within(strip).getByRole('link', { name: /Open in Linear/ })).toBeTruthy())
    expect(within(strip).queryByRole('button', { name: 'Post an update' })).toBeNull()
  })

  it('leads to the issue where there is no tracker', async () => {
    const user = userEvent.setup()
    mount({ issues: null, goal: `Issue: ${ISSUE}` })
    const strip = await choose014(user)
    expect(
      within(strip)
        .getByRole('link', { name: /Open in Linear/ })
        .getAttribute('href'),
    ).toBe(ISSUE)
    expect(within(strip).queryByRole('button')).toBeNull()
  })

  it('connects a tracker, says why a key was refused, and disconnects', async () => {
    const user = userEvent.setup()
    const { issues } = mount({ issues: new MockIssuesHost([]) })
    await user.click(await screen.findByRole('button', { name: 'Issues' }))
    await user.click(await screen.findByRole('button', { name: 'Connect Jira' }))
    const form = screen.getByRole('form', { name: 'Connect Jira' })
    const save = within(form).getByRole('button', { name: 'Save key' })
    await user.type(within(form).getByLabelText('API token'), 'wrong')
    expect((save as HTMLButtonElement).disabled).toBe(true)
    await user.type(within(form).getByLabelText('Site'), 'acme')
    await user.type(within(form).getByLabelText('Account email'), 'me@example.com')
    await user.click(save)
    expect((await screen.findByRole('alert')).textContent).toContain('did not accept the key')
    await user.clear(within(form).getByLabelText('API token'))
    await user.type(within(form).getByLabelText('API token'), 'right')
    await user.click(save)
    expect(await screen.findByText(/Keyboard focus is lost/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Trackers' }))
    await user.click(screen.getByRole('button', { name: 'Disconnect Jira' }))
    expect(await screen.findByRole('button', { name: 'Connect Jira' })).toBeTruthy()
    expect(issues.calls).toEqual(['connect jira', 'disconnect jira'])
  })

  it('keeps the other trackers when one fails', async () => {
    const user = userEvent.setup()
    const issues = new MockIssuesHost()
    const list = issues.list.bind(issues)
    issues.list = async (tracker, scope) => {
      if (tracker === 'github') throw new Error('Could not reach GitHub. Check your network connection.')
      return list(tracker, scope)
    }
    mount({ issues })
    const shown = await openIssues(user)
    expect(await within(shown).findByText(/Retry-After/)).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('Could not reach GitHub')
    // GitHub has no key to replace here, so a sign-in it refuses is renewed instead.
    await user.click(screen.getByRole('button', { name: 'Trackers' }))
    expect(screen.getByRole('link', { name: 'Sign in again' }).getAttribute('href')).toBe('/signin/github')
  })

  it('shows the latest choice when an older answer arrives late', async () => {
    const user = userEvent.setup()
    const issues = new MockIssuesHost(['linear'])
    const list = issues.list.bind(issues)
    let late: (() => void) | undefined
    issues.list = async (tracker, scope) => {
      if (scope === 'all') await new Promise<void>((done) => (late = done))
      return list(tracker, scope)
    }
    mount({ issues })
    const shown = await openIssues(user)
    await user.selectOptions(screen.getByLabelText('Whose issues'), 'all')
    await user.selectOptions(screen.getByLabelText('Whose issues'), 'mine')
    await within(shown).findByText(/Retry-After/)
    late?.()
    await new Promise((r) => setTimeout(r, 20))
    expect(within(shown).queryByText(/Audit log/)).toBeNull()
  })

  it('shows what an issue says as text', async () => {
    const user = userEvent.setup()
    const issue: Issue = {
      tracker: 'github',
      id: 'acme/api#1',
      title: 'Markup',
      body: '<img src=x onerror=alert(1)>',
      url: 'https://github.com/acme/api/issues/1',
      stage: 'open',
      status: 'Open',
      project: 'acme/api',
      assignee: 'Mark',
      labels: [],
      priority: null,
      updatedAt: null,
    }
    mount({ issues: new MockIssuesHost(['github'], [issue]) })
    const shown = await openIssues(user)
    await user.click(await within(shown).findByRole('button', { name: /Markup/ }))
    expect(within(shown).getByText('<img src=x onerror=alert(1)>')).toBeTruthy()
    expect(shown.querySelector('img')).toBeNull()
  })

  it.each(['ios', 'android'] as const)(
    'is a fourth view on %s, and starts missions from Home',
    async (os) => {
      const user = userEvent.setup()
      mount({ platform: os })
      await user.click(await screen.findByText('Issues'))
      const list = await screen.findByRole('list', { name: 'Open issues' })
      await user.click(await within(list).findByRole('button', { name: /Retry-After/ }))
      await user.click(within(list).getByRole('link', { name: 'Start a mission' }))
      expect(await screen.findByDisplayValue(/Resolve ENG-212/)).toBeTruthy()
    },
  )
})
