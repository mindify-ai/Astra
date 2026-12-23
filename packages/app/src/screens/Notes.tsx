// Notes: pages of blocks for ideas, plans and specs, kept by the workspace rather than by one repository, so they
// are the same whichever repository you are in. Writing them is part of Astra Member (every plan, from Sync);
// notes already written stay readable and can always be exported.

import {
  ASTRA_MEMBER,
  createNote,
  deleteNote,
  duplicateNote,
  guestOf,
  mayOnNote,
  mayWriteNotes,
  type Note,
  noteBlocks,
  noteComments,
  noteIsShared,
  noteRoleLabel,
  noteTitle,
  orderedNotes,
  renameNote,
  roleAllows,
  SharedNoteClient,
} from '@astra/client'
import { Button, buttonClass, cx, Eyebrow, Spec, Status, TextInput } from '@astra/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { lazy, type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useAstraState, useClient, useConnectivity, useHost, usePlatform } from '../context'
import { BackBar } from '../mobile/MobileShell'
import { MobileSheet } from '../mobile/Sheet'
import { excerpt, type PmNode, parseBlock, plainText } from '../notes/doc'
import { noteHtml } from '../notes/exportHtml'
import { noteMarkdown } from '../notes/exportMarkdown'
import type { NoteEditorHandle } from '../notes/NoteEditor'
import { noteFileName, printHtml } from '../notes/print'
import { NoteComments, ShareNote } from '../notes/Share'
import { BLOCK_CHOICES } from '../notes/slash'
import { downloadFile } from '../preview/prose/download'
import { AppHeader, Page } from '../shell/AppHeader'
import { menuItemClass, popoverClass, usePopover } from '../shell/Menu'
import { PageIntro } from '../shell/PageIntro'
import { PageNotFound } from './common'

// The editor and its libraries load when a note is first opened.
const NoteEditor = lazy(() => import('../notes/NoteEditor').then((m) => ({ default: m.NoteEditor })))

const day = (iso: string): string => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: sameYear ? undefined : 'numeric',
  })
}

/** A note's blocks as nodes, parsed once per change. */
function useNoteNodes(noteId: string): PmNode[] {
  const s = useAstraState()
  const blocks = noteBlocks(s, noteId)
  return useMemo(() => blocks.map((b) => parseBlock(b.body)), [blocks])
}

/** Why notes cannot be written here, and the way to change that. */
function MemberNotice({ has }: { has: boolean }) {
  return (
    <section
      aria-label={`Notes are part of ${ASTRA_MEMBER.name}`}
      className="flex max-w-[680px] flex-col items-start gap-3 border border-line bg-surface-raised p-5"
    >
      <Eyebrow>{ASTRA_MEMBER.name}</Eyebrow>
      <p className="m-0">
        Notes are part of every {ASTRA_MEMBER.name} plan, from Sync ({ASTRA_MEMBER.price} a month): one place
        for ideas across all your repositories, on every device, with your teammates.
        {has ? ' The notes already here stay readable, and you can export them.' : ''}
      </p>
      <Link to="/settings" hash="membership" className={buttonClass('primary', 'sm')}>
        See plans
      </Link>
    </section>
  )
}

