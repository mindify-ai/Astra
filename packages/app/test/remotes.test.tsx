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
    expect(
      within(r).getByText(/astrad is not installed on bare-1\. Astra can install it for you/),
    ).toBeTruthy()
    expect(within(r).getByText(/cargo install --locked/)).toBeTruthy()
    await user.click(within(r).getByRole('button', { name: 'Copy the install command for bare-1' }))
    expect(copy).toHaveBeenCalledWith(expect.stringContaining('cargo install'))
    expect(await within(r).findByText('Copied')).toBeTruthy()
  })

  it('INSTALL ASTRAD builds it on the host, says so while it does, then connects', async () => {
    const ssh = new MockSshHost(true, undefined, undefined, 30)
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/User and host/), 'bare-1')
    await user.click(screen.getByRole('button', { name: 'Add host' }))
    await user.click(within(await row('bare-1')).getByRole('button', { name: 'Connect bare-1' }))
    await user.click(
      await within(await row('bare-1')).findByRole('button', { name: 'Install astrad on bare-1' }),
    )
    expect(await within(await row('bare-1')).findByText('Installing astrad')).toBeTruthy()
    expect(within(await row('bare-1')).getByText(/takes about ten minutes the first time/)).toBeTruthy()
    expect(await within(await row('bare-1')).findByText('Compiling astrad v0.2.8')).toBeTruthy()
    expect(await within(await row('bare-1')).findByText('Connected')).toBeTruthy()
    expect(within(await row('bare-1')).queryByRole('button', { name: 'Install astrad on bare-1' })).toBeNull()
    expect(ssh.calls).toContain('connect bare-1 install')
  })

  it('a host that refuses your key shows the command that puts the key on it', async () => {
    const copy = vi.fn(async () => {})
    mount('/remotes', { ssh: new MockSshHost(), copy })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/User and host/), 'glows@locked-1:24324')
    await user.click(screen.getByRole('button', { name: 'Add host' }))
    const r = await row('glows@locked-1:24324')
    await user.click(within(r).getByRole('button', { name: 'Connect glows@locked-1:24324' }))
    expect(await within(r).findByText(/Permission denied \(publickey,password\)/)).toBeTruthy()
    expect(within(r).getByText('ssh-copy-id -p 24324 glows@locked-1')).toBeTruthy()
    await user.click(
      within(r).getByRole('button', {
        name: 'Copy the command that puts your SSH key on glows@locked-1:24324',
      }),
    )
    expect(copy).toHaveBeenCalledWith('ssh-copy-id -p 24324 glows@locked-1')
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

describe('Remote hosts screen: groups, retry, focus', () => {
  const hostNames = (list: HTMLElement) =>
    // The host rows only, not the port rows nested under a connected host.
    [...list.querySelectorAll(':scope > li')]
      .map((li) => li.querySelector('.font-mono.text-data')?.textContent)
      .filter(Boolean)

  it('puts active hosts first, under ACTIVE, and the rest under AVAILABLE', async () => {
    mount('/remotes', { ssh: new MockSshHost() })
    const user = userEvent.setup()
    const list = await screen.findByRole('list', { name: 'SSH hosts' })
    await within(list).findByText('build-box')
    expect(hostNames(list)).toEqual(['build-box', 'gpu-01'])
    expect(within(list).queryByText(/Active/)).toBeNull()

    await user.click(within(await row('gpu-01')).getByRole('button', { name: 'Connect gpu-01' }))
    await within(await row('gpu-01')).findByText('Connected')
    expect(hostNames(list)).toEqual(['gpu-01', 'build-box'])
    expect(within(list).getByText('Active · 1')).toBeTruthy()
    expect(within(list).getByText('Available')).toBeTruthy()
  })

  it('RETRY connects again after a host fails', async () => {
    const ssh = new MockSshHost(true, ['down-1'])
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.click(within(await row('down-1')).getByRole('button', { name: 'Connect down-1' }))
    await user.click(await within(await row('down-1')).findByRole('button', { name: 'Retry down-1' }))
    await vi.waitFor(() => expect(ssh.calls).toEqual(['connect down-1', 'connect down-1']))
  })

  it('?host= marks that row', async () => {
    mount('/remotes?host=gpu-01', { ssh: new MockSshHost() })
    expect((await row('gpu-01')).getAttribute('aria-current')).toBe('true')
    expect((await row('build-box')).getAttribute('aria-current')).toBeNull()
  })

  it('filters a long host list', async () => {
    const many = ['a-1', 'a-2', 'a-3', 'b-1', 'b-2', 'b-3', 'c-1']
    mount('/remotes', { ssh: new MockSshHost(true, many) })
    const user = userEvent.setup()
    await user.type(await screen.findByRole('textbox', { name: 'Filter hosts' }), 'b-')
    const list = screen.getByRole('list', { name: 'SSH hosts' })
    expect(hostNames(list)).toEqual(['b-1', 'b-2', 'b-3'])
  })

  it('says how to reach hosts from the palette', async () => {
    mount('/remotes', { ssh: new MockSshHost() })
    expect(await screen.findByText(/⌘K, then type ssh/)).toBeTruthy()
  })

  it('no filter for a short list', async () => {
    mount('/remotes', { ssh: new MockSshHost() })
    await row('build-box')
    expect(screen.queryByRole('textbox', { name: 'Filter hosts' })).toBeNull()
  })
})

