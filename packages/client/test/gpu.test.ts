import { describe, expect, it } from 'vitest'
import {
  basicGpuLaunch,
  DEFAULT_GPU_FILTER,
  DESKTOP_PORT,
  filterGpuOffers,
  formatUsd,
  GPU_PROVIDERS,
  type GpuInstance,
  type GpuOffer,
  gpuBilling,
  gpuDesktopRoutes,
  gpuLaunchCents,
  gpuMaxUnits,
  gpuOfferRegions,
  gpuRegionPrice,
  gpuSettling,
  MockGpuHost,
  parseGpuEnv,
  parseGpuPorts,
  suggestGpuName,
  validEnvName,
  validGpuName,
  validImageLink,
} from '../src'

describe('cloud GPU names and prices', () => {
  it('accepts the names every provider accepts', () => {
    // The same vectors as `valid_name` in crates/astra-gpu.
    for (const ok of ['ab', 'astra-gpu', 'a1', 'train-01', `a${'b'.repeat(31)}`]) {
      expect(validGpuName(ok), ok).toBe(true)
    }
    for (const bad of ['', 'a', 'A1', '1a', '-a', 'a-', 'a_b', 'a b', 'a.b', `a${'b'.repeat(32)}`, 'a;b']) {
      expect(validGpuName(bad), bad).toBe(false)
    }
  })

  it('suggests a name from the repository', () => {
    expect(suggestGpuName('mindify-ai/Astra')).toBe('astra-astra')
    expect(suggestGpuName('me/My Robot_Arm.v2')).toBe('astra-my-robot-arm-v2')
    expect(suggestGpuName(null)).toBe('astra-gpu')
    expect(suggestGpuName('x/___')).toBe('astra-gpu')
    const long = suggestGpuName(`me/${'quadruped-locomotion-'.repeat(4)}`)
    expect(long.length).toBeLessThanOrEqual(32)
    expect(validGpuName(long)).toBe(true)
  })

  it('formats cents an hour', () => {
    expect(formatUsd(75)).toBe('$0.75')
    expect(formatUsd(2392)).toBe('$23.92')
    expect(formatUsd(100)).toBe('$1.00')
  })

  it('knows which machines cost money and which will change on their own', () => {
    expect(['starting', 'running', 'error'].every((s) => gpuBilling(s as 'running'))).toBe(true)
    expect(gpuBilling('stopping')).toBe(false)
    expect(gpuBilling('stopped')).toBe(false)
    expect(gpuSettling('starting') && gpuSettling('stopping')).toBe(true)
    expect(gpuSettling('running')).toBe(false)
  })
})

