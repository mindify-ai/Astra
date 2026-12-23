import {
  demoSeed,
  MockClient,
  MockSharedNotes,
  type NoteRole,
  noteComments,
  noteLink,
  notePeople,
  type SeedFile,
  SharedNoteClient,
} from '@astra/client'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AstraApp } from '../src'
import {
  blockBody,
  embedSource,
  type PmNode,
  parseBlock,
  safeHref,
  safeImage,
  youtubeId,
} from '../src/notes/doc'
import { noteHtml } from '../src/notes/exportHtml'
import { noteMarkdown } from '../src/notes/exportMarkdown'
import { matchChoices } from '../src/notes/slash'
import { changedRange, reconcileDrafts } from '../src/notes/sync'
import { defaultSidebar, foldSidebarItem, moveSidebarItem, parseSidebar } from '../src/sidebar'

beforeEach(() => localStorage.clear())

const member = () => new MockClient({ seed: demoSeed, latency: 0 })
const free = () =>
  new MockClient({
    seed: { ...(demoSeed as SeedFile), entities: demoSeed.entities.filter((e) => e.kind !== 'plan') },
    latency: 0,
  })
const mount = (path: string, client: MockClient = member(), copy = vi.fn(async () => {})) => {
  render(
    <AstraApp
      client={client}
      platform="mac"
      history={{ memory: path }}
      host={{ copy, noteShareOrigin: 'https://app.example' }}
    />,
  )
  return { client, copy }
}

const text = (t: string, marks?: PmNode['marks']): PmNode => ({ type: 'text', text: t, marks })
const p = (...content: PmNode[]): PmNode => ({ type: 'paragraph', content })

describe('note blocks', () => {
  it('reads only what the editor knows, and never throws', () => {
    expect(parseBlock('not json').type).toBe('paragraph')
    expect(parseBlock('{"type":"script","content":[]}').type).toBe('paragraph')
    const link = parseBlock(
      JSON.stringify(
        p(text('x', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }, { type: 'bold' }])),
      ),
    )
    expect(link.content?.[0]?.marks?.map((m) => m.type)).toEqual(['bold'])
    const picture = parseBlock(
      JSON.stringify({ type: 'image', attrs: { src: 'https://tracker.example/p.png' } }),
    )
    expect(picture.type).not.toBe('image')
    const round = p(text('Hello '), text('there', [{ type: 'bold' }]))
    expect(JSON.parse(blockBody(parseBlock(JSON.stringify(round))))).toEqual(round)
  })

  it('keeps links, pictures and embeds to what is safe to open', () => {
    expect(safeHref('https://astra.dev/a')).toBe('https://astra.dev/a')
    expect(safeHref('mailto:a@b.co')).toBe('mailto:a@b.co')
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeImage('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA')
    expect(safeImage('data:image/svg+xml;base64,AAAA')).toBeNull()
    expect(safeImage('https://example.com/a.png')).toBeNull()
    expect(youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3')).toBe('dQw4w9WgXcQ')
    expect(youtubeId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ')
    expect(youtubeId('https://example.com/watch?v=dQw4w9WgXcQ')).toBeNull()
    expect(embedSource('youtube', 'dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ')
    expect(embedSource('youtube', 'https://youtu.be/dQw4w9WgXcQ')).toBeNull()
    expect(embedSource('web', 'http://plain.example')).toBeNull()
    expect(embedSource('web', 'https://astra.dev/docs')).toBe('https://astra.dev/docs')
  })

  it('exports Markdown and HTML that carry the same blocks', () => {
    const blocks: PmNode[] = [
      { type: 'heading', attrs: { level: 2 }, content: [text('Plan')] },
      p(text('Ship '), text('soon', [{ type: 'bold' }]), text(' <b>')),
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: true }, content: [p(text('Done'))] },
          { type: 'taskItem', attrs: { checked: false }, content: [p(text('Next'))] },
        ],
      },
      { type: 'callout', attrs: { tone: 'warning' }, content: [p(text('Careful'))] },
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const a = 1')] },
      { type: 'embed', attrs: { kind: 'youtube', src: 'dQw4w9WgXcQ', title: '' } },
    ].map((n) => parseBlock(JSON.stringify(n)))
    const md = noteMarkdown('Ideas', blocks)
    expect(md).toContain('# Ideas')
    expect(md).toContain('## Plan')
    expect(md).toContain('Ship **soon**')
    expect(md).toContain('- [x] Done')
    expect(md).toContain('- [ ] Next')
    expect(md).toContain('> [!WARNING]')
    expect(md).toContain('```ts\nconst a = 1\n```')
    expect(md).toContain('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    const html = noteHtml('Ideas <x>', blocks)
    expect(html).toContain('<title>Ideas &lt;x&gt;</title>')
    expect(html).toContain('<h3>Plan</h3>')
    expect(html).toContain('<strong>soon</strong> &lt;b&gt;')
    expect(html).not.toContain('<script')
    expect(html).toContain('const a = 1')
  })

  it('finds blocks for the / menu by name and by other words for them', () => {
    expect(matchChoices('').length).toBeGreaterThan(15)
    expect(matchChoices('todo')[0]?.name).toBe('To-do list')
    expect(matchChoices('youtube').map((c) => c.id)).toContain('embed-youtube')
    expect(matchChoices('pdf').map((c) => c.id)).toContain('embed-pdf')
    expect(matchChoices('zzzz')).toEqual([])
  })

  it('takes what someone else changed in blocks this editor left alone', () => {
    const known = new Map([
      ['a', 'A'],
      ['b', 'B'],
    ])
    const stored = [
      { kind: 'noteBlock' as const, id: 'a', noteId: 'n', pos: 'F', body: 'A' },
      { kind: 'noteBlock' as const, id: 'b', noteId: 'n', pos: 'V', body: 'B from Lin' },
    ]
    const drafts = [
      { id: 'a', body: 'A typed here' },
      { id: 'b', body: 'B' },
    ]
    expect(reconcileDrafts(known, stored, drafts)).toEqual([
      { id: 'a', body: 'A typed here' },
      { id: 'b', body: 'B from Lin' },
    ])
    expect(changedRange(['a', 'b', 'c'], ['a', 'x', 'c'])).toEqual([1, 2, 2])
    expect(changedRange(['a', 'b'], ['a', 'b'])).toEqual([2, 2, 2])
  })
})

