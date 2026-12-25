import {
  demoSeed,
  type FilesHost,
  MockClient,
  MockSshHost,
  memoryFiles,
  type SeedFile,
  type TerminalOpenOptions,
} from '@astra/client'
import { EditorView } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import type { HostCapabilities } from '../src/context'

const seed: SeedFile = {
  ...demoSeed,
  entities: demoSeed.entities.map((e) =>
    e.kind === 'repository' && e.id === 'r-gateway' ? { ...e, path: '/work/gateway' } : e,
  ),
}

function mount(host: HostCapabilities, path = '/code') {
  const client = new MockClient({ seed, latency: 0 })
  return render(<AstraApp client={client} platform="mac" history={{ memory: path }} host={host} />)
}

const localFiles = (): FilesHost => memoryFiles({ 'LOCAL.md': '# here', 'src/main.ts': 'const a = 1' })

const treeNames = async () => {
  const tree = await screen.findByRole('tree', { name: 'Files' })
  return within(tree)
    .getAllByRole('treeitem')
    .map((i) => i.textContent)
}

async function editorText(path: string) {
  const content = await screen.findByLabelText(`Contents of ${path}`)
  return EditorView.findFromDOM(content)?.state.doc.toString()
}

afterEach(() => window.localStorage.clear())

describe('working on a connected host', () => {
  it('opens the editor on the host’s files once it is connected', async () => {
    const ssh = new MockSshHost()
    await ssh.connect('build-box')
    mount({ files: localFiles(), ssh })

    const where = await screen.findByRole('region', { name: 'Where the editor works' })
    expect((within(where).getByRole('combobox', { name: 'Work on' }) as HTMLSelectElement).value).toBe(
      'build-box',
    )
    expect(within(where).getByText('SSH · CONNECTED')).toBeTruthy()
    await waitFor(() => expect(within(where).getByText('/home/dev')).toBeTruthy())
    await waitFor(async () => expect(await treeNames()).toEqual(['src', '.bashrc', 'README.md']))
    expect(screen.getByTitle('build-box:/home/dev').textContent).toBe('dev')

    const user = userEvent.setup()
    await user.click(screen.getByRole('treeitem', { name: 'README.md' }))
    expect(await editorText('README.md')).toContain('Files on build-box, opened over SSH.')
  })

  it('switches to a host when it connects, and back to this computer when asked', async () => {
    const ssh = new MockSshHost()
    mount({ files: localFiles(), ssh })
    await waitFor(async () => expect(await treeNames()).toEqual(['src', 'LOCAL.md']))
    // Nothing connected: no switcher.
    expect(screen.queryByRole('region', { name: 'Where the editor works' })).toBeNull()

    await act(() => ssh.connect('gpu-01'))
    await waitFor(async () => expect(await treeNames()).toEqual(['src', '.bashrc', 'README.md']))

    fireEvent.change(screen.getByRole('combobox', { name: 'Work on' }), { target: { value: '' } })
    await waitFor(async () => expect(await treeNames()).toEqual(['src', 'LOCAL.md']))

    // Disconnecting the host it worked on goes back to this computer.
    fireEvent.change(screen.getByRole('combobox', { name: 'Work on' }), { target: { value: 'gpu-01' } })
    await waitFor(async () => expect(await treeNames()).toContain('.bashrc'))
    await act(() => ssh.disconnect('gpu-01', false))
    await waitFor(async () => expect(await treeNames()).toEqual(['src', 'LOCAL.md']))
    expect(screen.queryByRole('region', { name: 'Where the editor works' })).toBeNull()
  })

  it('opens a codespace at its repository and keeps a folder you pick', async () => {
    const ssh = new MockSshHost()
    await ssh.connect('codespace:fuzzy-train-4j7q9w')
    mount({ files: localFiles(), ssh })
    const where = await screen.findByRole('region', { name: 'Where the editor works' })
    expect(within(where).getByText('CODESPACE · CONNECTED')).toBeTruthy()
    await waitFor(() => expect(within(where).getByText('/workspaces/astra')).toBeTruthy())
    expect((await screen.findByTitle('codespace:fuzzy-train-4j7q9w:/workspaces/astra')).textContent).toBe(
      'astra',
    )

    const user = userEvent.setup()
    await user.click(within(where).getByRole('button', { name: 'CHANGE FOLDER' }))
    const input = within(where).getByRole('textbox', { name: 'Folder on fuzzy-train-4j7q9w' })
    await user.clear(input)
    await user.type(input, 'relative/path')
    await user.click(within(where).getByRole('button', { name: 'OPEN' }))
    expect(within(where).getByRole('alert').textContent).toContain('starting with /')

    await user.clear(input)
    await user.type(input, '/workspaces/astra/packages{Enter}')
    await waitFor(() => expect(within(where).getByText('/workspaces/astra/packages')).toBeTruthy())
    expect(screen.getByTitle('codespace:fuzzy-train-4j7q9w:/workspaces/astra/packages').textContent).toBe(
      'packages',
    )
    expect(window.localStorage.getItem('astra.remote.folder.codespace:fuzzy-train-4j7q9w')).toBe(
      '/workspaces/astra/packages',
    )
  })

  it('opens new shells on the host, in its folder', async () => {
    const ssh = new MockSshHost()
    const opened: TerminalOpenOptions[] = []
    const terminal = {
      open: vi.fn(async (o: TerminalOpenOptions) => {
        opened.push(o)
        return { write() {}, resize() {}, close() {} }
      }),
    }
    mount({ files: localFiles(), ssh, terminal })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Terminal' }))
    await waitFor(() => expect(opened).toHaveLength(1))
    expect(opened[0]).toMatchObject({ cwd: '/work/gateway', remote: null })

    // Connecting a host while the dock is open starts a shell there.
    await act(() => ssh.connect('build-box'))
    await waitFor(() => expect(opened).toHaveLength(2))
    expect(opened[1]).toMatchObject({ cwd: '/home/dev', remote: 'build-box' })
    const dock = screen.getByRole('region', { name: 'Terminal' })
    expect(within(dock).getByRole('tab', { name: '2 · build-box:dev' })).toBeTruthy()

    // So does every new shell while it is the place to work.
    await user.click(within(dock).getByRole('button', { name: 'New shell' }))
    await waitFor(() => expect(opened).toHaveLength(3))
    expect(opened[2]).toMatchObject({ remote: 'build-box' })
  })
})

