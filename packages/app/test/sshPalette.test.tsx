import { demoSeed, MockClient, MockSshHost } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'
import { paletteDestination } from '../src/shell/CommandPalette'

const mount = (path: string, host: HostCapabilities = {}, platform: 'mac' | 'windows' = 'mac') =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform={platform}
      history={{ memory: path }}
      host={host}
    />,
  )

const search = () => screen.findByRole('combobox', { name: /search missions/i })
const options = () => within(screen.getByRole('listbox', { name: 'Results' })).queryAllByRole('option')
const option = (name: string | RegExp) =>
  within(screen.getByRole('listbox', { name: 'Results' })).findByRole('option', { name })

/** Opens the palette with the platform's shortcut and types `text`. */
async function palette(user: ReturnType<typeof userEvent.setup>, text: string, mac = true) {
  await screen.findByRole('button', { name: 'Command palette' })
  await user.keyboard(mac ? '{Meta>}k{/Meta}' : '{Control>}k{/Control}')
  const input = await search()
  await user.type(input, text)
  return input
}

const indicator = () => screen.queryByRole('button', { name: /^SSH / })

describe('SSH from the command palette', () => {
  it('⌘K, "ssh", Enter connects the first host; the header shows it', async () => {
    const ssh = new MockSshHost()
    mount('/board', { ssh })
    const user = userEvent.setup()
    expect(indicator()).toBeNull()
    await palette(user, 'ssh')
    const first = options()[0]
    expect(first?.textContent).toContain('Connect to build-box')
    expect(first?.textContent).toContain('SSH CONFIG')
    await user.keyboard('{Enter}')
    await vi.waitFor(() => expect(ssh.calls).toEqual(['connect build-box']))
    expect(
      await screen.findByRole('button', { name: 'SSH build-box: Connected. Remote commands' }),
    ).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: /search missions/i })).toBeNull()
  })

  it('Ctrl+K does the same on Windows', async () => {
    const ssh = new MockSshHost()
    mount('/board', { ssh }, 'windows')
    const user = userEvent.setup()
    await palette(user, 'ssh gpu', false)
    await user.click(await option(/Connect to gpu-01/))
    await vi.waitFor(() => expect(ssh.calls).toEqual(['connect gpu-01']))
  })

  it('disconnects and stops astrad from the palette', async () => {
    const ssh = new MockSshHost(false)
    mount('/board', { ssh })
    const user = userEvent.setup()
    await palette(user, 'ssh build')
    await user.click(await option(/Connect to build-box/))
    await screen.findByRole('button', { name: /SSH build-box: Connected/ })

    await palette(user, 'ssh build')
    expect(await option(/Stop astrad on build-box/)).toBeTruthy()
    await user.click(await option(/Disconnect build-box/))
    await vi.waitFor(() => expect(indicator()).toBeNull())
    expect(ssh.calls).toEqual(['connect build-box', 'disconnect build-box'])
  })

  it('the header indicator opens the palette on the remote commands', async () => {
    const ssh = new MockSshHost()
    mount('/board', { ssh })
    const user = userEvent.setup()
    await palette(user, 'ssh build')
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('button', { name: /SSH build-box: Connected/ }))
    expect(((await search()) as HTMLInputElement).value).toBe('ssh ')
    expect(await option(/Disconnect build-box/)).toBeTruthy()
    // The next ⌘K opens empty again.
    await user.keyboard('{Escape}')
    await user.keyboard('{Meta>}k{/Meta}')
    expect(((await search()) as HTMLInputElement).value).toBe('')
  })

  it('"ssh user@host:port" adds the host and connects; an invalid one offers nothing', async () => {
    const ssh = new MockSshHost()
    mount('/board', { ssh })
    const user = userEvent.setup()
    await palette(user, 'ssh me@box.example.com:2222')
    expect(options()[0]?.textContent).toContain('Add SSH host: me@box.example.com:2222')
    expect(screen.queryByRole('option', { name: /Start a mission/ })).toBeNull()
    await user.keyboard('{Enter}')
    await vi.waitFor(() =>
      expect(ssh.calls).toEqual(['add me@box.example.com:2222', 'connect me@box.example.com:2222']),
    )
    expect(
      await screen.findByRole('button', { name: /SSH me@box\.example\.com:2222: Connected/ }),
    ).toBeTruthy()

    await palette(user, 'ssh -oProxyCommand=x')
    expect(screen.queryByRole('option', { name: /Add SSH host/ })).toBeNull()
    expect(ssh.calls).toHaveLength(2)
  })

  it('"ssh build" finds build-box rather than adding a host called build', () => {
    expect(paletteDestination('ssh build')).toBe('build')
    expect(paletteDestination('board')).toBeNull()
    expect(paletteDestination('me@box')).toBe('me@box')
    expect(paletteDestination('ssh me@box; rm -rf /')).toBeNull()
  })

  it('in a local-only workspace, another host reads SWITCH and disconnects the first', async () => {
    const ssh = new MockSshHost(true)
    mount('/board', { ssh })
    const user = userEvent.setup()
    await palette(user, 'ssh build')
    await user.keyboard('{Enter}')
    await screen.findByRole('button', { name: /SSH build-box: Connected/ })

    await palette(user, 'ssh gpu')
    const sw = await option(/Switch to gpu-01/)
    expect(sw.textContent).toContain('DISCONNECTS BUILD-BOX')
    await user.click(sw)
    expect(await screen.findByRole('button', { name: 'SSH gpu-01: Connected. Remote commands' })).toBeTruthy()
  })

  it('without SSH (web, phones) there is no Remote group and no indicator', async () => {
    mount('/board')
    const user = userEvent.setup()
    await palette(user, 'ssh')
    expect(screen.queryByRole('option', { name: /Connect to|Manage remote hosts/ })).toBeNull()
    expect(indicator()).toBeNull()
  })

  it('a connection made from the palette shows on the Remote hosts screen', async () => {
    const ssh = new MockSshHost()
    mount('/board', { ssh })
    const user = userEvent.setup()
    await palette(user, 'ssh build')
    await user.keyboard('{Enter}')
    await screen.findByRole('button', { name: /SSH build-box: Connected/ })

    await palette(user, 'manage remote')
    await user.keyboard('{Enter}')
    const list = await screen.findByRole('list', { name: 'SSH hosts' })
    const row = (await within(list).findByText('build-box')).closest('li') as HTMLElement
    expect(within(row).getByText('Connected')).toBeTruthy()
    expect(within(row).getByRole('button', { name: 'Disconnect build-box' })).toBeTruthy()
  })
})