describe('the sidebar layout', () => {
  it('reads anything stored, moves places and folds them', () => {
    expect(parseSidebar(null)).toEqual(defaultSidebar)
    const odd = parseSidebar({ order: ['notes', 'nope', 'notes', 'home'], folded: ['home', 'git'] })
    expect(odd.order.indexOf('notes')).toBeLessThan(odd.order.indexOf('home'))
    expect(odd.folded).toContain('git')
    expect(odd.folded).not.toContain('home')
    expect(new Set(parseSidebar({ order: ['notes'] }).order).size).toBe(defaultSidebar.order.length)
    const up = moveSidebarItem(defaultSidebar, 'notes', -1)
    expect(up.order.indexOf('notes')).toBe(defaultSidebar.order.indexOf('notes') - 1)
    expect(foldSidebarItem(defaultSidebar, 'git', true).folded).toContain('git')
  })

  it('is customized from the account menu, and the change stays', async () => {
    const user = userEvent.setup()
    mount('/')
    const nav = await screen.findByRole('navigation', { name: /main/i }).catch(() => document.body)
    expect(await within(nav as HTMLElement).findByRole('link', { name: /^Notes$/i })).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: /account/i }))
    await user.click(await screen.findByRole('menuitem', { name: 'Customize sidebar' }))
    await user.click(await screen.findByRole('button', { name: 'Move Notes up' }))
    await user.click(screen.getByRole('button', { name: 'Keep Git under More tools' }))
    await user.click(screen.getByRole('button', { name: 'Done' }))
    const stored = parseSidebar(JSON.parse(localStorage.getItem('astra.sidebar') ?? 'null'))
    expect(stored.order.indexOf('notes')).toBe(defaultSidebar.order.indexOf('notes') - 1)
    expect(stored.folded).toContain('git')
  })
})

