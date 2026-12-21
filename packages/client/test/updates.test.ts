import { describe, expect, it, vi } from 'vitest'
import { explainUpdateError, MockUpdates, toUpdateError, UpdateError, webUpdates } from '../src'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('webUpdates: a new deploy of the web app', () => {
  it('is up to date while the deployed entry script is its own', async () => {
    const fetch = vi.fn(async () => json({ version: '0.6.0', entry: '/assets/index-aaa.js' }))
    const host = webUpdates({ entry: '/assets/index-aaa.js', version: '0.6.0', fetch })
    expect(host.kind).toBe('reload')
    expect(await host.check()).toBeNull()
  })

  it('offers the new deploy, and asks past every cache', async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      json({ version: '0.6.1', entry: '/assets/index-bbb.js' }),
    )
    const host = webUpdates({ entry: '/assets/index-aaa.js', version: '0.6.0', fetch })
    expect(await host.check()).toEqual({ version: '0.6.1', currentVersion: '0.6.0', notes: null, date: null })
    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toMatch(/^\/version\.json\?t=\d+$/)
    expect(init).toEqual({ cache: 'no-store' })
  })

  it('keeps its own version when a deploy changed the code but not the number', async () => {
    const fetch = vi.fn(async () => json({ version: '', entry: '/assets/index-ccc.js' }))
    const host = webUpdates({ entry: '/assets/index-aaa.js', version: '0.6.0', fetch })
    expect((await host.check())?.version).toBe('0.6.0')
  })

  it('says the server could not be reached', async () => {
    const down = webUpdates({
      entry: '/a.js',
      version: '0.6.0',
      fetch: vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    })
    await expect(down.check()).rejects.toMatchObject({ code: 'network' })
    const broken = webUpdates({ entry: '/a.js', version: '0.6.0', fetch: vi.fn(async () => json({}, 503)) })
    await expect(broken.check()).rejects.toMatchObject({ code: 'network' })
  })

  it('ignores an answer that is not a build', async () => {
    const host = webUpdates({
      entry: '/a.js',
      version: '0.6.0',
      fetch: vi.fn(async () => json({ hello: 1 })),
    })
    expect(await host.check()).toBeNull()
  })

  it('reloads the page to update', async () => {
    const reload = vi.fn()
    const progress = vi.fn()
    await webUpdates({ entry: '/a.js', version: '0.6.0', reload }).install(progress)
    expect(progress).toHaveBeenCalledWith({ type: 'restarting' })
    expect(reload).toHaveBeenCalledOnce()
  })
})

describe('update errors', () => {
  it('reads the shell’s codes, with or without its words after them', () => {
    expect(toUpdateError('notConfigured').code).toBe('notConfigured')
    expect(toUpdateError('signature: the signature does not match').code).toBe('signature')
    expect(toUpdateError(new Error('network: timed out')).code).toBe('network')
    expect(toUpdateError('something else broke').code).toBe('failed')
    const e = new UpdateError('busy')
    expect(toUpdateError(e)).toBe(e)
  })

  it('explains each one in a sentence', () => {
    expect(explainUpdateError('signature: x')).toMatch(/wasn’t signed by Astra/)
    expect(explainUpdateError('permission')).toMatch(/couldn’t replace itself/)
    expect(explainUpdateError('nonsense')).toMatch(/didn’t install/)
  })
})

describe('MockUpdates', () => {
  it('reports progress and refuses to install nothing', async () => {
    const none = new MockUpdates()
    expect(await none.check()).toBeNull()
    await expect(none.install()).rejects.toMatchObject({ code: 'noUpdate' })
    const some = new MockUpdates({ version: '0.7.0', currentVersion: '0.6.0', notes: null, date: null })
    const seen: string[] = []
    await some.install((p) => seen.push(p.type))
    expect(seen).toEqual(['downloading', 'downloading', 'installing', 'restarting'])
  })
})