describe('MockGpuHost', () => {
  it('reports every provider, with only Lambda ready', async () => {
    const gpu = new MockGpuHost()
    const providers = await gpu.providers()
    expect(providers.map((p) => p.provider)).toEqual([...GPU_PROVIDERS])
    expect(providers.map((p) => p.state)).toEqual(['ready', 'needsCli', 'needsKey'])
    await expect(gpu.offers('glows')).rejects.toThrow('Glows.AI is not set up yet.')
  })

  it('saving a key makes a provider ready, and never records the key', async () => {
    const gpu = new MockGpuHost()
    await gpu.setKey('glows', 'secret-token')
    expect((await gpu.providers()).find((p) => p.provider === 'glows')?.state).toBe('ready')
    expect((await gpu.offers('glows')).length).toBeGreaterThan(0)
    await gpu.setKey('glows', '  ')
    expect((await gpu.providers()).find((p) => p.provider === 'glows')?.state).toBe('needsKey')
    expect(gpu.calls).toEqual(['key glows set', 'key glows cleared'])
    expect(JSON.stringify(gpu.calls)).not.toContain('secret-token')
  })

  it('a launched machine starts, runs with an SSH destination, and is gone after terminating', async () => {
    const gpu = new MockGpuHost()
    const launched = await gpu.launch(
      basicGpuLaunch({ provider: 'lambda', offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'astra-arm' }),
    )
    expect(launched).toMatchObject({ state: 'starting', destination: null, priceCentsPerHour: 75 })
    expect((await gpu.instances('lambda'))[0]?.state).toBe('starting')
    const running = (await gpu.instances('lambda'))[0]
    expect(running).toMatchObject({ state: 'running', destination: 'ubuntu@astra-arm.gpu.example' })

    await gpu.terminate('lambda', launched.id)
    expect((await gpu.instances('lambda'))[0]).toMatchObject({ state: 'stopping', destination: null })
    expect(await gpu.instances('lambda')).toEqual([])
  })

  it('refuses a bad name, an unknown type and a region with no capacity', async () => {
    const gpu = new MockGpuHost()
    const base = basicGpuLaunch({
      provider: 'lambda',
      offerId: 'gpu_1x_a10',
      region: 'us-west-1',
      name: 'ok-name',
    })
    await expect(gpu.launch({ ...base, name: 'Bad Name' })).rejects.toThrow('Not a machine name')
    await expect(gpu.launch({ ...base, offerId: 'nope' })).rejects.toThrow('Unknown machine type')
    await expect(gpu.launch({ ...base, offerId: 'gpu_8x_h100_sxm5' })).rejects.toThrow('Not enough capacity')
    await expect(gpu.terminate('lambda', 'i-9999')).rejects.toThrow('No such machine')
    expect(await gpu.instances('lambda')).toEqual([])
  })

  it('Glows.AI lists offers by kind and image, and adds and removes your own images', async () => {
    const gpu = new MockGpuHost(['glows'])
    const gpus = await gpu.offers('glows')
    expect(gpus.every((o) => o.kind === 'gpu')).toBe(true)
    expect((await gpu.offers('glows', { kind: 'cpu', source: null })).map((o) => o.gpuCount)).toEqual([0])
    expect(await gpu.images('lambda').catch((e: Error) => e.message)).toBe('Lambda is not set up yet.')

    const added = await gpu.addImage('glows', ' ghcr.io/me/train:cuda12 ')
    expect(added).toMatchObject({ kind: 'image', owned: true, name: 'train:cuda12' })
    const images = await gpu.images('glows')
    expect(images[0]?.id).toBe(added.id)
    expect(images.some((i) => i.kind === 'snapshot')).toBe(true)
    const onIt = await gpu.offers('glows', { kind: 'gpu', source: { kind: 'image', id: added.id } })
    expect(onIt[0]?.image).toBe('train:cuda12')
    await expect(gpu.addImage('glows', 'not a link')).rejects.toThrow('Not an image link')
    await expect(gpu.removeImage('glows', 'img-cuda128')).rejects.toThrow('Only an image you added')
    await gpu.removeImage('glows', added.id)
    expect((await gpu.images('glows')).some((i) => i.id === added.id)).toBe(false)
  })

  it('a Glows.AI launch takes units, extras, a runtime and startup options, and prices them', async () => {
    const gpu = new MockGpuHost(['glows'])
    const [offer] = await gpu.offers('glows')
    if (!offer) throw new Error('no offer')
    const request = {
      ...basicGpuLaunch({ provider: 'glows', offerId: offer.id, region: 'TW-04', name: 'astra-train' }),
      units: 2,
      extraId: '4:0:0',
      runtime: 'vm' as const,
      command: 'python train.py',
      env: [{ name: 'WANDB_MODE', value: 'offline' }],
      httpPorts: [8888],
    }
    const launched = await gpu.launch(request)
    // Two units at TW-04's $0.55, and $0.02 of extra CPUs.
    expect(launched).toMatchObject({ gpuCount: 2, priceCentsPerHour: 112 })
    expect(gpu.calls.at(-1)).toBe(
      `launch glows ${offer.id} TW-04 astra-train · units 2 · extra 4:0:0 · runtime vm · cmd "python train.py" · env WANDB_MODE · ports 8888`,
    )
    await expect(gpu.launch({ ...request, units: 3 })).rejects.toThrow('Only 2 units are free in TW-04.')
    await expect(gpu.launch({ ...request, extraId: '9:9:9' })).rejects.toThrow('Unknown extra resources')
  })
})

const offer = (o: Partial<GpuOffer>): GpuOffer => ({
  provider: 'glows',
  id: 'x',
  kind: 'gpu',
  gpu: 'GPU',
  gpuCount: 1,
  vcpus: 8,
  memoryGib: 32,
  storageGib: 100,
  priceCentsPerHour: 100,
  image: null,
  regions: [{ id: 'A', name: 'A', priceCentsPerHour: null, availableUnits: null }],
  runtimes: ['container'],
  maxUnits: 1,
  extras: [],
  ...o,
})

