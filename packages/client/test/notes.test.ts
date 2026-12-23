import { describe, expect, it } from 'vitest'
import seed from '../../../fixtures/seed.json'
import {
  addNoteComment,
  createNote,
  deleteNote,
  deleteNoteComment,
  duplicateNote,
  mayOnNote,
  mayWriteNotes,
  NotesLockedError,
  renameNote,
  resolveNoteComment,
  saveNoteBlocks,
  setNoteLink,
} from '../src/actions'
import { MockClient } from '../src/mock'
import {
  MockSharedNotes,
  NOTE_PARAM,
  noteComments,
  noteIsShared,
  noteLink,
  noteShareCode,
  noteShareUrl,
  parseNoteCode,
  SharedNoteClient,
  SharedNoteError,
  type SharedNotes,
} from '../src/noteSharing'
import {
  MAX_NOTE_BLOCK_CHARS,
  noteBlocks,
  orderedNotes,
  planNoteWrites,
  posBetween,
  posSpread,
} from '../src/notes'
import type { SeedFile } from '../src/store'
import type { NoteBlock, NoteRole, NoteShare } from '../src/types'

const client = () => new MockClient({ seed: seed as SeedFile, latency: 0 })
/** The same workspace with nobody on a plan. */
const freeClient = () =>
  new MockClient({
    seed: { ...(seed as SeedFile), entities: (seed as SeedFile).entities.filter((e) => e.kind !== 'plan') },
    latency: 0,
  })
const para = (text: string) => JSON.stringify({ type: 'paragraph', content: [{ type: 'text', text }] })
const block = (id: string, pos: string, body = para(id)): NoteBlock => ({
  kind: 'noteBlock',
  id,
  noteId: 'nt',
  pos,
  body,
})

describe('order keys', () => {
  it('fall strictly between their neighbours, wherever blocks are added', () => {
    let seedN = 7
    const random = () => {
      seedN = (seedN * 1103515245 + 12345) % 2147483648
      return seedN / 2147483648
    }
    const keys: string[] = []
    for (let i = 0; i < 2000; i++) {
      const at = Math.floor(random() * (keys.length + 1))
      const key = posBetween(keys[at - 1] ?? null, keys[at] ?? null)
      if (at > 0) expect(key > (keys[at - 1] as string)).toBe(true)
      if (at < keys.length) expect(key < (keys[at] as string)).toBe(true)
      expect(key.endsWith('0')).toBe(false)
      keys.splice(at, 0, key)
    }
    expect([...keys].sort()).toEqual(keys)
  })

  it('stay short for a page written top to bottom, and at its top and in one spot', () => {
    const appended = posSpread(null, null, 5000)
    expect([...appended].sort()).toEqual(appended)
    expect(Math.max(...appended.map((k) => k.length))).toBeLessThanOrEqual(3)
    // A long paste between two blocks.
    const pasted = posSpread('V', 'W', 500)
    expect(new Set(pasted).size).toBe(500)
    expect([...pasted].sort()).toEqual(pasted)
    expect(pasted.every((k) => k > 'V' && k < 'W')).toBe(true)
    expect(Math.max(...pasted.map((k) => k.length))).toBeLessThanOrEqual(4)
    // Always adding above the first block.
    let first: string | null = null
    for (let i = 0; i < 200; i++) {
      const key = posBetween(null, first)
      if (first !== null) expect(key < first).toBe(true)
      first = key
    }
  })

  it('refuse keys that are out of order', () => {
    expect(() => posBetween('b', 'a')).toThrow()
    expect(() => posBetween('a', 'a')).toThrow()
  })
})

