import { describe, expect, it } from 'vitest'
import {
  formatUsd,
  GPU_PROVIDERS,
  gpuBilling,
  gpuSettling,
  MockGpuHost,
  suggestGpuName,
  validGpuName,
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
    const launched = await gpu.launch({
      provider: 'lambda',
      offerId: 'gpu_1x_a10',
      region: 'us-west-1',
      name: 'astra-arm',
    })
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
    const base = { provider: 'lambda' as const, offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'ok-name' }
    await expect(gpu.launch({ ...base, name: 'Bad Name' })).rejects.toThrow('Not a machine name')
    await expect(gpu.launch({ ...base, offerId: 'nope' })).rejects.toThrow('Unknown machine type')
    await expect(gpu.launch({ ...base, offerId: 'gpu_8x_h100_sxm5' })).rejects.toThrow('Not enough capacity')
    await expect(gpu.terminate('lambda', 'i-9999')).rejects.toThrow('No such machine')
    expect(await gpu.instances('lambda')).toEqual([])
  })
})
