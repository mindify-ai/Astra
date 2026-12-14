import { basicGpuLaunch, demoSeed, MockClient, MockGpuHost, MockSshHost } from '@astra/client'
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
    await gpu.launch(
      basicGpuLaunch({ provider: 'lambda', offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'astra-arm' }),
    )
    await gpu.instances('lambda')
    const ssh = new MockSshHost()
    mount('/gpu', { gpu, ssh })
    const user = userEvent.setup()
    const row = await machineRow('astra-arm')
    expect(await within(row).findByText('Running')).toBeTruthy()
    await user.click(within(row).getByRole('button', { name: 'Attach astra-arm' }))
    expect(await within(row).findByText('Attached')).toBeTruthy()
    // Attach may install astrad: a rented machine starts without it.
    expect(ssh.calls).toEqual([
      'add ubuntu@astra-arm.gpu.example accept-new',
      'connect ubuntu@astra-arm.gpu.example install',
    ])
    expect(within(row).queryByRole('button', { name: 'Attach astra-arm' })).toBeNull()
    expect(within(row).getByRole('link', { name: 'ubuntu@astra-arm.gpu.example' })).toBeTruthy()
  })

  it('ATTACH installs astrad on a machine without it, saying so, and ends attached', async () => {
    const gpu = new MockGpuHost()
    await gpu.launch(
      basicGpuLaunch({ provider: 'lambda', offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'bare-box' }),
    )
    await gpu.instances('lambda')
    const ssh = new MockSshHost(true, undefined, undefined, 30)
    mount('/gpu', { gpu, ssh })
    const user = userEvent.setup()
    const row = await machineRow('bare-box')
    await user.click(await within(row).findByRole('button', { name: 'Attach bare-box' }))
    expect(await within(row).findByText('Installing astrad')).toBeTruthy()
    expect(within(row).getByText(/takes about\s+ten minutes the first time/)).toBeTruthy()
    expect(await within(row).findByText('Attached')).toBeTruthy()
    expect(within(row).queryByText(/is not installed/)).toBeNull()
  })

  it('a machine that refuses your key says how to put the key on it, with the provider docs', async () => {
    const gpu = new MockGpuHost(['glows'])
    await gpu.launch(
      basicGpuLaunch({
        provider: 'glows',
        offerId: 'gpu|cnR4NDA5MC0xZ3B1|NVIDIA GeForce RTX 4090',
        region: 'TW-04',
        name: 'locked-box',
      }),
    )
    await gpu.instances('glows')
    const opened: string[] = []
    mount('/gpu', { gpu, ssh: new MockSshHost(), openUrl: (url) => opened.push(url) })
    const user = userEvent.setup()
    const row = await machineRow('locked-box')
    await user.click(await within(row).findByRole('button', { name: 'Attach locked-box' }))
    expect(await within(row).findByText(/Permission denied \(publickey,password\)/)).toBeTruthy()
    expect(within(row).getByText('ssh-copy-id root@locked-box.gpu.example')).toBeTruthy()
    expect(within(row).getByText(/shows the machine's SSH password under Access/)).toBeTruthy()
    await user.click(
      within(row).getByRole('button', { name: 'Open the Glows.AI guide to reaching a machine' }),
    )
    expect(opened).toEqual(['https://docs.glows.ai/docs/my-instance'])
    expect(within(row).getByRole('button', { name: 'Attach locked-box' }).textContent).toBe('Retry attach')
  })

  it('a computer with no SSH key is told before renting, and CREATE SSH KEY makes one', async () => {
    const gpu = new MockGpuHost()
    gpu.key = null
    mount('/gpu', { gpu })
    const user = userEvent.setup()
    const notice = (await screen.findByRole('heading', { name: 'SSH key needed' })).closest(
      'section',
    ) as HTMLElement
    expect(within(notice).getByText(/Create one before you rent/)).toBeTruthy()
    await user.click(within(notice).getByRole('button', { name: 'Create SSH key' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'SSH key needed' })).toBeNull())
    expect(gpu.calls).toContain('create ssh key')
  })

  it('a computer that has an SSH key sees no notice about one', async () => {
    mount('/gpu', { gpu: new MockGpuHost() })
    await providerRow('Lambda')
    expect(screen.queryByRole('heading', { name: 'SSH key needed' })).toBeNull()
  })

  it('Glows.AI links its own guide to renting a machine while it is being set up', async () => {
    const opened: string[] = []
    mount('/gpu', { gpu: new MockGpuHost(), openUrl: (url) => opened.push(url) })
    const glows = await providerRow('Glows.AI')
    const user = userEvent.setup()
    await user.click(
      within(glows).getByRole('button', { name: 'Open the Glows.AI guide to renting a machine' }),
    )
    expect(opened).toEqual(['https://docs.glows.ai/docs/create-new'])
    expect(within(await providerRow('Lambda')).queryByRole('button', { name: /guide to renting/ })).toBeNull()
  })

  it('TERMINATE needs a second click, forgets the SSH host, and the machine goes away', async () => {
    const gpu = new MockGpuHost()
    const m = await gpu.launch(
      basicGpuLaunch({
        provider: 'lambda',
        offerId: 'gpu_1x_a10',
        region: 'us-west-1',
        name: 'astra-arm',
      }),
    )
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
    await gpu.launch(
      basicGpuLaunch({ provider: 'lambda', offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'astra-arm' }),
    )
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

const offerRow = async (list: string, label: string) => {
  const offers = await screen.findByRole('list', { name: list })
  return (await within(offers).findByText(label)).closest('li') as HTMLElement
}

describe('GPU compute: choosing a machine in detail (Glows.AI)', () => {
  it('compares machines by region and price, and filters and switches the kind', async () => {
    mount('/gpu', { gpu: new MockGpuHost(['glows']) })
    const user = userEvent.setup()
    const list = 'Glows.AI machines to rent'
    const rtx = await offerRow(list, '1× NVIDIA GeForce RTX 4090')
    expect(within(rtx).getByText('From')).toBeTruthy()
    expect(within(rtx).getByText('$0.49 / HR')).toBeTruthy()
    expect(within(rtx).getByText('2 REGIONS · 10 FREE')).toBeTruthy()
    expect(within(rtx).getByText('CONTAINER / VM · UP TO 8 UNITS · EXTRAS')).toBeTruthy()
    expect(screen.getByText('3 OF 3 MACHINES · 2 AVAILABLE NOW · FROM $0.49 / HR')).toBeTruthy()

    // Sold out goes last, and can be hidden.
    const rows = within(screen.getByRole('list', { name: list })).getAllByRole('listitem')
    expect(rows.at(-1)?.textContent).toContain('H100')
    await user.click(screen.getByLabelText('Available now only'))
    expect(within(screen.getByRole('list', { name: list })).queryByText(/H100/)).toBeNull()

    await user.type(screen.getByRole('searchbox', { name: 'Search models' }), 'l40')
    expect(within(screen.getByRole('list', { name: list })).getAllByRole('listitem')).toHaveLength(1)
    await user.clear(screen.getByRole('searchbox', { name: 'Search models' }))

    // A region filter shows that region's price.
    await user.selectOptions(screen.getByRole('combobox', { name: 'Region' }), 'TW-04')
    expect(within(await offerRow(list, '1× NVIDIA GeForce RTX 4090')).getByText('$0.55 / HR')).toBeTruthy()

    const kinds = screen.getByRole('group', { name: 'Machine kind' })
    await user.click(within(kinds).getByRole('button', { name: 'NPU' }))
    expect(await offerRow(list, '1× Ascend 910B')).toBeTruthy()
    await user.click(within(kinds).getByRole('button', { name: 'CPU only' }))
    const cpu = await offerRow(list, 'Intel Xeon Platinum 8352V')
    expect(within(cpu).getByText('$0.09 / HR')).toBeTruthy()
  })

  it('configures units, region, extras, runtime and startup, prices it, and rents exactly that', async () => {
    const gpu = new MockGpuHost(['glows'])
    mount('/gpu', { gpu })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Rent 1× NVIDIA GeForce RTX 4090' }))
    const form = screen.getByRole('form', { name: 'Rent 1× NVIDIA GeForce RTX 4090' })
    const cost = within(form).getByRole('region', { name: 'Cost' })
    expect(within(cost).getAllByText('$0.49 / HR')).toHaveLength(2)

    await user.click(within(form).getByRole('radio', { name: /TW-04/ }))
    expect(within(form).getByText('UP TO 2 IN TW-04')).toBeTruthy()
    await user.click(within(form).getByRole('button', { name: 'More units' }))
    expect((within(form).getByRole('button', { name: 'More units' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(within(form).getByRole('heading', { name: '2× NVIDIA GeForce RTX 4090' })).toBeTruthy()
    await user.click(within(form).getByRole('radio', { name: /\+4 VCPU/ }))
    await user.click(within(form).getByRole('radio', { name: /Virtual machine/ }))
    expect(within(cost).getByText('$1.12 / HR')).toBeTruthy()
    expect(within(cost).getByText('≈ $26.88 A DAY')).toBeTruthy()
    expect(within(form).getByText(/costs \$1\.12 an hour/)).toBeTruthy()

    await user.click(within(form).getByText('Startup and ports'))
    await user.type(within(form).getByLabelText(/Start command/), 'jupyter lab --port 8888')
    const env = within(form).getByLabelText(/Environment variables/)
    await user.type(env, 'not a variable')
    expect(within(form).getByText(/Line 1: write NAME=value/)).toBeTruthy()
    await user.click(within(form).getByRole('button', { name: 'Start renting' }))
    expect(await within(form).findByText('Fix the startup options above first.')).toBeTruthy()
    expect(gpu.calls).toEqual([])
    await user.clear(env)
    await user.type(env, 'WANDB_MODE=offline')
    await user.type(within(form).getByLabelText('HTTP ports to expose'), '8888, 6006')
    const name = within(form).getByLabelText('Machine name')
    await user.clear(name)
    await user.type(name, 'astra-train')
    await user.click(within(form).getByRole('button', { name: 'Start renting' }))

    const row = await machineRow('astra-train')
    expect(within(row).getByText('GLOWS.AI · 2× NVIDIA GeForce RTX 4090 · TW-04')).toBeTruthy()
    expect(gpu.calls).toEqual([
      'launch glows gpu|cnR4NDA5MC0xZ3B1|NVIDIA GeForce RTX 4090 TW-04 astra-train · units 2 · extra 4:0:0 · runtime vm · cmd "jupyter lab --port 8888" · env WANDB_MODE · ports 8888,6006',
    ])
  })

  it('boots an image you add by its registry link, or a snapshot, and removes your image', async () => {
    const gpu = new MockGpuHost(['glows'])
    mount('/gpu', { gpu })
    const user = userEvent.setup()
    expect(await screen.findByText('Ubuntu 22.04 CUDA 12.8')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Change image' }))
    const images = await screen.findByRole('list', { name: 'Images to boot' })
    expect(within(images).getByText('PyTorch 2.5 CUDA 12.4')).toBeTruthy()

    const add = screen.getByRole('form', { name: 'Add an image' })
    await user.type(within(add).getByLabelText(/registry link/), 'https://ghcr.io/me/train')
    await user.click(within(add).getByRole('button', { name: 'Add image' }))
    expect(await screen.findByText(/no spaces or https:\/\//)).toBeTruthy()
    await user.clear(within(add).getByLabelText(/registry link/))
    await user.type(within(add).getByLabelText(/registry link/), 'ghcr.io/me/train:cuda12')
    await user.click(within(add).getByRole('button', { name: 'Add image' }))
    expect(await screen.findByText('IMAGE · img-0001')).toBeTruthy()
    const yours = screen.getByRole('list', { name: 'Images to boot' })
    expect(within(yours).getByText('Yours')).toBeTruthy()
    expect((within(yours).getByRole('radio', { name: /train:cuda12/ }) as HTMLInputElement).checked).toBe(
      true,
    )

    await user.click(await screen.findByRole('button', { name: 'Rent 1× NVIDIA GeForce RTX 4090' }))
    await user.click(screen.getByRole('button', { name: 'Start renting' }))
    const machines = await screen.findByRole('list', { name: 'Your machines' })
    expect(await within(machines).findByText('Starting')).toBeTruthy()
    expect(gpu.calls.at(-1)).toContain('· from image img-0001')

    await user.click(within(yours).getByRole('button', { name: 'Remove train:cuda12' }))
    await user.click(within(yours).getByRole('button', { name: 'Remove it' }))
    expect(await screen.findByText('DEFAULT')).toBeTruthy()
    expect(gpu.calls).toContain('remove image glows img-0001')

    await user.click(
      within(screen.getByRole('group', { name: 'Which images' })).getByRole('button', { name: 'Snapshots' }),
    )
    await user.click(screen.getByRole('radio', { name: /snap-7f3k2/ }))
    expect(await screen.findByText('SNAPSHOT · snap-7f3k2')).toBeTruthy()
    expect(screen.getByText(/the snapshot boots with its disk as it was saved/)).toBeTruthy()
  })

  it('fixed machines show no image, units, extras or startup options', async () => {
    mount('/gpu', { gpu: new MockGpuHost() })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Rent 1× A10 (24 GB PCIe)' }))
    const form = screen.getByRole('form', { name: 'Rent 1× A10 (24 GB PCIe)' })
    expect(screen.queryByRole('button', { name: 'Change image' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Machine kind' })).toBeNull()
    expect(within(form).queryByRole('button', { name: 'More units' })).toBeNull()
    expect(within(form).queryByText('Extra resources')).toBeNull()
    expect(within(form).queryByText('Startup and ports')).toBeNull()
    expect(within(form).getAllByRole('radio')).toHaveLength(2)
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
