import { basicGpuLaunch, demoSeed, type GpuProvider, MockClient, MockGpuHost } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'

const mount = (path: string, host: HostCapabilities = {}) =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform="mac"
      history={{ memory: path }}
      host={host}
    />,
  )

/** A machine that is already running at the mock provider. */
async function running(name: string, provider: GpuProvider = 'lambda', httpPorts: number[] = []) {
  const gpu = new MockGpuHost([provider])
  const offerId = provider === 'glows' ? 'gpu|cnR4NDA5MC0xZ3B1|NVIDIA GeForce RTX 4090' : 'gpu_1x_a10'
  const region = provider === 'glows' ? 'TW-04' : 'us-west-1'
  const m = await gpu.launch({ ...basicGpuLaunch({ provider, offerId, region, name }), httpPorts })
  await gpu.instances(provider)
  return { gpu, id: m.id }
}

describe('the desktop viewer', () => {
  it('opens from a running machine and streams its desktop through an SSH tunnel', async () => {
    const { gpu, id } = await running('astra-ue')
    const opened: string[] = []
    mount('/gpu', { gpu, openUrl: (url) => opened.push(url) })
    const user = userEvent.setup()
    const list = await screen.findByRole('list', { name: 'Your machines' })
    const row = (await within(list).findByText('astra-ue')).closest('li') as HTMLElement
    await within(row).findByText('Running')
    await user.click(within(row).getByRole('link', { name: 'Desktop of astra-ue' }))

    const frame = (await screen.findByTitle('Desktop of astra-ue')) as HTMLIFrameElement
    expect(frame.getAttribute('src')).toBe('about:blank')
    // Keyboard, mouse look and gamepads reach the stream; this app's origin never does.
    expect(frame.getAttribute('sandbox')).toContain('allow-pointer-lock')
    expect(frame.getAttribute('sandbox')).toContain('allow-scripts')
    expect(frame.getAttribute('allow')).toContain('gamepad')
    expect(frame.getAttribute('allow')).toContain('fullscreen')
    expect(screen.getByText('Streaming')).toBeTruthy()
    expect(screen.getByText('LAMBDA · 1× A10 (24 GB PCIe) · us-west-1')).toBeTruthy()
    expect(gpu.calls).toContain('desktop ubuntu@astra-ue.gpu.example 8080 rented')
    // One route only: nothing to choose between.
    expect(screen.queryByRole('group', { name: 'Connect through' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Open in browser' }))
    expect(opened).toEqual(['about:blank'])

    // Reloading asks again over the same tunnel; leaving the viewer closes it.
    await user.click(screen.getByRole('button', { name: 'Reload the desktop' }))
    await waitFor(() =>
      expect(gpu.calls.filter((c) => c.startsWith('desktop ubuntu@astra-ue'))).toHaveLength(2),
    )
    expect(gpu.calls.some((c) => c.startsWith('close desktop'))).toBe(false)
    await user.click(within(screen.getByRole('main')).getByRole('link', { name: 'GPU compute' }))
    await screen.findByRole('list', { name: 'Your machines' })
    await waitFor(() => expect(gpu.calls).toContain(`close desktop ubuntu@astra-ue.gpu.example|8080`))
    expect(gpu.desktops.size).toBe(0)
    expect(id).toBeTruthy()
  })

  it('says so when the desktop does not answer yet, and tries again', async () => {
    const { gpu, id } = await running('slow-box')
    mount(`/gpu/desktop?provider=lambda&id=${id}`, { gpu })
    const user = userEvent.setup()
    expect(await screen.findByText('Desktop not answering')).toBeTruthy()
    expect(screen.getByText(/nothing answers on port 8080 yet/)).toBeTruthy()
    expect(screen.queryByTitle('Desktop of slow-box')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(gpu.calls.filter((c) => c.startsWith('desktop '))).toHaveLength(2))
  })

  it('shows why the machine could not be reached', async () => {
    const { gpu, id } = await running('fail-box')
    mount(`/gpu/desktop?provider=lambda&id=${id}`, { gpu })
    expect(await screen.findByText('Could not connect')).toBeTruthy()
    expect(screen.getByText(/Connection timed out/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('a machine that refuses your key says how to put the key on it', async () => {
    const { gpu, id } = await running('locked-box', 'glows')
    mount(`/gpu/desktop?provider=glows&id=${id}`, { gpu })
    expect(await screen.findByText('Could not connect')).toBeTruthy()
    expect(screen.getByText(/Permission denied \(publickey,password\)/)).toBeTruthy()
    expect(screen.getByText('ssh-copy-id root@locked-box.gpu.example')).toBeTruthy()
    expect(screen.getByText(/shows the machine's SSH password under Access/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('can use the address the provider publishes the desktop port at instead', async () => {
    const { gpu, id } = await running('astra-glows', 'glows', [8080, 6006])
    mount(`/gpu/desktop?provider=glows&id=${id}`, { gpu })
    const user = userEvent.setup()
    const route = await screen.findByRole('group', { name: 'Connect through' })
    expect(within(route).getByRole('button', { name: 'SSH tunnel' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    await screen.findByTitle('Desktop of astra-glows')
    await user.click(within(route).getByRole('button', { name: 'Provider address' }))
    const frame = screen.getByTitle('Desktop of astra-glows')
    expect(frame.getAttribute('src')).toBe('https://astra-glows-8080.access.example')
    expect(screen.getByText(/asks for its own login/)).toBeTruthy()
    // Switching away from the tunnel closes it.
    await waitFor(() => expect(gpu.calls).toContain('close desktop root@astra-glows.gpu.example|8080'))
  })

  it('a machine that is gone, or not running, has no desktop to show', async () => {
    const gpu = new MockGpuHost()
    mount('/gpu/desktop?provider=lambda&id=i-9999', { gpu })
    expect(await screen.findByText(/not among your machines/)).toBeTruthy()
    expect(screen.getByText('Not found')).toBeTruthy()
    expect(gpu.calls.some((c) => c.startsWith('desktop'))).toBe(false)

    const starting = new MockGpuHost()
    await starting.launch(
      basicGpuLaunch({ provider: 'lambda', offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'astra-up' }),
    )
    mount('/gpu', { gpu: starting })
    const list = await screen.findByRole('list', { name: 'Your machines' })
    const row = (await within(list).findByText('astra-up')).closest('li') as HTMLElement
    expect(within(row).getByText('Starting')).toBeTruthy()
    expect(within(row).queryByRole('link', { name: 'Desktop of astra-up' })).toBeNull()
  })

  it('the web app has no viewer: it needs the desktop app for the tunnel', async () => {
    mount('/gpu/desktop?provider=lambda&id=i-0001')
    expect(await screen.findByText(/runs in the desktop app/)).toBeTruthy()
  })
})