/** Every note in the workspace, the one changed last first. */
export function Notes() {
  const s = useAstraState()
  const client = useClient()
  const navigate = useNavigate()
  const { layout } = usePlatform()
  const mobile = layout === 'mobile'
  const may = mayWriteNotes(s)
  const all = useMemo(() => orderedNotes(s), [s])
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()

  // Titles first; a search also looks through each page's words.
  const rows = useMemo(() => {
    const out: { note: Note; words: string }[] = []
    for (const note of all) {
      const nodes = noteBlocks(s, note.id).map((b) => parseBlock(b.body))
      if (
        q &&
        !noteTitle(note).toLowerCase().includes(q) &&
        !nodes.some((n) => plainText(n).toLowerCase().includes(q))
      )
        continue
      out.push({ note, words: excerpt(nodes) })
    }
    return out
  }, [all, s, q])

  const create = async () => {
    const id = await createNote(client)
    void navigate({ to: '/notes/$noteId', params: { noteId: id } })
  }
  const newButton = may ? (
    <Button size={mobile ? 'touch' : 'sm'} onClick={() => void create()}>
      New note
    </Button>
  ) : null

  return (
    <Page header={<AppHeader title="Notes" actions={mobile ? null : newButton} />}>
      <div
        className={cx(
          'flex flex-col gap-6',
          mobile ? 'px-4 py-5' : 'mx-auto w-full max-w-[960px] px-8 py-10',
        )}
      >
        <PageIntro title="Notes">
          <p className="m-0 text-ink-muted">
            Ideas, plans and specs in one place, whichever repository you are in. Type / in a note for
            headings, lists, to-dos, tables, pictures, code and more.
          </p>
        </PageIntro>
        {may ? null : <MemberNotice has={all.length > 0} />}
        {mobile ? newButton : null}
        {all.length > 3 ? (
          <TextInput
            type="search"
            size={mobile ? 'touch' : 'md'}
            aria-label="Search notes"
            placeholder="Search notes"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="max-w-[420px]"
          />
        ) : null}
        {all.length === 0 ? (
          may ? (
            <p className="m-0 text-ink-muted">No notes yet. Start one with New note.</p>
          ) : null
        ) : (
          <ul aria-label="Notes" className="m-0 flex list-none flex-col border-t border-line p-0">
            {rows.map(({ note, words }) => (
              <li key={note.id}>
                <Link
                  to="/notes/$noteId"
                  params={{ noteId: note.id }}
                  className="flex min-h-16 flex-col justify-center gap-0.5 border-b border-line-subtle px-1 py-3 text-ink no-underline hover:bg-surface-raised"
                >
                  <span className="flex items-baseline gap-3">
                    <span className="min-w-0 grow truncate font-medium">{noteTitle(note)}</span>
                    <Spec className="shrink-0">
                      {s.people[note.ownerId]?.name ?? ''} · {day(note.updatedAt)}
                    </Spec>
                  </span>
                  {words ? (
                    <span className="truncate text-[13px] leading-5 text-ink-muted">{words}</span>
                  ) : null}
                </Link>
              </li>
            ))}
            {rows.length === 0 ? (
              <li className="py-3 text-ink-muted">No note matches “{query.trim()}”.</li>
            ) : null}
          </ul>
        )}
      </div>
    </Page>
  )
}

/** The title over a page: one line that grows, saved a moment after typing stops. */
function TitleField({ note, readOnly, onEnter }: { note: Note; readOnly: boolean; onEnter: () => void }) {
  const client = useClient()
  const [value, setValue] = useState(note.title)
  const box = useRef<HTMLTextAreaElement>(null)
  const typed = useRef(false)
  // A title changed elsewhere shows here, unless this one is being typed.
  useEffect(() => {
    if (!typed.current) setValue(note.title)
  }, [note.title])
  useEffect(() => {
    if (!typed.current) return
    const t = setTimeout(() => {
      typed.current = false
      void renameNote(client, note.id, value).catch(() => {})
    }, 400)
    return () => clearTimeout(t)
  }, [value, client, note.id])
  // Leaving the page with a title half typed still saves it.
  const latest = useRef(value)
  latest.current = value
  useEffect(
    () => () => {
      if (typed.current) void renameNote(client, note.id, latest.current).catch(() => {})
    },
    [client, note.id],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text
  useEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [value])
  return (
    <textarea
      ref={box}
      rows={1}
      aria-label="Title"
      placeholder="Untitled"
      readOnly={readOnly}
      value={value}
      onChange={(e) => {
        typed.current = true
        setValue(e.target.value.replace(/\n/g, ' '))
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === 'ArrowDown') {
          e.preventDefault()
          onEnter()
        }
      }}
      className="m-0 block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[32px] leading-10 font-semibold text-ink shadow-none! outline-none placeholder:text-ink-muted"
    />
  )
}

/**
 * One note: its title, its page, its comments, and the ways to share it and take it elsewhere. Someone the note
 * is shared with (a guest) gets the same page under a plain bar, as far as their role goes.
 */
