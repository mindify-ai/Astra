import { demoSeed, MockClient, MockSshHost } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'

const mount = (path: string, host: HostCapabilities = {}, platform: 'mac' | 'ios' = 'mac') =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform={platform}
      history={{ memory: path }}
      host={host}
    />,
  )

const row = async (alias: string) => {
  const list = await screen.findByRole('list', { name: 'SSH hosts' })
  const cell = await within(list).findByText(alias)
  return cell.closest('li') as HTMLElement
}

describe('remote SSH hosts (desktop app)', () => {
  it('lists the hosts from ~/.ssh/config, not connected', async () => {
    mount('/remotes', { ssh: new MockSshHost() })
    expect(
      await screen.findByRole('heading', { name: 'Run agents on a machine you reach over SSH' }),
    ).toBeTruthy()
    for (const alias of ['build-box', 'gpu-01']) {
      const r = await row(alias)
      expect(within(r).getByText('SSH CONFIG')).toBeTruthy()
      expect(within(r).getByText('Not connected')).toBeTruthy()
      expect(within(r).queryByRole('button', { name: `Remove ${alias}` })).toBeNull()
    }
  })

  it('CONNECT goes to Connected, and DISCONNECT back to Not connected', async () => {
    const ssh = new MockSshHost()
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.click(within(await row('build-box')).getByRole('button', { name: 'Connect build-box' }))
    expect(await within(await row('build-box')).findByText('Connected')).toBeTruthy()

    await user.click(within(await row('build-box')).getByRole('button', { name: 'Disconnect build-box' }))
    expect(await within(await row('build-box')).findByText('Not connected')).toBeTruthy()
    expect(ssh.calls).toEqual(['connect build-box', 'disconnect build-box'])
  })

  it('STOP ASTRAD disconnects and stops astrad on the host', async () => {
    const ssh = new MockSshHost()
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.click(within(await row('gpu-01')).getByRole('button', { name: 'Connect gpu-01' }))
    await user.click(
      await within(await row('gpu-01')).findByRole('button', { name: 'Stop astrad on gpu-01' }),
    )
    expect(await within(await row('gpu-01')).findByText('Not connected')).toBeTruthy()
    expect(ssh.calls).toContain('disconnect gpu-01 stop')
  })

  it('a host without astrad shows the install command, with COPY', async () => {
    const copy = vi.fn(async () => {})
    mount('/remotes', { ssh: new MockSshHost(), copy })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/User and host/), 'bare-1')
    await user.click(screen.getByRole('button', { name: 'Add host' }))
    const r = await row('bare-1')
    expect(within(r).getByText('ADDED')).toBeTruthy()
    await user.click(within(r).getByRole('button', { name: 'Connect bare-1' }))

    expect(await within(r).findByText('Error')).toBeTruthy()
    expect(within(r).getByText(/astrad is not installed on bare-1\. Install it there/)).toBeTruthy()
    expect(within(r).getByText(/cargo install --locked/)).toBeTruthy()
    await user.click(within(r).getByRole('button', { name: 'Copy the install command for bare-1' }))
    expect(copy).toHaveBeenCalledWith(expect.stringContaining('cargo install'))
    expect(await within(r).findByText('Copied')).toBeTruthy()
  })

  it('an unreachable host shows why', async () => {
    mount('/remotes', { ssh: new MockSshHost() })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/User and host/), 'down-1')
    await user.click(screen.getByRole('button', { name: 'Add host' }))
    await user.click(within(await row('down-1')).getByRole('button', { name: 'Connect down-1' }))
    expect(await screen.findByText('ssh: Could not resolve hostname down-1')).toBeTruthy()
  })

  it('an invalid destination shows an error and adds nothing', async () => {
    const ssh = new MockSshHost()
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/User and host/), '-oProxyCommand=x')
    await user.click(screen.getByRole('button', { name: 'Add host' }))
    expect(await screen.findByText(/Enter a destination like/)).toBeTruthy()
    expect(ssh.calls).toEqual([])
  })

  it('shows the message when the shell rejects a host', async () => {
    const ssh = new MockSshHost()
    ssh.add = async () => {
      throw new Error('That host is already in ~/.ssh/config.')
    }
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/User and host/), 'me@box')
    await user.click(screen.getByRole('button', { name: 'Add host' }))
    expect(await screen.findByText('That host is already in ~/.ssh/config.')).toBeTruthy()
  })

  it('REMOVE forgets a host you added', async () => {
    const ssh = new MockSshHost()
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/User and host/), 'me@box:2222')
    await user.click(screen.getByRole('button', { name: 'Add host' }))
    await user.click(within(await row('me@box:2222')).getByRole('button', { name: 'Remove me@box:2222' }))
    await vi.waitFor(() => expect(screen.queryByText('me@box:2222')).toBeNull())
    expect(ssh.calls).toContain('remove me@box:2222')
  })

  it('says a local-only workspace connects one host at a time', async () => {
    mount('/remotes', { ssh: new MockSshHost(true) })
    expect(await screen.findByText(/one SSH host can be connected at a time/)).toBeTruthy()
  })

  it('says nothing about one host at a time when signed in to sync', async () => {
    mount('/remotes', { ssh: new MockSshHost(false) })
    await row('build-box')
    expect(screen.queryByText(/one SSH host can be connected at a time/)).toBeNull()
  })

  it('without the capability (web), points to the desktop app and lists runner nodes', async () => {
    mount('/remotes')
    expect(await screen.findByText(/SSH hosts are added from the desktop app/)).toBeTruthy()
    expect(within(screen.getByRole('list', { name: 'Runner nodes' })).getByText('build-01')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'SSH hosts' })).toBeNull()
  })

  it('on phones, lists runner nodes and points to the desktop app', async () => {
    mount('/remotes', { ssh: new MockSshHost() }, 'ios')
    expect(await screen.findByRole('heading', { name: 'Runner nodes' })).toBeTruthy()
    expect(screen.getByText('build-01')).toBeTruthy()
    expect(screen.getByText('Add SSH hosts from the desktop app.')).toBeTruthy()
  })
})

describe('ADD SSH HOST on the Connect screen', () => {
  it('shows under Runs on when the host has SSH', async () => {
    mount('/setup/agents', { ssh: new MockSshHost() })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'OpenCode' }))
    const link = screen.getByRole('link', { name: 'ADD SSH HOST' })
    expect(link.getAttribute('href')).toContain('/remotes')
  })

  it('does not show without it', async () => {
    mount('/setup/agents')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'OpenCode' }))
    expect(screen.getByRole('group', { name: 'Runs on' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'ADD SSH HOST' })).toBeNull()
  })
})
