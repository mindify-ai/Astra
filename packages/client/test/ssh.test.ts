import { describe, expect, it } from 'vitest'
import {
  ASTRAD_SOURCE,
  astradInstallCommand,
  codespaceAlias,
  codespaceName,
  hostRepository,
  MockSshHost,
  parsePort,
  type SshStatus,
  sshDenied,
  sshKeyCopyCommand,
  sshNodeId,
  validCodespaceName,
  validDestination,
} from '../src/ssh'

describe('validDestination', () => {
  it.each(['host', 'me@host', 'me@host:2222', 'me@[::1]:22', ' me@build.example.com '])('accepts %s', (d) => {
    expect(validDestination(d)).toBe(true)
  })

  it.each(['-oProxyCommand=x', 'a b', 'host:0', 'host:70000', '$(x)', '', '   '])('rejects %j', (d) => {
    expect(validDestination(d)).toBe(false)
  })
})

describe('hostRepository', () => {
  it('describes a folder on a host, with an id stable for the host and folder', () => {
    const repo = hostRepository('build-box', '/home/dev/app/', 'main')
    expect(repo).toMatchObject({
      kind: 'repository',
      name: 'app on build-box',
      source: 'local',
      defaultBranch: 'main',
      path: '/home/dev/app/',
      remoteUrl: null,
    })
    expect(repo.id).toMatch(/^r-host-[0-9a-f]{12}$/)
    expect(hostRepository('build-box', '/home/dev/app/', 'develop').id).toBe(repo.id)
    expect(hostRepository('gpu-01', '/home/dev/app/', 'main').id).not.toBe(repo.id)
    expect(hostRepository('build-box', '/home/dev/other', 'main').id).not.toBe(repo.id)
  })

  it('names a codespace’s folder by the codespace', () => {
    expect(hostRepository(codespaceAlias('fuzzy-train'), '/workspaces/astra', 'main').name).toBe(
      'astra on fuzzy-train',
    )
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

  it('installs astrad on a host without it when asked, then connects', async () => {
    const ssh = new MockSshHost(false)
    const seen: string[] = []
    ssh.subscribe((s) => seen.push(s.detail ? `${s.state}: ${s.detail}` : s.state))
    await ssh.connect('bare-1', { install: true })
    expect(seen).toEqual([
      'connecting',
      'starting',
      'installing',
      'installing: Compiling astrad v0.2.8',
      'starting',
      'connected',
    ])
    // It stays installed: the next plain connect goes straight through.
    await ssh.disconnect('bare-1', false)
    await ssh.connect('bare-1')
    expect((await ssh.statuses())[0]).toMatchObject({ alias: 'bare-1', state: 'connected' })
    expect(ssh.calls).toEqual(['connect bare-1 install', 'disconnect bare-1', 'connect bare-1'])
  })

  it('reports a host that refuses your key, and says how to put the key on it', async () => {
    const ssh = new MockSshHost(false)
    await ssh.connect('glows@locked-1:24324')
    const [status] = await ssh.statuses()
    expect(status).toMatchObject({ state: 'error', missing: null })
    expect(sshDenied(status?.detail)).toBe(true)
    expect(sshDenied('ssh: Could not resolve hostname x')).toBe(false)
    expect(sshDenied(null)).toBe(false)

    expect(sshKeyCopyCommand('glows@tw-07.access.example:24324')).toBe(
      'ssh-copy-id -p 24324 glows@tw-07.access.example',
    )
    expect(sshKeyCopyCommand(' me@box ')).toBe('ssh-copy-id me@box')
    expect(sshKeyCopyCommand('build-box')).toBe('ssh-copy-id build-box')
    expect(sshKeyCopyCommand('me@[fe80::1]:2222')).toBe('ssh-copy-id -p 2222 me@fe80::1')
    expect(sshKeyCopyCommand('me@box:2222', true)).toBe(
      'type $env:USERPROFILE\\.ssh\\id_ed25519.pub | ssh -p 2222 me@box "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"',
    )
    expect(sshKeyCopyCommand('-oProxyCommand=x')).toBeNull()
  })

  it('the manual install command works on a machine with no Rust', () => {
    const command = astradInstallCommand(null)
    expect(command).toContain('https://sh.rustup.rs')
    expect(command).toContain(`cargo install --locked --git ${ASTRAD_SOURCE} astrad`)
    expect(command).not.toContain('sudo')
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

describe('codespaces', () => {
  it('aliases never collide with SSH destinations', () => {
    expect(codespaceAlias('fuzzy-train-1')).toBe('codespace:fuzzy-train-1')
    expect(codespaceName('codespace:fuzzy-train-1')).toBe('fuzzy-train-1')
    expect(codespaceName('codespace:-oProxyCommand=x')).toBeNull()
    expect(codespaceName('build-box')).toBeNull()
    expect(validDestination('codespace:fuzzy-train-1')).toBe(false)
    for (const bad of ['', '-c', 'a b', 'a;b', 'a/b', 'a'.repeat(101)])
      expect(validCodespaceName(bad)).toBe(false)
  })

  it('the mock lists codespaces and starts a stopped one when it connects', async () => {
    const ssh = new MockSshHost()
    const before = await ssh.codespaces()
    const stopped = before.find((c) => c.state === 'Shutdown')
    expect(stopped?.alias).toBe(codespaceAlias(stopped?.name ?? ''))
    expect(stopped?.nodeId).toBe(sshNodeId(stopped?.alias ?? '', 'ws-local'))
    await ssh.connect(stopped?.alias ?? '')
    expect((await ssh.statuses()).find((s) => s.alias === stopped?.alias)?.state).toBe('connected')
    expect((await ssh.codespaces()).find((c) => c.name === stopped?.name)?.state).toBe('Available')
    await ssh.stopCodespace(stopped?.name ?? '')
    expect((await ssh.codespaces()).find((c) => c.name === stopped?.name)?.state).toBe('Shutdown')
    expect(await ssh.statuses()).toEqual([])
  })
})

describe('a connected host’s files', () => {
  it('reads and writes them only while the host is connected', async () => {
    const ssh = new MockSshHost()
    const files = ssh.files('build-box')
    await expect(ssh.home('build-box')).rejects.toThrow('not connected')
    await expect(files.list('/home/dev', '')).rejects.toThrow('not connected')
    await ssh.connect('build-box')
    expect(await ssh.home('build-box')).toBe('/home/dev')
    expect((await files.list('/home/dev', '')).map((e) => e.name)).toEqual(['src', '.bashrc', 'README.md'])
    await files.write('/home/dev', 'notes.txt', 'hi')
    expect(await files.read('/home/dev', 'notes.txt')).toBe('hi')
    expect(await files.base?.('/home/dev', 'README.md')).toBe('# build-box\n')
    await ssh.disconnect('build-box', false)
    await expect(files.read('/home/dev', 'notes.txt')).rejects.toThrow('not connected')
  })

  it('opens a codespace at its repository', async () => {
    const ssh = new MockSshHost()
    await ssh.connect(codespaceAlias('fuzzy-train-4j7q9w'))
    expect(await ssh.home(codespaceAlias('fuzzy-train-4j7q9w'))).toBe('/workspaces/astra')
  })
})

describe('parsePort', () => {
  it.each([
    ['3000', 3000],
    [' :5173 ', 5173],
    ['65535', 65535],
  ] as const)('reads %j', (input, port) => {
    expect(parsePort(input)).toBe(port)
  })

  it.each(['0', '65536', 'abc', '30.5', '', '-1', '123456'])('rejects %j', (input: string) => {
    expect(parsePort(input)).toBeNull()
  })
})

describe('MockSshHost ports', () => {
  it('forwards a connected host’s ports, on the same number when it is free, and closes them with it', async () => {
    const ssh = new MockSshHost()
    await expect(ssh.ports.forward('build-box', 5173)).rejects.toThrow('not connected')
    await ssh.connect('build-box')
    expect((await ssh.ports.listening('build-box')).map((p) => p.port)).toEqual([5173, 8000])

    const vite = await ssh.ports.forward('build-box', 5173)
    expect(vite).toEqual({
      alias: 'build-box',
      remotePort: 5173,
      localPort: 5173,
      url: 'http://localhost:5173/',
    })
    expect(await ssh.ports.forward('build-box', 5173)).toEqual(vite)

    ssh.takenLocal.add(8000)
    const api = await ssh.ports.forward('build-box', 8000)
    expect(api.localPort).toBe(49152)
    await ssh.ports.open('build-box', 8000)
    expect(ssh.opened).toEqual(['http://localhost:49152/'])
    await expect(ssh.ports.open('build-box', 9999)).rejects.toThrow('not forwarded')

    await ssh.ports.close('build-box', 8000)
    expect((await ssh.ports.forwarded()).map((f) => f.remotePort)).toEqual([5173])
    await ssh.disconnect('build-box', false)
    expect(await ssh.ports.forwarded()).toEqual([])
  })
})
