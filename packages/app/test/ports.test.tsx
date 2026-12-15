import { demoSeed, MockClient, MockSshHost } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'

const mount = (host: HostCapabilities) =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform="mac"
      history={{ memory: '/remotes' }}
      host={host}
    />,
  )

const portRow = async (name: string, port: number) => {
  const list = await screen.findByRole('list', { name: `Ports on ${name}` })
  const cell = await within(list).findByText(`:${port}`)
  return cell.closest('li') as HTMLElement
}

const connect = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
  await user.click(await screen.findByRole('button', { name: `Connect ${label}` }))
  await screen.findByRole('button', { name: `Disconnect ${label}` })
}

describe('forwarded ports (desktop app)', () => {
  it('a connected host lists what listens there; FORWARD takes the same port here, and OPEN IN BROWSER opens it', async () => {
    const ssh = new MockSshHost()
    const copy = vi.fn(async () => {})
    mount({ ssh, copy })
    const user = userEvent.setup()
    expect(screen.queryByRole('region', { name: 'Ports on build-box' })).toBeNull()
    await connect(user, 'build-box')

    const vite = await portRow('build-box', 5173)
    expect(within(vite).getByText('node')).toBeTruthy()
    expect(within(vite).getByText('Listening')).toBeTruthy()
    await user.click(within(vite).getByRole('button', { name: 'Forward port 5173' }))
    expect(await within(await portRow('build-box', 5173)).findByText('Forwarded')).toBeTruthy()
    expect(within(await portRow('build-box', 5173)).getByText('localhost:5173')).toBeTruthy()

    await user.click(
      within(await portRow('build-box', 5173)).getByRole('button', { name: 'Open port 5173 in the browser' }),
    )
    expect(ssh.opened).toEqual(['http://localhost:5173/'])
    await user.click(
      within(await portRow('build-box', 5173)).getByRole('button', { name: 'Copy the address of port 5173' }),
    )
    expect(copy).toHaveBeenCalledWith('http://localhost:5173/')

    await user.click(
      within(await portRow('build-box', 5173)).getByRole('button', { name: 'Stop forwarding port 5173' }),
    )
    expect(await within(await portRow('build-box', 5173)).findByText('Listening')).toBeTruthy()
    expect(ssh.calls).toContain('close-port build-box 5173')
  })

  it('a port taken here is forwarded to a free one; a port typed by hand is forwarded and opened', async () => {
    const ssh = new MockSshHost()
    ssh.takenLocal.add(8000)
    mount({ ssh })
    const user = userEvent.setup()
    await connect(user, 'gpu-01')

    await user.click(within(await portRow('gpu-01', 8000)).getByRole('button', { name: 'Forward port 8000' }))
    expect(await within(await portRow('gpu-01', 8000)).findByText('localhost:49152')).toBeTruthy()

    const input = screen.getByLabelText('Port to forward from gpu-01')
    await user.type(input, '99999')
    await user.click(screen.getByRole('button', { name: 'Forward and open' }))
    expect(await screen.findByText('Enter a port from 1 to 65535, like 3000.')).toBeTruthy()

    await user.clear(input)
    await user.type(input, '3000')
    await user.click(screen.getByRole('button', { name: 'Forward and open' }))
    const typed = await portRow('gpu-01', 3000)
    expect(await within(typed).findByText('Forwarded · nothing listening')).toBeTruthy()
    expect(ssh.opened).toEqual(['http://localhost:3000/'])
  })

  it('a codespace’s ports show under it by name, and close when it disconnects', async () => {
    const ssh = new MockSshHost()
    mount({ ssh })
    const user = userEvent.setup()
    await connect(user, 'fuzzy train')
    await user.click(
      within(await portRow('fuzzy-train-4j7q9w', 5173)).getByRole('button', { name: 'Forward port 5173' }),
    )
    await within(await portRow('fuzzy-train-4j7q9w', 5173)).findByText('Forwarded')
    await user.click(screen.getByRole('button', { name: 'Disconnect fuzzy train' }))
    await screen.findByRole('button', { name: 'Connect fuzzy train' })
    expect(screen.queryByRole('list', { name: 'Ports on fuzzy-train-4j7q9w' })).toBeNull()
    expect(await ssh.ports.forwarded()).toEqual([])
  })
})
