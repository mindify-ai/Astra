import { demoSeed, MockClient, WorkspaceError } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { AstraApp, type WorkspacesHost } from '../src'
import { features } from '../src/features'

const mount = (path: string, workspaces?: WorkspacesHost, copy = vi.fn(async () => {})) =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform="mac"
      history={{ memory: path }}
      host={{ syncServer: 'https://sync.example.com', workspaces, copy }}
    />,
  )

const fakeWorkspaces = (): WorkspacesHost & { [K in keyof WorkspacesHost]: ReturnType<typeof vi.fn> } => ({
  list: vi.fn(async () => ({
    current: demoSeed.workspaceId,
    workspaces: [
      { id: 'ws-gh-alice', name: 'Alice Ng', role: 'member' },
      { id: demoSeed.workspaceId, name: 'Mark', role: 'owner' },
    ],
  })),
  switchTo: vi.fn(async () => {}),
  invite: vi.fn(async () => 'https://app.astra.dev/?astraInvite=a.b.c'),
  revokeInvites: vi.fn(async () => {}),
  join: vi.fn(async () => {}),
})

beforeEach(() => localStorage.clear())

describe('shared workspaces', () => {
  it('lists your workspaces in Settings and switches to a teammate’s', async () => {
    const ws = fakeWorkspaces()
    mount('/settings', ws)
    const section = await screen.findByRole('region', { name: 'Workspaces' })
    expect(await within(section).findByText('Alice Ng')).toBeTruthy()
    expect(within(section).getByText('Open')).toBeTruthy()
    await userEvent.setup().click(within(section).getByRole('button', { name: 'Switch' }))
    expect(ws.switchTo).toHaveBeenCalledWith('ws-gh-alice')
  })

  it('joins with a pasted invite link, and explains a bad one', async () => {
    const ws = fakeWorkspaces()
    ws.join.mockRejectedValueOnce(new WorkspaceError('invalidInvite'))
    mount('/settings', ws)
    const section = await screen.findByRole('region', { name: 'Workspaces' })
    const user = userEvent.setup()
    await user.type(within(section).getByLabelText('Invite link'), 'https://app.astra.dev/?astraInvite=x.y.z')
    await user.click(within(section).getByRole('button', { name: 'Join' }))
    expect(ws.join).toHaveBeenCalledWith('https://app.astra.dev/?astraInvite=x.y.z')
    expect(await within(section).findByText(/not valid any more/)).toBeTruthy()
  })

  it('has no Workspaces section without a sync server', async () => {
    mount('/settings')
    await screen.findByRole('region', { name: 'Account' })
    expect(screen.queryByRole('region', { name: 'Workspaces' })).toBeNull()
  })

  it('copies an invite link to this workspace from Settings', async () => {
    const ws = fakeWorkspaces()
    const copy = vi.fn(async () => {})
    mount('/settings', ws, copy)
    const section = await screen.findByRole('region', { name: 'Workspaces' })
    await userEvent.setup().click(within(section).getByRole('button', { name: 'Copy invite link' }))
    await waitFor(() => expect(copy).toHaveBeenCalledWith('https://app.astra.dev/?astraInvite=a.b.c'))
    expect(ws.invite).toHaveBeenCalledWith(null, null)
    expect(within(section).getByText(/Invite link copied/)).toBeTruthy()
  })

  it('asks before revoking unused links and leaves the workspace open', async () => {
    const ws = fakeWorkspaces()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    onTestFinished(() => {
      confirm.mockRestore()
    })
    mount('/settings', ws)
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: 'Revoke unused links' })
    await user.click(button)
    expect(ws.revokeInvites).not.toHaveBeenCalled()
    await user.click(button)
    expect(ws.revokeInvites).toHaveBeenCalledOnce()
    expect(await screen.findByText('Unused invite links revoked.')).toBeTruthy()
    expect(ws.switchTo).not.toHaveBeenCalled()
  })

  it('hides invitation controls from workspace members', async () => {
    const ws = fakeWorkspaces()
    ws.list.mockResolvedValueOnce({
      current: demoSeed.workspaceId,
      workspaces: [{ id: demoSeed.workspaceId, name: 'Shared team', role: 'member' }],
    })
    mount('/settings', ws)
    const section = await screen.findByRole('region', { name: 'Workspaces' })
    await within(section).findByText('Shared team')
    expect(within(section).queryByRole('button', { name: 'Copy invite link' })).toBeNull()
    expect(within(section).queryByRole('button', { name: 'Revoke unused links' })).toBeNull()
    expect(within(section).getByRole('button', { name: 'Join' })).toBeTruthy()
  })

  it('the mission owner copies a real invite link with the chosen access', async () => {
    features.share = true
    onTestFinished(() => {
      features.share = false
    })
    const ws = fakeWorkspaces()
    const copy = vi.fn(async () => {})
    mount('/missions/m-014/review', ws, copy)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /share/i }))
    const dialog = await screen.findByRole('dialog')
    // With a sync server, invites are links, not names.
    expect(within(dialog).queryByLabelText('Email')).toBeNull()
    await user.selectOptions(await within(dialog).findByLabelText('Access for invited people'), 'watch')
    await user.click(within(dialog).getByRole('button', { name: 'Copy invite link' }))
    await waitFor(() => expect(copy).toHaveBeenCalledWith('https://app.astra.dev/?astraInvite=a.b.c'))
    expect(ws.invite).toHaveBeenCalledWith('m-014', 'watch')
    expect(within(dialog).getByRole('button', { name: 'Link copied' })).toBeTruthy()
  })
})
