import { demoSeed, MockClient, MockGpuHost, MockSshHost } from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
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

const providerRow = async (name: string) => {
  const list = await screen.findByRole('list', { name: 'GPU providers' })
  return (await within(list).findByText(name)).closest('li') as HTMLElement
}
const machineRow = async (name: string) => {
  const list = await screen.findByRole('list', { name: 'Your machines' })
  return (await within(list).findByText(name)).closest('li') as HTMLElement
}

describe('GPU compute (desktop app)', () => {
  it('lists the three providers with what each still needs', async () => {
    mount('/gpu', { gpu: new MockGpuHost() })
    expect(await screen.findByRole('heading', { name: 'Rent a GPU and train on it' })).toBeTruthy()
    expect(within(await providerRow('Lambda')).getByText('Ready')).toBeTruthy()
    const gcp = await providerRow('Google Cloud')
    expect(within(gcp).getByText('Needs gcloud')).toBeTruthy()
    expect(within(gcp).getByText(/gcloud is not installed on this machine\./)).toBeTruthy()
    expect(within(gcp).queryByLabelText(/key|token/i)).toBeNull()
    const glows = await providerRow('Glows.AI')
    expect(within(glows).getByText('No key')).toBeTruthy()
    expect(within(glows).getByLabelText('Glows.AI SDK token')).toBeTruthy()
  })

  it('shows what the ready provider rents, with prices and sold-out machines', async () => {
    mount('/gpu', { gpu: new MockGpuHost() })
    const offers = await screen.findByRole('list', { name: 'Lambda machines to rent' })
    const a10 = (await within(offers).findByText('1× A10 (24 GB PCIe)')).closest('li') as HTMLElement
    expect(within(a10).getByText('$0.75 / HR')).toBeTruthy()
    expect(within(a10).getByText('30 VCPU · 200 GB RAM · 1400 GB DISK')).toBeTruthy()
    const big = within(offers).getByText('8× H100 (80 GB SXM5)').closest('li') as HTMLElement
    expect(within(big).getByText('No capacity now')).toBeTruthy()
    expect((within(big).getByRole('button', { name: /Rent 8×/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('saving a key makes the provider ready; the key is a password field and is never shown', async () => {
    const gpu = new MockGpuHost()
    mount('/gpu', { gpu })
    const user = userEvent.setup()
    const glows = await providerRow('Glows.AI')
    const field = within(glows).getByLabelText('Glows.AI SDK token') as HTMLInputElement
    expect(field.type).toBe('password')
    await user.type(field, 'sdk-secret')
    await user.click(within(glows).getByRole('button', { name: 'Save key' }))
    expect(await within(await providerRow('Glows.AI')).findByText('Ready')).toBeTruthy()
    expect(gpu.calls).toEqual(['key glows set'])
    expect(document.body.textContent).not.toContain('sdk-secret')

    await user.click(
      within(await providerRow('Glows.AI')).getByRole('button', { name: 'Show Glows.AI machines' }),
    )
    expect(await screen.findByRole('list', { name: 'Glows.AI machines to rent' })).toBeTruthy()
    await user.click(
      within(await providerRow('Glows.AI')).getByRole('button', { name: 'Forget the Glows.AI key' }),
    )
    expect(await within(await providerRow('Glows.AI')).findByText('No key')).toBeTruthy()
  })

  it('renting asks for a name and states the price before anything is billed', async () => {
    const gpu = new MockGpuHost()
    mount('/gpu', { gpu })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Rent 1× A10 (24 GB PCIe)' }))
    const form = screen.getByRole('form', { name: 'Rent 1× A10 (24 GB PCIe)' })
    expect(within(form).getByText(/costs \$0\.75 an hour from the moment it starts/)).toBeTruthy()
    expect(gpu.calls).toEqual([])

    const name = within(form).getByLabelText('Machine name') as HTMLInputElement
    await user.clear(name)
    await user.type(name, 'Bad Name')
    await user.click(within(form).getByRole('button', { name: 'Start renting' }))
    expect(await within(form).findByText(/lowercase letters, digits and hyphens/)).toBeTruthy()
    expect(gpu.calls).toEqual([])

    await user.clear(name)
    await user.type(name, 'astra-arm')
    await user.click(within(form).getByRole('button', { name: 'Start renting' }))
    const row = await machineRow('astra-arm')
    expect(within(row).getByText('Starting')).toBeTruthy()
    expect(within(row).getByText('LAMBDA · 1× A10 (24 GB PCIe) · us-west-1')).toBeTruthy()
    expect(gpu.calls).toEqual(['launch lambda gpu_1x_a10 us-west-1 astra-arm'])
    expect(screen.getByText('$0.75 / HR IN TOTAL')).toBeTruthy()
    expect(screen.queryByRole('form', { name: 'Rent 1× A10 (24 GB PCIe)' })).toBeNull()
  })

  it('a running machine attaches over SSH, trusting its new host key, and shows where agents run', async () => {
    const gpu = new MockGpuHost()
    await gpu.launch({ provider: 'lambda', offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'astra-arm' })
    await gpu.instances('lambda')
    const ssh = new MockSshHost()
    mount('/gpu', { gpu, ssh })
    const user = userEvent.setup()
    const row = await machineRow('astra-arm')
    expect(await within(row).findByText('Running')).toBeTruthy()
    await user.click(within(row).getByRole('button', { name: 'Attach astra-arm' }))
    expect(await within(row).findByText('Attached')).toBeTruthy()
    expect(ssh.calls).toEqual([
      'add ubuntu@astra-arm.gpu.example accept-new',
      'connect ubuntu@astra-arm.gpu.example',
    ])
    expect(within(row).queryByRole('button', { name: 'Attach astra-arm' })).toBeNull()
    expect(within(row).getByRole('link', { name: 'ubuntu@astra-arm.gpu.example' })).toBeTruthy()
  })

  it('TERMINATE needs a second click, forgets the SSH host, and the machine goes away', async () => {
    const gpu = new MockGpuHost()
    const m = await gpu.launch({
      provider: 'lambda',
      offerId: 'gpu_1x_a10',
      region: 'us-west-1',
      name: 'astra-arm',
    })
    await gpu.instances('lambda')
    const ssh = new MockSshHost()
    render(
      <AstraApp
        client={new MockClient({ seed: demoSeed, latency: 0 })}
        platform="mac"
        history={{ memory: '/gpu' }}
        host={{ gpu, ssh }}
      />,
    )
    const user = userEvent.setup()
    const row = await machineRow('astra-arm')
    await user.click(await within(row).findByRole('button', { name: 'Attach astra-arm' }))
    await within(row).findByText('Attached')

    await user.click(within(row).getByRole('button', { name: 'Terminate astra-arm' }))
    const confirm = within(row).getByRole('group', { name: 'Terminate astra-arm' })
    expect(within(confirm).getByText(/Its disk is deleted/)).toBeTruthy()
    expect(gpu.calls.some((c) => c.startsWith('terminate'))).toBe(false)
    await user.click(within(confirm).getByRole('button', { name: 'Keep it' }))
    expect(within(row).queryByRole('group', { name: 'Terminate astra-arm' })).toBeNull()

    await user.click(within(row).getByRole('button', { name: 'Terminate astra-arm' }))
    await user.click(within(row).getByRole('button', { name: 'Terminate it' }))
    expect(await within(row).findByText('Terminating')).toBeTruthy()
    expect(gpu.calls).toContain(`terminate lambda ${m.id}`)
    expect(ssh.calls).toContain('remove ubuntu@astra-arm.gpu.example')
    expect(within(row).queryByRole('button', { name: 'Terminate astra-arm' })).toBeNull()
  })

  it('keeps asking about a machine that is starting until it runs', async () => {
    const gpu = new MockGpuHost()
    await gpu.launch({ provider: 'lambda', offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'astra-arm' })
    mount('/gpu', { gpu, ssh: new MockSshHost() })
    const row = await machineRow('astra-arm')
    expect(within(row).getByText('Starting')).toBeTruthy()
    expect(within(row).queryByRole('button', { name: 'Attach astra-arm' })).toBeNull()
    await waitFor(() => expect(within(row).getByText('Running')).toBeTruthy(), { timeout: 8000 })
    expect(within(row).getByRole('button', { name: 'Attach astra-arm' })).toBeTruthy()
  }, 10_000)

  it('a provider error is shown where it happened', async () => {
    const gpu = new MockGpuHost()
    mount('/gpu', { gpu })
    const user = userEvent.setup()
    await screen.findByRole('list', { name: 'Lambda machines to rent' })
    // The key is forgotten behind the screen's back: the next call fails.
    await gpu.setKey('lambda', '')
    await user.click(screen.getByRole('button', { name: 'Rent 1× A10 (24 GB PCIe)' }))
    await user.click(screen.getByRole('button', { name: 'Start renting' }))
    expect(await screen.findByText('Lambda is not set up yet.')).toBeTruthy()
  })
})

describe('GPU compute elsewhere', () => {
  it('the web app rents nothing and shows the runner nodes', async () => {
    mount('/gpu')
    expect(await screen.findByText(/GPU machines are rented from the desktop app/)).toBeTruthy()
    expect(screen.getByRole('list', { name: 'Runner nodes' })).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'GPU providers' })).toBeNull()
  })

  it('a phone shows the runner nodes', async () => {
    mount('/gpu', {}, 'ios')
    expect(await screen.findByRole('heading', { name: 'GPU compute' })).toBeTruthy()
    expect(screen.getByRole('list', { name: 'Runner nodes' })).toBeTruthy()
  })

  it('is in the command palette and the app menu', async () => {
    mount('/')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Command palette' }))
    await user.keyboard('lambda')
    await user.click(await screen.findByRole('option', { name: /GPU compute/ }))
    expect(await screen.findByRole('heading', { name: 'Rent a GPU and train on it' })).toBeTruthy()
  })
})