describe('starting a mission while working on a host', () => {
  const startFromHome = async (ssh: MockSshHost) => {
    const client = new MockClient({ seed, latency: 0 })
    const submit = vi.spyOn(client, 'submit')
    render(
      <AstraApp
        client={client}
        platform="mac"
        history={{ memory: '/' }}
        host={{ files: localFiles(), ssh }}
      />,
    )
    const user = userEvent.setup()
    await user.type(await screen.findByRole('textbox', { name: 'Goal' }), 'Fix the flaky test')
    return { client, submit, user }
  }
  const started = (client: MockClient) => {
    const s = client.getState()
    return Object.values(s.missions).find((m) => m.goal === 'Fix the flaky test')
  }
  /** The node the `startMission` command went to, among the ops the app submitted. */
  const startCommandNode = (calls: Parameters<MockClient['submit']>[]) =>
    calls
      .flatMap(([bodies]) => bodies)
      .flatMap((b) => (b.type === 'command' && b.command.type === 'startMission' ? [b.node] : []))[0]

  it('runs on the host, in the folder the editor has open there', async () => {
    const ssh = new MockSshHost()
    await ssh.connect('build-box')
    const hostNode = (await ssh.hosts()).find((h) => h.alias === 'build-box')?.nodeId
    const { client, submit, user } = await startFromHome(ssh)

    const where = await screen.findByRole('status', { name: 'Where the mission runs' })
    expect(within(where).getByText('SSH build-box')).toBeTruthy()
    await waitFor(() => expect(within(where).getByText('/home/dev')).toBeTruthy())

    await user.click(screen.getByRole('button', { name: /Start mission/ }))
    await waitFor(() => expect(started(client)).toBeTruthy())
    const mission = started(client)
    const repo = mission ? client.getState().repositories[mission.repoId] : undefined
    expect(repo).toMatchObject({ path: '/home/dev', name: 'dev on build-box', defaultBranch: 'main' })
    expect(mission?.nodeId).toBe(hostNode)
    expect(startCommandNode(submit.mock.calls)).toBe(hostNode)
  })

  it('reuses the host’s repository for the next mission there', async () => {
    const ssh = new MockSshHost()
    await ssh.connect('codespace:fuzzy-train-4j7q9w')
    const { client, user } = await startFromHome(ssh)
    const where = await screen.findByRole('status', { name: 'Where the mission runs' })
    expect(within(where).getByText('CODESPACE fuzzy-train-4j7q9w')).toBeTruthy()
    // The codespace's folder (an earlier test in this file may have picked another one there).
    await waitFor(() => expect(within(where).queryByText('Finding the folder')).toBeNull())
    const folder = within(where).getByText(/^\/workspaces\/astra/).textContent
    const before = Object.keys(client.getState().repositories).length

    await user.click(screen.getByRole('button', { name: /Start mission/ }))
    await waitFor(() => expect(started(client)).toBeTruthy())
    await user.click(screen.getByRole('link', { name: 'New mission' }))
    await user.type(await screen.findByRole('textbox', { name: 'Goal' }), 'Second goal')
    await user.click(screen.getByRole('button', { name: /Start mission/ }))
    await waitFor(() =>
      expect(Object.values(client.getState().missions).some((m) => m.goal === 'Second goal')).toBe(true),
    )

    const repos = Object.values(client.getState().repositories)
    expect(repos).toHaveLength(before + 1)
    const there = repos.filter((r) => r.path === folder)
    expect(there).toHaveLength(1)
    const missions = Object.values(client.getState().missions).filter((m) => m.repoId === there[0]?.id)
    expect(missions).toHaveLength(2)
  })

  it('runs on this computer when nothing is connected', async () => {
    const { client, submit, user } = await startFromHome(new MockSshHost())
    expect(screen.queryByRole('status', { name: 'Where the mission runs' })).toBeNull()
    await user.click(screen.getByRole('button', { name: /Start mission/ }))
    await waitFor(() => expect(started(client)).toBeTruthy())
    expect(started(client)?.repoId).toBe('r-gateway')
    expect(startCommandNode(submit.mock.calls)).not.toMatch(/^n-ssh-/)
  })
})