describe('choosing a machine', () => {
  it('checks variable names and image links like astra-gpu does', () => {
    // The same vectors as `env_names_and_image_links_match_the_client` in crates/astra-gpu.
    for (const ok of ['A', '_X', 'HF_HOME', 'cuda_visible_devices1']) expect(validEnvName(ok), ok).toBe(true)
    for (const bad of ['', '1A', 'A-B', 'A B', 'A=B']) expect(validEnvName(bad), bad).toBe(false)
    for (const ok of [
      'registry.example.com/team/runtime:cuda12.2',
      'pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime',
      'ghcr.io/org/img@sha256:abc123',
      'ubuntu',
    ])
      expect(validImageLink(ok), ok).toBe(true)
    for (const bad of ['', 'ab', 'has space:1', '-flag', 'https://registry/x', 'a;b', 'a\nb'])
      expect(validImageLink(bad), bad).toBe(false)
  })

  it('reads environment variables one per line', () => {
    expect(parseGpuEnv('# notes\nWANDB_MODE=offline\n\n HF_HOME = /data/hf \nEMPTY=')).toEqual({
      env: [
        { name: 'WANDB_MODE', value: 'offline' },
        { name: 'HF_HOME', value: '/data/hf' },
        { name: 'EMPTY', value: '' },
      ],
      error: null,
    })
    expect(parseGpuEnv('A=1\nnot a variable').error).toBe(
      'Line 2: write NAME=value, with a name of letters, digits and _.',
    )
    expect(parseGpuEnv('A=1;B=2').error).toBe('Line 1: a value cannot hold a semicolon.')
    expect(parseGpuEnv('A=1\nA=2').error).toBe('Line 2: A is set twice.')
    expect(parseGpuEnv(`A=${'x'.repeat(520)}`).error).toMatch(/more than 512 characters/)
  })

  it('reads ports to expose', () => {
    expect(parseGpuPorts('8888, 6006 8888')).toEqual({ ports: [8888, 6006], error: null })
    expect(parseGpuPorts('')).toEqual({ ports: [], error: null })
    expect(parseGpuPorts('22').error).toBe('SSH already has port 22.')
    expect(parseGpuPorts('80, http').error).toBe('Not a port: http')
    expect(parseGpuPorts('70000').error).toBe('Not a port: 70000')
    expect(parseGpuPorts('1 2 3 4 5 6 7 8 9').error).toBe('Expose at most 8 ports.')
  })

  it('prices a launch by region, units and extras', () => {
    const o = offer({
      priceCentsPerHour: 49,
      maxUnits: 8,
      regions: [
        { id: 'A', name: 'A', priceCentsPerHour: 49, availableUnits: 8 },
        { id: 'B', name: 'B', priceCentsPerHour: 55, availableUnits: 2 },
        { id: 'C', name: 'C', priceCentsPerHour: null, availableUnits: null },
      ],
      extras: [
        { id: 'e', vcpus: 4, memoryGib: 0, storageGib: 0, priceCentsPerHour: 2 },
        { id: 'free?', vcpus: 4, memoryGib: 0, storageGib: 0, priceCentsPerHour: null },
      ],
    })
    expect(gpuRegionPrice(o, 'B')).toBe(55)
    expect(gpuRegionPrice(o, 'C')).toBe(49)
    expect(gpuMaxUnits(o, 'A')).toBe(8)
    expect(gpuMaxUnits(o, 'B')).toBe(2)
    expect(gpuMaxUnits(o, 'C')).toBe(8)
    expect(gpuLaunchCents(o, { region: 'B', units: 2, extraId: 'e' })).toBe(112)
    expect(gpuLaunchCents(o, { region: 'A', units: 1, extraId: null })).toBe(49)
    expect(gpuLaunchCents(o, { region: 'A', units: 1, extraId: 'free?' })).toBeNull()
    expect(
      gpuLaunchCents(offer({ priceCentsPerHour: null }), { region: 'A', units: 1, extraId: null }),
    ).toBeNull()
  })

  it('filters and sorts the catalogue, sold-out machines last', () => {
    const a10 = offer({ id: 'a10', gpu: 'NVIDIA A10', priceCentsPerHour: 75, memoryGib: 30 })
    const h100 = offer({
      id: 'h100',
      gpu: 'NVIDIA H100',
      gpuCount: 8,
      priceCentsPerHour: 2000,
      memoryGib: 1800,
    })
    const gone = offer({ id: 'gone', gpu: 'NVIDIA B200', priceCentsPerHour: 10, regions: [] })
    const noPrice = offer({
      id: 'l4',
      gpu: 'NVIDIA L4',
      priceCentsPerHour: null,
      regions: [{ id: 'B', name: 'B', priceCentsPerHour: null, availableUnits: null }],
    })
    const all = [h100, gone, noPrice, a10]
    const ids = (f: Partial<typeof DEFAULT_GPU_FILTER>) =>
      filterGpuOffers(all, { ...DEFAULT_GPU_FILTER, ...f }).map((o) => o.id)
    expect(ids({})).toEqual(['a10', 'h100', 'l4', 'gone'])
    expect(ids({ sort: 'priceDesc' })).toEqual(['h100', 'a10', 'l4', 'gone'])
    expect(ids({ sort: 'gpus' })).toEqual(['h100', 'l4', 'a10', 'gone'])
    expect(ids({ sort: 'name' })).toEqual(['a10', 'h100', 'l4', 'gone'])
    expect(ids({ availableOnly: true })).toEqual(['a10', 'h100', 'l4'])
    expect(ids({ search: 'nvidia h1' })).toEqual(['h100'])
    expect(ids({ minGpus: 2 })).toEqual(['h100'])
    expect(ids({ minMemoryGib: 64 })).toEqual(['h100'])
    expect(ids({ region: 'B' })).toEqual(['l4'])
    expect(gpuOfferRegions(all).map((r) => r.id)).toEqual(['A', 'B'])
  })
})

