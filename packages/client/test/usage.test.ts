import { describe, expect, it, vi } from 'vitest'
import { explainUsageError, RelayUsage, UsageError } from '../src'

const answer = (status: number, body: unknown) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }))
const usage = (f: typeof fetch) => new RelayUsage('https://sync.example.com', 't', f)

describe('RelayUsage', () => {
  it('asks for a range with the session', async () => {
    const f = answer(200, { people: 4 })
    expect((await usage(f).report(7)).people).toBe(4)
    const [url, init] = f.mock.calls[0] ?? []
    expect(String(url)).toBe('https://sync.example.com/v1/admin/usage?days=7')
    expect(init?.headers).toEqual({ authorization: 'Bearer t' })
  })

  it('rejects with why', async () => {
    const code = (f: typeof fetch) =>
      usage(f)
        .report(30)
        .then(
          () => null,
          (e: UsageError) => e.code,
        )
    expect(await code(answer(403, { error: 'forbidden' }))).toBe('forbidden')
    expect(await code(answer(503, { error: 'noDatabase' }))).toBe('noDatabase')
    expect(await code(answer(500, { error: 'internal' }))).toBe('server')
    expect(await code(() => Promise.reject(new TypeError('offline')))).toBe('network')
    expect(explainUsageError(new UsageError('forbidden'))).toMatch(/admins/)
  })

  it('knows an admin only when the relay says so', async () => {
    expect(await usage(answer(200, { admin: true })).allowed()).toBe(true)
    expect(await usage(answer(200, { person: {} })).allowed()).toBe(false)
    expect(await usage(answer(401, { error: 'unauthorized' })).allowed()).toBe(false)
    expect(await usage(() => Promise.reject(new TypeError('offline'))).allowed()).toBe(false)
  })
})