describe('GitHub Codespaces on the Remote hosts screen', () => {
  const space = async (name: string) => {
    const list = await screen.findByRole('list', { name: 'Codespaces' })
    const cell = await within(list).findByText(name)
    return cell.closest('li') as HTMLElement
  }

  it('lists your codespaces with their repository, branch and state', async () => {
    mount('/remotes', { ssh: new MockSshHost() })
    expect(await screen.findByRole('heading', { name: 'GitHub Codespaces' })).toBeTruthy()
    const running = await space('fuzzy train')
    expect(within(running).getByText('mindify-ai/astra · main')).toBeTruthy()
    expect(within(running).getByText('Running')).toBeTruthy()
    expect(within(running).getByRole('button', { name: 'Connect fuzzy train' }).textContent).toBe('Connect')
    const stopped = await space('zany fish')
    expect(within(stopped).getByText('Stopped')).toBeTruthy()
    expect(within(stopped).getByRole('button', { name: 'Connect zany fish' }).textContent).toBe(
      'Start and connect',
    )
    expect(within(stopped).queryByRole('button', { name: 'Stop codespace zany fish' })).toBeNull()
  })

  it('CONNECT makes a codespace a runner node, and STOP CODESPACE stops it on GitHub', async () => {
    const ssh = new MockSshHost()
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.click(within(await space('zany fish')).getByRole('button', { name: 'Connect zany fish' }))
    expect(await within(await space('zany fish')).findByText('Connected')).toBeTruthy()
    expect(ssh.calls).toContain('connect codespace:zany-fish-x2v4')

    await user.click(
      await within(await space('zany fish')).findByRole('button', { name: 'Stop codespace zany fish' }),
    )
    expect(await within(await space('zany fish')).findByText('Stopped')).toBeTruthy()
    expect(ssh.calls).toContain('stop-codespace zany-fish-x2v4')
  })

  it('a codespace without an SSH server says how to add one', async () => {
    const ssh = new MockSshHost()
    vi.spyOn(ssh, 'codespaces').mockResolvedValue([
      {
        name: 'nossh-1',
        displayName: 'no ssh',
        repository: 'me/app',
        branch: null,
        state: 'Available',
        machine: null,
        alias: 'codespace:nossh-1',
        nodeId: 'n-ssh-1',
      },
    ])
    mount('/remotes', { ssh })
    const user = userEvent.setup()
    await user.click(within(await space('no ssh')).getByRole('button', { name: 'Connect no ssh' }))
    expect(await within(await space('no ssh')).findByText(/devcontainers\/features\/sshd/)).toBeTruthy()
  })

  it('when gh cannot list them, says why and how to sign it in', async () => {
    const ssh = new MockSshHost()
    ssh.codespaceError = 'The GitHub CLI is not signed in. Run `gh auth login` in a terminal, then try again.'
    mount('/remotes', { ssh })
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText(/is not signed in/)).toBeTruthy()
    expect(within(alert).getByText(/gh auth refresh -h github.com -s codespace/)).toBeTruthy()

    ssh.codespaceError = null
    await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await space('fuzzy train')).toBeTruthy()
  })
})

it('lists codespaces once, not again on every connection change', async () => {
  const ssh = new MockSshHost()
  mount('/remotes', { ssh })
  const user = userEvent.setup()
  await screen.findByRole('list', { name: 'Codespaces' })
  const listed = ssh.codespaceLists
  await user.click(within(await row('build-box')).getByRole('button', { name: 'Connect build-box' }))
  expect(await within(await row('build-box')).findByText('Connected')).toBeTruthy()
  expect(ssh.codespaceLists).toBe(listed)
})

it('the header names a connected codespace as a codespace', async () => {
  const ssh = new MockSshHost()
  mount('/remotes', { ssh })
  const user = userEvent.setup()
  const list = await screen.findByRole('list', { name: 'Codespaces' })
  await user.click(within(list).getByRole('button', { name: 'Connect fuzzy train' }))
  expect(
    await screen.findByRole('button', { name: 'CODESPACE fuzzy-train-4j7q9w: Connected. Remote commands' }),
  ).toBeTruthy()
})