describe('the desktop viewer', () => {
  const machine = (over: Partial<GpuInstance> = {}): GpuInstance => ({
    provider: 'glows',
    id: 'ins-1',
    name: 'astra-ue',
    state: 'running',
    gpu: 'NVIDIA GeForce RTX 4090',
    gpuCount: 1,
    region: 'TW-04',
    priceCentsPerHour: 49,
    destination: 'root@access.example.com:15692',
    detail: null,
    createdAt: null,
    web: [],
    ...over,
  })

  it('reaches a desktop over an SSH tunnel first, then at the published port', () => {
    expect(DESKTOP_PORT).toBe(8080)
    expect(gpuDesktopRoutes(machine())).toEqual([
      { kind: 'tunnel', destination: 'root@access.example.com:15692' },
    ])
    const published = machine({
      web: [
        { port: 6006, url: 'https://a.example/6006' },
        { port: 8080, url: 'https://a.example/8080' },
      ],
    })
    expect(gpuDesktopRoutes(published)).toEqual([
      { kind: 'tunnel', destination: 'root@access.example.com:15692' },
      { kind: 'web', url: 'https://a.example/8080' },
    ])
    expect(gpuDesktopRoutes(published, 6006)[1]).toEqual({ kind: 'web', url: 'https://a.example/6006' })
    expect(gpuDesktopRoutes(machine({ destination: null, web: published.web }))).toEqual([
      { kind: 'web', url: 'https://a.example/8080' },
    ])
    // Not running, or nothing to reach: no desktop. An address that is not a web page is never framed.
    expect(gpuDesktopRoutes(machine({ state: 'starting' }))).toEqual([])
    expect(gpuDesktopRoutes(machine({ destination: null }))).toEqual([])
    expect(
      gpuDesktopRoutes(machine({ destination: null, web: [{ port: 8080, url: 'javascript:alert(1)' }] })),
    ).toEqual([])
  })

  it('the mock publishes Glows.AI ports once a machine runs, and opens and closes forwards', async () => {
    const gpu = new MockGpuHost(['glows'])
    const m = await gpu.launch({
      ...basicGpuLaunch({
        provider: 'glows',
        offerId: 'gpu|cnR4NDA5MC0xZ3B1|NVIDIA GeForce RTX 4090',
        region: 'TW-04',
        name: 'astra-ue',
      }),
      httpPorts: [8080],
    })
    expect(m.web).toEqual([])
    await gpu.instances('glows')
    const [up] = await gpu.instances('glows')
    expect(up?.web).toEqual([{ port: 8080, url: 'https://astra-ue-8080.access.example' }])

    const view = await gpu.openDesktop({ destination: up?.destination ?? '', port: 8080, rented: true })
    expect(view).toEqual({
      id: 'root@astra-ue.gpu.example|8080',
      url: 'about:blank',
      localPort: 0,
      ready: true,
    })
    expect(gpu.desktops.has(view.id)).toBe(true)
    await gpu.closeDesktop(view.id)
    expect(gpu.desktops.size).toBe(0)
    await expect(gpu.openDesktop({ destination: 'fail@x', port: 8080, rented: false })).rejects.toThrow(
      /Connection timed out/,
    )
    expect(gpu.calls.slice(-3)).toEqual([
      'desktop root@astra-ue.gpu.example 8080 rented',
      'close desktop root@astra-ue.gpu.example|8080',
      'desktop fail@x 8080',
    ])
  })
})