describe('planNoteWrites', () => {
  const page = [block('a', 'F'), block('b', 'V'), block('c', 'k'), block('d', 's')]
  const drafts = (ids: string[]) => ids.map((id) => ({ id, body: para(id) }))

  it('writes nothing for a page that did not change', () => {
    expect(planNoteWrites('nt', page, drafts(['a', 'b', 'c', 'd']))).toEqual([])
  })

  it('patches only the block that was edited', () => {
    const edited = drafts(['a', 'b', 'c', 'd'])
    ;(edited[2] as { body: string }).body = para('changed')
    expect(planNoteWrites('nt', page, edited)).toEqual([
      { type: 'patch', entityKind: 'noteBlock', id: 'c', fields: { body: para('changed') } },
    ])
  })

  it('moves a block with one op, whichever way it went', () => {
    for (const order of [
      ['d', 'a', 'b', 'c'],
      ['b', 'c', 'd', 'a'],
      ['a', 'c', 'b', 'd'],
    ]) {
      const ops = planNoteWrites('nt', page, drafts(order))
      expect(ops).toHaveLength(1)
      const op = ops[0] as unknown as { type: string; id: string; fields: { pos: string } }
      expect(op.type).toBe('patch')
      // Applying it gives the new order.
      const next = page.map((b) => (b.id === op.id ? { ...b, pos: op.fields.pos } : b))
      next.sort((x, y) => (x.pos < y.pos ? -1 : 1))
      expect(next.map((b) => b.id)).toEqual(order)
    }
  })

  it('puts new blocks between their neighbours and deletes the ones that went', () => {
    const ops = planNoteWrites('nt', page, [
      { id: 'a', body: para('a') },
      { id: 'n1', body: para('new') },
      { id: 'n2', body: para('new 2') },
      { id: 'b', body: para('b') },
      { id: 'd', body: para('d') },
      { id: 'n3', body: para('last') },
    ])
    expect(ops[0]).toEqual({ type: 'delete', entityKind: 'noteBlock', id: 'c' })
    const puts = ops.slice(1) as { type: string; entity: NoteBlock }[]
    expect(puts.map((p) => [p.type, p.entity.id])).toEqual([
      ['put', 'n1'],
      ['put', 'n2'],
      ['put', 'n3'],
    ])
    const [n1, n2, n3] = puts.map((p) => p.entity.pos) as [string, string, string]
    expect('F' < n1 && n1 < n2 && n2 < 'V').toBe(true)
    expect(n3 > 's').toBe(true)
  })

  it('gives two blocks that share a key (made at once on two devices) keys of their own', () => {
    const twins = [block('a', 'V'), block('b', 'V'), block('c', 'k')]
    const ops = planNoteWrites('nt', twins, drafts(['a', 'b', 'c']))
    expect(ops).toHaveLength(1)
    const op = ops[0] as unknown as { id: string; fields: { pos: string } }
    const pos = { a: 'V', b: 'V', c: 'k', [op.id]: op.fields.pos } as Record<string, string>
    expect((pos.a as string) < (pos.b as string) && (pos.b as string) < (pos.c as string)).toBe(true)
  })
})