describe('notes', () => {
  it('lists the workspace’s notes and opens one', async () => {
    mount('/notes')
    expect(await screen.findByRole('link', { name: /Product ideas/ })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Landing page copy/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'New note' })).toBeTruthy()
  })

  it('stays readable without a membership, and says how to write', async () => {
    mount('/notes', free())
    expect(await screen.findByRole('link', { name: /Product ideas/ })).toBeTruthy()
    expect(await screen.findByRole('region', { name: /Notes are part of/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()
  })

  it('shares a note by link, with a role, and lists who it let in', async () => {
    const user = userEvent.setup()
    const { client, copy } = mount('/notes/nt-landing')
    await user.click(await screen.findByRole('button', { name: 'Share' }))
    const panel = await screen.findByRole('dialog', { name: 'Share this note' })
    expect(within(panel).queryByLabelText('Link to this note')).toBeNull()
    await user.selectOptions(within(panel).getByLabelText('Link'), 'public')
    const link = (await within(panel).findByLabelText('Link to this note')) as HTMLInputElement
    const share = noteLink(client.getState(), 'nt-landing')
    expect(share).toMatchObject({ scope: 'public', role: 'view' })
    expect(new URL(link.value).origin).toBe('https://app.example')
    expect(new URL(link.value).searchParams.get('astraNote')).toBe(
      `${share?.id}~nt-landing~${demoSeed.workspaceId}`,
    )
    await user.selectOptions(within(panel).getByLabelText('What people with the link can do'), 'comment')
    expect(noteLink(client.getState(), 'nt-landing')?.role).toBe('comment')
    await user.click(within(panel).getByRole('button', { name: 'Copy link' }))
    expect(copy).toHaveBeenCalledWith(link.value)
    await user.selectOptions(within(panel).getByLabelText('Link'), 'off')
    expect(noteLink(client.getState(), 'nt-landing')).toBeNull()
  })

  it('changes and removes one person’s access', async () => {
    const user = userEvent.setup()
    const { client } = mount('/notes/nt-ideas')
    await user.click(await screen.findByRole('button', { name: 'Shared' }))
    const panel = await screen.findByRole('dialog', { name: 'Share this note' })
    await user.selectOptions(within(panel).getByLabelText('What Priya Nair can do'), 'edit')
    expect(notePeople(client.getState(), 'nt-ideas')[0]?.role).toBe('edit')
    await user.click(within(panel).getByRole('button', { name: 'Remove Priya Nair' }))
    expect(notePeople(client.getState(), 'nt-ideas')).toEqual([])
  })

  it('shows comments, adds one and resolves it', async () => {
    const user = userEvent.setup()
    const { client } = mount('/notes/nt-ideas')
    await user.click(await screen.findByRole('button', { name: 'Comments, 2 open' }))
    const panel = await screen.findByRole('region', { name: 'Comments' })
    expect(within(panel).getByText('Worth saying how long the trial lasts here.')).toBeTruthy()
    await user.type(within(panel).getByLabelText('Add a comment'), 'On it')
    await user.click(within(panel).getByRole('button', { name: 'Comment' }))
    await waitFor(() => expect(noteComments(client.getState(), 'nt-ideas')).toHaveLength(3))
    expect(noteComments(client.getState(), 'nt-ideas').at(-1)).toMatchObject({
      body: 'On it',
      authorName: 'Mark',
    })
    await user.click(within(panel).getAllByRole('button', { name: 'Resolve' })[0] as HTMLElement)
    expect(await screen.findByRole('button', { name: 'Comments, 2 open' })).toBeTruthy()
    expect(within(panel).getByRole('button', { name: 'Show 1 resolved' })).toBeTruthy()
  })
})

describe('a shared note, for a guest', () => {
  const guest = async (role: NoteRole, signedIn = true, noteSignIn = vi.fn()) => {
    const source = member()
    await source.ready
    const me = signedIn
      ? ({ kind: 'person', id: 'p-gh-priya', name: 'Priya Nair', initials: 'PN' } as const)
      : null
    const notes = new MockSharedNotes(source, {
      role: signedIn ? role : 'view',
      me,
      signInFor: signedIn || role === 'view' ? null : role,
    })
    const client = new SharedNoteClient(notes, `ns-x~nt-ideas~${demoSeed.workspaceId}`, {
      session: me ? { person: me } : null,
      pollMs: 0,
    })
    render(<AstraApp client={client} platform="web" history={{ memory: '/' }} host={{ noteSignIn }} />)
    return { source, client, noteSignIn }
  }

  it('is that note alone: no workspace around it, and a viewer cannot write or comment', async () => {
    await guest('view')
    expect(await screen.findByText(/SHARED NOTE · CAN VIEW/)).toBeTruthy()
    expect((screen.getByLabelText('Title') as HTMLTextAreaElement).readOnly).toBe(true)
    expect(screen.getByText('Read only')).toBeTruthy()
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.queryByRole('button', { name: /Comments/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Share/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'More for this note' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Export' })).toBeTruthy()
  })

  it('lets a commenter comment as themselves', async () => {
    const user = userEvent.setup()
    const { source, client } = await guest('comment')
    await user.click(await screen.findByRole('button', { name: /Comments/ }))
    const panel = await screen.findByRole('region', { name: 'Comments' })
    await user.type(within(panel).getByLabelText('Add a comment'), 'From outside')
    await user.click(within(panel).getByRole('button', { name: 'Comment' }))
    await client.refresh()
    expect(noteComments(source.getState(), 'nt-ideas').at(-1)).toMatchObject({
      body: 'From outside',
      authorId: 'p-gh-priya',
      authorName: 'Priya Nair',
    })
    expect((screen.getByLabelText('Title') as HTMLTextAreaElement).readOnly).toBe(true)
  })

  it('lets an editor retitle the note, and it reaches the workspace', async () => {
    const user = userEvent.setup()
    const { source, client } = await guest('edit')
    const title = (await screen.findByLabelText('Title')) as HTMLTextAreaElement
    expect(title.readOnly).toBe(false)
    await user.type(title, '!')
    await waitFor(() => expect(client.getState().notes['nt-ideas']?.title).toBe('Product ideas!'))
    await client.refresh()
    expect(source.getState().notes['nt-ideas']?.title).toBe('Product ideas!')
  })

  it('offers sign-in to a reader who could do more signed in', async () => {
    const user = userEvent.setup()
    const { noteSignIn } = await guest('comment', false)
    await user.click(await screen.findByRole('button', { name: 'Sign in' }))
    expect(noteSignIn).toHaveBeenCalled()
  })

  it('says so when the link no longer opens a note', async () => {
    const source = member()
    await source.ready
    const client = new SharedNoteClient(
      new MockSharedNotes(source, { role: 'view', me: null }),
      'ns-x~nt-gone~ws',
      {
        pollMs: 0,
      },
    )
    render(<AstraApp client={client} platform="web" history={{ memory: '/' }} />)
    expect(await screen.findByRole('heading', { name: 'This link does not open a note' })).toBeTruthy()
  })
})