describe('refreshing the editor', () => {
  it('lists folders and reads unedited open files again', async () => {
    const files = memoryFiles({ 'README.md': '# one', 'src/main.ts': 'const a = 1' })
    const list = vi.spyOn(files, 'list')
    mount({ files })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'README.md' }))
    expect(await editorText('README.md')).toBe('# one')
    await user.click(screen.getByRole('treeitem', { name: 'src' }))
    await screen.findByRole('treeitem', { name: 'main.ts' })

    // Something else changes the folder: a shell, an agent, a teammate.
    await files.write('/work/gateway', 'README.md', '# two')
    await files.write('/work/gateway', 'NEW.md', 'new')
    await files.write('/work/gateway', 'src/added.ts', '')
    list.mockClear()

    await user.click(screen.getByRole('button', { name: 'Refresh files' }))
    await waitFor(async () =>
      expect(await treeNames()).toEqual(['src', 'added.ts', 'main.ts', 'NEW.md', 'README.md']),
    )
    expect(list.mock.calls.map((c) => c[1]).sort()).toEqual(['', 'src'])
    await waitFor(async () => expect(await editorText('README.md')).toBe('# two'))
    expect(screen.getByRole('button', { name: 'Refresh files' }).getAttribute('aria-busy')).toBeNull()
  })

  it('keeps unsaved edits when refreshing', async () => {
    const files = memoryFiles({ 'README.md': '# one' })
    mount({ files })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('treeitem', { name: 'README.md' }))
    const content = await screen.findByLabelText('Contents of README.md')
    const view = EditorView.findFromDOM(content)
    if (!view) throw new Error('no view')
    act(() => {
      view.dispatch({ changes: { from: 5, insert: ' edited' }, userEvent: 'input' })
    })
    await files.write('/work/gateway', 'README.md', '# from disk')
    await user.click(screen.getByRole('button', { name: 'Refresh files' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh files' }).getAttribute('aria-busy')).toBeNull(),
    )
    expect(await editorText('README.md')).toBe('# one edited')
  })
})
