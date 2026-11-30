import { describe, expect, it } from 'vitest'
import { MockSshHost, type SshStatus, sshNodeId, validDestination } from '../src/ssh'

describe('validDestination', () => {
  it.each(['host', 'me@host', 'me@host:2222', 'me@[::1]:22', ' me@build.example.com '])('accepts %s', (d) => {
    expect(validDestination(d)).toBe(true)
  })

  it.each(['-oProxyCommand=x', 'a b', 'host:0', 'host:70000', '$(x)', '', '   '])('rejects %j', (d) => {
    expect(validDestination(d)).toBe(false)
  })
})

describe('sshNodeId', () => {
  it('is stable, prefixed and differs per workspace', () => {
    const id = sshNodeId('build-box', 'ws-a')
    expect(id).toBe(sshNodeId('build-box', 'ws-a'))
    expect(id.startsWith('n-ssh-')).toBe(true)
    expect(id).toHaveLength(18)
    expect(sshNodeId('build-box', 'ws-b')).not.toBe(id)
    expect(sshNodeId('gpu-01', 'ws-a')).not.toBe(id)
  })
})

describe('MockSshHost', () => {
  it('connects through connecting and starting to connected', async () => {
    const ssh = new MockSshHost()
    const seen: SshStatus['state'][] = []
    const stop = ssh.subscribe((s) => seen.push(s.state))
    await ssh.connect('build-box')
    stop()
    expect(seen).toEqual(['connecting', 'starting', 'connected'])
    expect(await ssh.statuses()).toEqual([
      { alias: 'build-box', state: 'connected', detail: null, missing: null },
    ])
  })

  it('connects one host at a time when single', async () => {
    const ssh = new MockSshHost(true)
    await ssh.connect('build-box')
    await ssh.connect('gpu-01')
    expect((await ssh.statuses()).map((s) => s.alias)).toEqual(['gpu-01'])
  })

  it('connects several hosts when signed in to a sync server', async () => {
    const ssh = new MockSshHost(false)
    await ssh.connect('build-box')
    await ssh.connect('gpu-01')
    expect((await ssh.statuses()).map((s) => s.alias).sort()).toEqual(['build-box', 'gpu-01'])
  })

  it('reports a host without astrad, and one it cannot reach', async () => {
    const ssh = new MockSshHost(false)
    await ssh.connect('bare-1')
    await ssh.connect('down-1')
    const byAlias = Object.fromEntries((await ssh.statuses()).map((s) => [s.alias, s]))
    expect(byAlias['bare-1']).toMatchObject({ state: 'error', missing: { os: 'linux', arch: 'x86_64' } })
    expect(byAlias['down-1']).toMatchObject({ state: 'error', missing: null })
  })

  it('adds and removes saved hosts, and rejects bad destinations', async () => {
    const ssh = new MockSshHost()
    expect(await ssh.add('me@box:2222')).toMatchObject({ alias: 'me@box:2222', source: 'saved' })
    expect((await ssh.hosts()).map((h) => h.alias)).toEqual(['build-box', 'gpu-01', 'me@box:2222'])
    await ssh.remove('me@box:2222')
    expect((await ssh.hosts()).map((h) => h.alias)).toEqual(['build-box', 'gpu-01'])
    await expect(ssh.add('-oProxyCommand=x')).rejects.toThrow('Not an SSH destination')
  })
})