describe('notes', () => {
  it('are made, written block by block, renamed, copied and deleted', async () => {
    const c = client()
    const id = await createNote(c, { title: ' Launch ideas ' })
    expect(id).toMatch(/^nt-[0-9a-z]{26}$/)
    expect(c.getState().notes[id]).toMatchObject({ title: 'Launch ideas', ownerId: c.getState().me })

    const first = await saveNoteBlocks(c, id, [
      { id: 'nb-1', body: para('One') },
      { id: 'nb-2', body: para('Two') },
    ])
    expect(first).toEqual({ written: 2, skipped: [] })
    expect(noteBlocks(c.getState(), id).map((b) => b.id)).toEqual(['nb-1', 'nb-2'])
    // The list is the same array until a block changes.
    expect(noteBlocks(c.getState(), id)).toBe(noteBlocks(c.getState(), id))

    // Saving the same page again writes nothing; editing one block writes one.
    expect(
      (
        await saveNoteBlocks(
          c,
          id,
          noteBlocks(c.getState(), id).map((b) => ({ ...b })),
        )
      ).written,
    ).toBe(0)
    const second = await saveNoteBlocks(c, id, [
      { id: 'nb-2', body: para('Two, edited') },
      { id: 'nb-1', body: para('One') },
    ])
    // One patch carries both the new body and the new place.
    expect(second.written).toBe(1)
    expect(noteBlocks(c.getState(), id).map((b) => b.body)).toEqual([para('Two, edited'), para('One')])

    await renameNote(c, id, 'Launch plan')
    expect(c.getState().notes[id]?.title).toBe('Launch plan')
    expect(orderedNotes(c.getState())[0]?.id).toBe(id)

    const copy = (await duplicateNote(c, id)) as string
    expect(c.getState().notes[copy]?.title).toBe('Launch plan (copy)')
    expect(noteBlocks(c.getState(), copy).map((b) => b.body)).toEqual([para('Two, edited'), para('One')])
    expect(noteBlocks(c.getState(), copy).map((b) => b.id)).not.toContain('nb-1')

    await deleteNote(c, id)
    expect(c.getState().notes[id]).toBeUndefined()
    expect(noteBlocks(c.getState(), id)).toEqual([])
    expect(noteBlocks(c.getState(), copy)).toHaveLength(2)
  })

  it('leave a block that is too large to store as it was', async () => {
    const c = client()
    const id = await createNote(c)
    await saveNoteBlocks(c, id, [{ id: 'nb-1', body: para('small') }])
    const huge = 'x'.repeat(MAX_NOTE_BLOCK_CHARS + 1)
    const out = await saveNoteBlocks(c, id, [
      { id: 'nb-1', body: huge },
      { id: 'nb-2', body: huge },
      { id: 'nb-3', body: para('fine') },
    ])
    expect(out.skipped).toEqual(['nb-1', 'nb-2'])
    expect(noteBlocks(c.getState(), id).map((b) => [b.id, b.body])).toEqual([
      ['nb-1', para('small')],
      ['nb-3', para('fine')],
    ])
  })

  it('are written by Astra Members only', async () => {
    const c = freeClient()
    expect(mayWriteNotes(c.getState())).toBe(false)
    await expect(createNote(c)).rejects.toBeInstanceOf(NotesLockedError)
    await expect(saveNoteBlocks(c, 'nt-x', [])).rejects.toBeInstanceOf(NotesLockedError)
    await expect(deleteNote(c, 'nt-x')).rejects.toBeInstanceOf(NotesLockedError)
    expect(mayWriteNotes(client().getState())).toBe(true)
  })
})