export function NotePage({ noteId }: { noteId: string }) {
  const s = useAstraState()
  const client = useClient()
  const navigate = useNavigate()
  const { layout } = usePlatform()
  const { online, relay } = useConnectivity()
  const mobile = layout === 'mobile'
  const host = useHost()
  const guest = guestOf(client)
  const note = s.notes[noteId]
  /** Writes notes in this workspace: shares, duplicates and deletes. */
  const member = !guest && mayWriteNotes(s)
  const may = mayOnNote(client, noteId, 'edit')
  const openComments = noteComments(s, noteId).filter((c) => !c.resolved).length
  // A guest who may only read has no comments to see, unless signing in would let them comment.
  const seesComments = guest ? roleAllows(guest.role, 'comment') || guest.signInFor !== null : true
  const [commenting, setCommenting] = useState(false)
  const [target, setTarget] = useState<string | null>(null)
  const [sharing, setSharing] = useState(false)
  const shareMenu = usePopover()
  const editor = useRef<NoteEditorHandle>(null)
  const nodes = useNoteNodes(noteId)
  const [pending, setPending] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [inserting, setInserting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const exportMenu = usePopover()
  const moreMenu = usePopover()

  if (!note) return <PageNotFound />
  const title = noteTitle(note)

  // What is on the page right now, typing included.
  const current = (): PmNode[] => {
    editor.current?.flush()
    return noteBlocks(client.getState(), noteId).map((b) => parseBlock(b.body))
  }
  const save = (ext: string, type: string, text: string) => {
    exportMenu.setOpen(false)
    if (!downloadFile(noteFileName(title, ext), text, type))
      setNotice('This device cannot save files from here.')
  }
  const exports = [
    {
      label: 'Markdown',
      hint: '.MD',
      run: () => save('md', 'text/markdown', noteMarkdown(title, current())),
    },
    { label: 'HTML', hint: '.HTML', run: () => save('html', 'text/html', noteHtml(title, current())) },
    {
      label: 'PDF',
      hint: 'PRINT',
      run: () => {
        exportMenu.setOpen(false)
        if (!printHtml(noteHtml(title, current())))
          setNotice('This device cannot print. Export HTML and print it from a browser.')
      },
    },
  ]

  const unsent = client instanceof SharedNoteClient && client.unsent
  const status =
    pending || (unsent && online)
      ? { tone: 'working' as const, words: 'Saving' }
      : guest && !online
        ? { tone: 'idle' as const, words: 'Out of reach. What you change is kept and sent when it is back' }
        : relay === 'connected'
          ? { tone: 'success' as const, words: 'Synced' }
          : !online
            ? { tone: 'idle' as const, words: 'Saved on this device. Syncs when you are back online' }
            : relay === 'disconnected'
              ? { tone: 'idle' as const, words: 'Saved on this device. Reconnecting' }
              : { tone: 'idle' as const, words: 'Saved on this device' }

  const commentOn = (blockId: string) => {
    setTarget(blockId)
    setCommenting(true)
  }
  const commentsPanel = (
    <NoteComments
      noteId={noteId}
      target={target}
      onTarget={setTarget}
      onShow={(blockId) => {
        if (mobile) setCommenting(false)
        editor.current?.showBlock(blockId)
      }}
      onSignIn={host.noteSignIn}
    />
  )

  const actions = (
    <>
      {guest && !guest.signedIn && host.noteSignIn ? (
        <Button variant="primary" size="sm" onClick={host.noteSignIn}>
          Sign in
        </Button>
      ) : null}
      {seesComments ? (
        <Button
          variant={commenting ? 'outline' : 'text'}
          size="sm"
          aria-pressed={commenting}
          aria-label={`Comments, ${openComments} open`}
          onClick={() => {
            // The block the cursor is in is what a new comment is about, until told otherwise.
            if (!commenting) setTarget(editor.current?.selectedBlock() ?? null)
            setCommenting((c) => !c)
          }}
        >
          Comments{openComments > 0 ? ` ${openComments}` : ''}
        </Button>
      ) : null}
      {member ? (
        <div ref={shareMenu.ref} className="relative">
          <Button
            variant="outline"
            size="sm"
            aria-haspopup="dialog"
            aria-expanded={mobile ? sharing : shareMenu.open}
            onClick={() => (mobile ? setSharing(true) : shareMenu.setOpen((o) => !o))}
          >
            {noteIsShared(s, noteId) ? 'Shared' : 'Share'}
          </Button>
          {shareMenu.open && !mobile ? (
            <div
              role="dialog"
              aria-label="Share this note"
              className={cx(popoverClass, 'top-9 right-0 w-[420px] gap-4 p-5')}
            >
              <Eyebrow>Share this note</Eyebrow>
              <ShareNote noteId={noteId} />
            </div>
          ) : null}
        </div>
      ) : null}
      {mobile && member ? null : (
        <div ref={exportMenu.ref} className="relative">
          <Button
            variant="outline"
            size="sm"
            aria-haspopup="menu"
            aria-expanded={exportMenu.open}
            onClick={() => exportMenu.setOpen((o) => !o)}
          >
            Export
          </Button>
          {exportMenu.open ? (
            <div role="menu" aria-label="Export" className={cx(popoverClass, 'top-9 right-0 w-52 py-1')}>
              {exports.map((x) => (
                <button key={x.label} type="button" role="menuitem" className={menuItemClass} onClick={x.run}>
                  <span className="grow">{x.label}</span>
                  <Spec>{x.hint}</Spec>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      )}
      {member ? (
        <div ref={moreMenu.ref} className="relative">
          <Button
            variant="text"
            size="sm"
            aria-label="More for this note"
            aria-haspopup="menu"
            aria-expanded={moreMenu.open}
            onClick={() => {
              setConfirming(false)
              moreMenu.setOpen((o) => !o)
            }}
          >
            More
          </Button>
          {moreMenu.open ? (
            <div
              role="menu"
              aria-label="More for this note"
              className={cx(popoverClass, 'top-9 right-0 w-56 py-1')}
            >
              {/* A phone's bar has no room for Export beside Share: its formats are here. */}
              {mobile
                ? exports.map((x) => (
                    <button
                      key={x.label}
                      type="button"
                      role="menuitem"
                      className={menuItemClass}
                      onClick={() => {
                        moreMenu.setOpen(false)
                        x.run()
                      }}
                    >
                      <span className="grow">Export {x.label}</span>
                      <Spec>{x.hint}</Spec>
                    </button>
                  ))
                : null}
              <button
                type="button"
                role="menuitem"
                className={menuItemClass}
                onClick={async () => {
                  moreMenu.setOpen(false)
                  editor.current?.flush()
                  const copy = await duplicateNote(client, noteId)
                  if (copy) void navigate({ to: '/notes/$noteId', params: { noteId: copy } })
                }}
              >
                Duplicate
              </button>
              <button
                type="button"
                role="menuitem"
                className={cx(menuItemClass, confirming && 'text-danger')}
                onClick={async () => {
                  if (!confirming) return setConfirming(true)
                  moreMenu.setOpen(false)
                  await deleteNote(client, noteId)
                  void navigate({ to: '/notes' })
                }}
              >
                {confirming ? 'Delete for everyone?' : 'Delete'}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )

  const crumb = (
    <span className="flex min-w-0 items-center gap-2 text-label uppercase">
      <Link to="/notes" className="text-ink-muted no-underline hover:text-ink">
        Notes
      </Link>
      <span aria-hidden="true" className="text-ink-muted">
        /
      </span>
      <span className="truncate">{title}</span>
    </span>
  )

  return (
    <Page
      header={
        guest ? (
          // A guest has no workspace to move around in: the bar says where they are and holds the page's actions.
          <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line px-4">
            <span className="text-label font-semibold tracking-[0.14em] uppercase">Astra</span>
            <Spec className="min-w-0 grow truncate">
              SHARED NOTE · {noteRoleLabel(guest.role).toUpperCase()}
            </Spec>
            <div className="flex shrink-0 items-center gap-1">{actions}</div>
          </header>
        ) : mobile ? (
          <BackBar
            title="Note"
            to="/notes"
            trailing={<div className="flex items-center gap-1">{actions}</div>}
          />
        ) : (
          <AppHeader lead={crumb} actions={actions} />
        )
      }
    >
      <div className="flex min-w-0 grow items-stretch">
        <div
          className={cx(
            'flex min-w-0 grow flex-col',
            // The block handles sit in the left margin (pl-12 below), so both sides come to 64px.
            mobile ? 'px-4 pt-5' : 'mx-auto w-full max-w-[1080px] pt-12 pr-16 pl-4',
          )}
        >
          <div className={cx('flex flex-col gap-2 pb-4', mobile ? '' : 'pl-12')}>
            {may || guest ? null : (
              <div className="pb-4">
                <MemberNotice has />
              </div>
            )}
            <TitleField note={note} readOnly={!may} onEnter={() => editor.current?.focus('start')} />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Spec>
                {guest ? '' : `${s.people[note.ownerId]?.name ?? 'Someone'} · `}Edited {day(note.updatedAt)}
              </Spec>
              {may ? (
                <Status tone={status.tone}>{status.words}</Status>
              ) : (
                <Status tone="idle">
                  {guest && guest.role === 'comment' ? 'Read and comment' : 'Read only'}
                </Status>
              )}
            </div>
            {notice ? (
              <p role="alert" className="m-0 text-[13px] text-ink-muted">
                {notice}
              </p>
            ) : null}
          </div>
          <Suspense
            fallback={
              // The words are on screen while the editor loads.
              <div
                className={cx(
                  'flex flex-col gap-2 pt-[3px] text-body leading-6 text-ink-muted',
                  mobile ? '' : 'pl-12',
                )}
              >
                {nodes.slice(0, 12).map((n, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a static preview
                  <p key={i} className="m-0">
                    {plainText(n)}
                  </p>
                ))}
              </div>
            }
          >
            <NoteEditor
              key={noteId}
              ref={editor}
              noteId={noteId}
              readOnly={!may}
              touch={mobile}
              onPending={setPending}
              onComment={seesComments && mayOnNote(client, noteId, 'comment') ? commentOn : undefined}
              className="grow"
            />
          </Suspense>
        </div>
        {commenting && seesComments && !mobile ? (
          <aside className="w-80 shrink-0 border-l border-line px-5 pt-12 pb-8">{commentsPanel}</aside>
        ) : null}
      </div>
      {mobile ? (
        <>
          <MobileSheet
            title="Comments"
            open={commenting && seesComments}
            onClose={() => setCommenting(false)}
          >
            {commentsPanel}
          </MobileSheet>
          <MobileSheet title="Share this note" open={sharing} onClose={() => setSharing(false)}>
            <ShareNote noteId={noteId} touch />
          </MobileSheet>
        </>
      ) : null}
      {mobile && may ? (
        <>
          <div className="sticky bottom-0 border-t border-line bg-surface px-4 py-2 pb-[max(8px,env(safe-area-inset-bottom))]">
            <Button variant="outline" size="touchSm" className="w-full" onClick={() => setInserting(true)}>
              Add a block
            </Button>
          </div>
          <MobileSheet title="Add a block" open={inserting} onClose={() => setInserting(false)}>
            <ul className="m-0 flex list-none flex-col p-0">
              {BLOCK_CHOICES.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    className="flex min-h-12 w-full flex-col justify-center border-0 border-b border-line-subtle bg-transparent px-0 py-1 text-left"
                    onClick={() => {
                      setInserting(false)
                      editor.current?.insert(c)
                    }}
                  >
                    <span className="text-ink">{c.name}</span>
                    <span className="text-[13px] leading-5 text-ink-muted">{c.hint}</span>
                  </button>
                </li>
              ))}
            </ul>
          </MobileSheet>
        </>
      ) : null}
    </Page>
  )
}

/** What a guest sees in place of a note they can't open (yet). */
function GuestGate({
  title,
  children,
  action,
}: {
  title: string
  children: ReactNode
  action?: { label: string; run: () => void }
}) {
  return (
    <main className="flex min-h-full grow flex-col items-center justify-center gap-4 p-8 text-center">
      <span className="text-label font-semibold tracking-[0.14em] uppercase">Astra</span>
      <Eyebrow>Shared note</Eyebrow>
      <h1 className="m-0 text-[24px] leading-8 font-semibold">{title}</h1>
      <p className="m-0 max-w-[440px] text-ink-muted">{children}</p>
      {action ? (
        <Button variant="primary" onClick={action.run}>
          {action.label}
        </Button>
      ) : null}
    </main>
  )
}

/** The whole screen of someone who opened a shared note's link: that note, or why it isn't here. */
export function SharedNote() {
  const client = useClient()
  const s = useAstraState()
  const host = useHost()
  const guest = guestOf(client)
  if (!guest) return <PageNotFound />
  if (guest.status === 'open' && s.notes[guest.noteId]) return <NotePage noteId={guest.noteId} />
  const signIn = host.noteSignIn ? { label: 'Sign in', run: host.noteSignIn } : undefined
  switch (guest.status) {
    case 'signInRequired':
      return (
        <GuestGate title="Sign in to open this note" action={signIn}>
          This note is shared with people who sign in to Astra. Sign in, and it opens for you.
        </GuestGate>
      )
    case 'unreachable':
      return (
        <GuestGate
          title="The note could not be reached"
          action={
            client instanceof SharedNoteClient
              ? { label: 'Try again', run: () => void client.refresh() }
              : undefined
          }
        >
          Check your connection. The note opens as soon as the sync server answers.
        </GuestGate>
      )
    case 'loading':
      return <GuestGate title="Opening the note">One moment.</GuestGate>
    default:
      return (
        <GuestGate title="This link does not open a note">
          The link may have been turned off, or the note deleted. Ask whoever sent it for a new one.
        </GuestGate>
      )
  }
}