describe('sharing a note', () => {
  const member = client

  it('makes one link per note, changes it in place and turns it off', async () => {
    const client = member()
    await client.ready
    const id = await createNote(client, { title: 'Shared' })
    expect(noteLink(client.getState(), id)).toBeNull()
    const link = await setNoteLink(client, id, { scope: 'public', role: 'view' })
    expect(link?.id).toMatch(/^ns-[0-9a-f]{32}$/)
    const again = await setNoteLink(client, id, { scope: 'invite', role: 'edit' })
    expect(again?.id).toBe(link?.id)
    expect(noteLink(client.getState(), id)).toMatchObject({ scope: 'invite', role: 'edit' })
    const code = noteShareCode(client.getState().workspaceId, again as NoteShare)
    expect(parseNoteCode(code)).toEqual({
      shareId: link?.id,
      noteId: id,
      workspaceId: client.getState().workspaceId,
    })
    expect(new URL(noteShareUrl('https://app.example', code)).searchParams.get(NOTE_PARAM)).toBe(code)
    await setNoteLink(client, id, null)
    expect(noteLink(client.getState(), id)).toBeNull()
  })

  it('deleting a note takes its links and comments with it', async () => {
    const client = member()
    await client.ready
    expect(noteIsShared(client.getState(), 'nt-ideas')).toBe(true)
    expect(noteComments(client.getState(), 'nt-ideas').length).toBeGreaterThan(0)
    await deleteNote(client, 'nt-ideas')
    expect(noteIsShared(client.getState(), 'nt-ideas')).toBe(false)
    expect(noteComments(client.getState(), 'nt-ideas')).toEqual([])
  })

  const guest = async (role: NoteRole, signedIn = true) => {
    const source = member()
    await source.ready
    const me = signedIn ? { kind: 'person' as const, id: 'p-guest', name: 'Priya', initials: 'P' } : null
    const code = `ns-x~nt-ideas~${source.getState().workspaceId}`
    const client = new SharedNoteClient(new MockSharedNotes(source, { role, me }), code, { pollMs: 0 })
    await client.ready
    return { source, client }
  }

  it('a guest holds just the shared note, and a viewer cannot write', async () => {
    const { client } = await guest('view')
    const state = client.getState()
    expect(client.guest).toMatchObject({ status: 'open', role: 'view', noteId: 'nt-ideas' })
    expect(Object.keys(state.notes)).toEqual(['nt-ideas'])
    expect(noteBlocks(state, 'nt-ideas')).toHaveLength(8)
    expect(Object.keys(state.missions)).toEqual([])
    expect(state.noteComments).toEqual({})
    expect(mayOnNote(client, 'nt-ideas', 'comment')).toBe(false)
    await expect(addNoteComment(client, 'nt-ideas', 'Hello')).rejects.toBeInstanceOf(NotesLockedError)
    await expect(renameNote(client, 'nt-ideas', 'Mine')).rejects.toBeInstanceOf(NotesLockedError)
    await expect(createNote(client)).rejects.toBeInstanceOf(NotesLockedError)
  })

  it('a commenter comments under their own name and cannot edit', async () => {
    const { client, source } = await guest('comment')
    const id = await addNoteComment(client, 'nt-ideas', '  Nice  ', 'nb-ideas-01')
    await client.refresh()
    expect(source.getState().noteComments[id as string]).toMatchObject({
      body: 'Nice',
      authorName: 'Priya',
      blockId: 'nb-ideas-01',
    })
    await expect(saveNoteBlocks(client, 'nt-ideas', [])).rejects.toBeInstanceOf(NotesLockedError)
    // Their own comment is theirs to settle; someone else's is not.
    await resolveNoteComment(client, id as string)
    await client.refresh()
    expect(source.getState().noteComments[id as string]?.resolved).toBe(true)
    await expect(deleteNoteComment(client, 'nc-ideas-02')).rejects.toBeInstanceOf(NotesLockedError)
  })

  it("an editor's edits reach the workspace, and a signed-out guest is asked to sign in", async () => {
    const { client, source } = await guest('edit')
    await renameNote(client, 'nt-ideas', 'Ideas, with Priya')
    await client.refresh()
    expect(source.getState().notes['nt-ideas']?.title).toBe('Ideas, with Priya')
    expect(client.getState().notes['nt-ideas']?.title).toBe('Ideas, with Priya')
    await expect(deleteNote(client, 'nt-ideas')).rejects.toBeInstanceOf(NotesLockedError)
    const anonymous = await guest('edit', false)
    expect(mayOnNote(anonymous.client, 'nt-ideas', 'edit')).toBe(false)
  })

  it('keeps edits made while the relay is out of reach and sends them when it is back', async () => {
    const source = member()
    await source.ready
    const inner = new MockSharedNotes(source, {
      role: 'edit',
      me: { kind: 'person' as const, id: 'p-guest', name: 'Priya', initials: 'P' },
    })
    let down = false
    const flaky: SharedNotes = {
      read: (c, a) => (down ? Promise.reject(new SharedNoteError('network')) : inner.read(c, a)),
      write: (c, o) => (down ? Promise.reject(new SharedNoteError('network')) : inner.write(c, o)),
    }
    const client = new SharedNoteClient(flaky, `ns-x~nt-ideas~${source.getState().workspaceId}`, {
      pollMs: 0,
    })
    await client.ready
    down = true
    await renameNote(client, 'nt-ideas', 'Typed offline')
    await client.refresh()
    expect(client.getConnectivity().online).toBe(false)
    expect(client.unsent).toBe(true)
    expect(client.getState().notes['nt-ideas']?.title).toBe('Typed offline')
    expect(source.getState().notes['nt-ideas']?.title).toBe('Product ideas')
    down = false
    await client.refresh()
    expect(client.unsent).toBe(false)
    expect(client.getConnectivity().online).toBe(true)
    expect(source.getState().notes['nt-ideas']?.title).toBe('Typed offline')
  })

  it('a link that was turned off closes the page', async () => {
    const gone: SharedNotes = {
      read: () => Promise.reject(new SharedNoteError('notFound')),
      write: () => Promise.reject(new SharedNoteError('notFound')),
    }
    const client = new SharedNoteClient(gone, 'ns-x~nt-1~ws', { pollMs: 0 })
    await client.ready
    expect(client.guest.status).toBe('gone')
  })
})
