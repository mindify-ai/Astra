// Sharing a note with people outside the workspace, and the comments on it. A link is a `noteShare` the note's
// workspace syncs like anything else; the sync server is what holds a guest to their role (docs/PROTOCOL.md,
// "Sharing a note").

import {
  addNoteComment,
  deleteNoteComment,
  guestOf,
  mayManageComment,
  mayOnNote,
  NOTE_ROLES,
  type NoteComment,
  type NoteRole,
  noteBlocks,
  noteComments,
  noteLink,
  notePeople,
  noteRoleLabel,
  noteShareCode,
  noteShareUrl,
  removeNoteShare,
  resolveNoteComment,
  setNoteLink,
  setNoteShareRole,
} from '@astra/client'
import { Avatar, Button, cx, Eyebrow, fieldLabelClass, Select, Spec, TextArea, TextInput } from '@astra/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAstraState, useClient, useConnectivity, useHost } from '../context'
import { excerpt, parseBlock } from './doc'

type LinkChoice = 'off' | 'invite' | 'public'

const LINK_CHOICES: { value: LinkChoice; label: string; says: string }[] = [
  { value: 'off', label: 'Off', says: 'Only people in this workspace can open this note.' },
  {
    value: 'invite',
    label: 'People who sign in',
    says: 'Whoever opens the link signs in to Astra first, and is listed here by name.',
  },
  {
    value: 'public',
    label: 'Anyone with the link',
    says: 'Anyone can read it without an account. Commenting and editing still need one.',
  },
]

const initialsOf = (name: string): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('') || '?'

/** Where the web app that opens shared notes lives: the host's word for it, else the sync server, else here. */
function useShareOrigin(): string {
  const host = useHost()
  return useMemo(() => {
    if (host.noteShareOrigin) return host.noteShareOrigin
    if (host.syncServer) {
      try {
        const u = new URL(host.syncServer)
        u.protocol = u.protocol === 'ws:' || u.protocol === 'http:' ? 'http:' : 'https:'
        return u.origin
      } catch {
        /* not an address: fall through */
      }
    }
    return typeof location === 'undefined' ? 'https://localhost' : location.origin
  }, [host.noteShareOrigin, host.syncServer])
}

function RoleSelect({
  value,
  onChange,
  label,
  size = 'sm',
}: {
  value: NoteRole
  onChange: (role: NoteRole) => void
  label: string
  size?: 'sm' | 'touch'
}) {
  return (
    <Select
      size={size}
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as NoteRole)}
    >
      {NOTE_ROLES.map((r) => (
        <option key={r} value={r}>
          {noteRoleLabel(r)}
        </option>
      ))}
    </Select>
  )
}

/** The share panel's contents: the link (off, sign-in, anyone), its role, and the people it let in. */
export function ShareNote({ noteId, touch = false }: { noteId: string; touch?: boolean }) {
  const s = useAstraState()
  const client = useClient()
  const host = useHost()
  const origin = useShareOrigin()
  const { relay } = useConnectivity()
  const link = noteLink(s, noteId)
  const people = notePeople(s, noteId)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The role a link starts with, remembered while the link is off.
  const [role, setRole] = useState<NoteRole>(link?.role ?? 'view')
  const choice: LinkChoice = link ? (link.scope === 'public' ? 'public' : 'invite') : 'off'
  const url = link ? noteShareUrl(origin, noteShareCode(s.workspaceId, link)) : ''
  const size = touch ? 'touch' : 'sm'

  const run = (work: Promise<unknown>) => {
    setError(null)
    work.catch((e: unknown) => setError(e instanceof Error ? e.message : 'That did not work.'))
  }
  const choose = (next: LinkChoice, nextRole = link?.role ?? role) => {
    setCopied(false)
    run(setNoteLink(client, noteId, next === 'off' ? null : { scope: next, role: nextRole }))
  }
  const copy = async () => {
    try {
      if (host.copy) await host.copy(url)
      else await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      setError('Could not copy. Select the link and copy it yourself.')
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <label htmlFor="note-link-scope" className={fieldLabelClass}>
          Link
        </label>
        <div className="flex gap-2">
          <Select
            id="note-link-scope"
            size={size}
            className="min-w-0 grow"
            value={choice}
            onChange={(e) => choose(e.target.value as LinkChoice)}
          >
            {LINK_CHOICES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </Select>
          {link ? (
            <RoleSelect
              size={size}
              label="What people with the link can do"
              value={link.role}
              onChange={(r) => {
                setRole(r)
                choose(choice, r)
              }}
            />
          ) : null}
        </div>
        <p className="m-0 text-[13px] leading-5 text-ink-muted">
          {LINK_CHOICES.find((c) => c.value === choice)?.says}
        </p>
      </div>
      {link ? (
        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            <TextInput
              size={size}
              mono
              readOnly
              aria-label="Link to this note"
              className="min-w-0 grow"
              value={url}
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button variant="primary" size={touch ? 'touchSm' : 'sm'} onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy link'}
            </Button>
          </div>
          {relay === 'connected' ? null : (
            <Spec>
              {relay === 'disabled'
                ? 'The link opens once this workspace syncs'
                : 'The link opens once this note has synced'}
            </Spec>
          )}
        </div>
      ) : null}
      {people.length > 0 ? (
        <div className="flex flex-col gap-2">
          <Eyebrow>People with access</Eyebrow>
          <ul className="m-0 flex list-none flex-col p-0">
            {people.map((p) => {
              const name = p.personName ?? 'Someone'
              return (
                <li key={p.id} className="flex items-center gap-3 border-t border-line-subtle py-2">
                  <Avatar initials={initialsOf(name)} size={24} />
                  <span className="min-w-0 grow truncate text-body-sm">{name}</span>
                  <RoleSelect
                    size={size}
                    label={`What ${name} can do`}
                    value={p.role}
                    onChange={(r) => run(setNoteShareRole(client, p.id, r))}
                  />
                  <Button
                    variant="text"
                    size="sm"
                    aria-label={`Remove ${name}`}
                    onClick={() => run(removeNoteShare(client, p.id))}
                  >
                    Remove
                  </Button>
                </li>
              )
            })}
          </ul>
          {link?.scope === 'invite' ? (
            <p className="m-0 text-[13px] leading-5 text-ink-muted">
              Someone you remove can open the link again while it is on. Turn the link off to keep them out.
            </p>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="m-0 text-[13px] text-danger">
          {error}
        </p>
      ) : null}
    </div>
  )
}

const when = (iso: string): string => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

function CommentRow({
  comment,
  about,
  onShow,
}: {
  comment: NoteComment
  /** The words of the block it is about; null for the note, '' when the block is gone. */
  about: string | null
  onShow?: () => void
}) {
  const client = useClient()
  const mine = mayManageComment(client, comment)
  return (
    <li
      className={cx(
        'flex flex-col gap-1.5 border-t border-line-subtle py-3',
        comment.resolved && 'opacity-60',
      )}
    >
      <div className="flex items-center gap-2">
        <Avatar initials={initialsOf(comment.authorName)} size={20} />
        <span className="min-w-0 truncate text-body-sm font-semibold">{comment.authorName}</span>
        <Spec className="ml-auto shrink-0">{when(comment.createdAt)}</Spec>
      </div>
      {about === null ? null : about ? (
        <button
          type="button"
          onClick={onShow}
          title="Show this block"
          className="truncate border-0 border-l-2 border-line-strong bg-transparent py-0 pr-0 pl-2 text-left text-[13px] leading-5 text-ink-muted hover:text-ink"
        >
          {about}
        </button>
      ) : (
        <span className="border-l-2 border-line-strong pl-2 text-[13px] leading-5 text-ink-muted">
          On a block that was removed
        </span>
      )}
      <p className="m-0 text-body-sm break-words whitespace-pre-wrap">{comment.body}</p>
      {mine ? (
        <div className="flex gap-3">
          <Button
            variant="text"
            size="sm"
            className="px-0"
            onClick={() => void resolveNoteComment(client, comment.id, !comment.resolved).catch(() => {})}
          >
            {comment.resolved ? 'Reopen' : 'Resolve'}
          </Button>
          <Button
            variant="text"
            size="sm"
            className="px-0"
            aria-label={`Delete the comment by ${comment.authorName}`}
            onClick={() => void deleteNoteComment(client, comment.id).catch(() => {})}
          >
            Delete
          </Button>
        </div>
      ) : null}
    </li>
  )
}

/**
 * A note's comments and the box to add one. `target` is the block the next comment is about (from a block's
 * menu, or the block the cursor was in), which the box shows and lets go of.
 */
export function NoteComments({
  noteId,
  target,
  onTarget,
  onShow,
  onSignIn,
}: {
  noteId: string
  target: string | null
  onTarget: (blockId: string | null) => void
  /** Shows a block on the page. */
  onShow: (blockId: string) => void
  /** A guest who has to sign in to comment: the way to. */
  onSignIn?: () => void
}) {
  const s = useAstraState()
  const client = useClient()
  const guest = guestOf(client)
  const may = mayOnNote(client, noteId, 'comment')
  const all = noteComments(s, noteId)
  const blocks = noteBlocks(s, noteId)
  const words = useMemo(
    () => new Map(blocks.map((b) => [b.id, excerpt([parseBlock(b.body)], 90) || 'A block without words'])),
    [blocks],
  )
  const [text, setText] = useState('')
  const [showResolved, setShowResolved] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const form = useRef<HTMLFormElement>(null)
  const open = all.filter((c) => !c.resolved)
  const resolved = all.length - open.length
  const shown = showResolved ? all : open

  // Picking a block to comment on puts the cursor in the box.
  useEffect(() => {
    if (target) form.current?.querySelector('textarea')?.focus()
  }, [target])

  const send = async () => {
    setError(null)
    try {
      const id = await addNoteComment(client, noteId, text, target)
      if (!id) return
      setText('')
      onTarget(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The comment was not added.')
    }
  }

  return (
    <section aria-label="Comments" className="flex min-h-0 flex-col gap-3">
      <div className="flex items-center gap-3">
        <Eyebrow>Comments</Eyebrow>
        <Spec>{open.length} OPEN</Spec>
        {resolved > 0 ? (
          <Button
            variant="text"
            size="sm"
            className="ml-auto px-0"
            aria-pressed={showResolved}
            onClick={() => setShowResolved((v) => !v)}
          >
            {showResolved ? 'Hide resolved' : `Show ${resolved} resolved`}
          </Button>
        ) : null}
      </div>
      {shown.length === 0 ? (
        <p className="m-0 text-[13px] leading-5 text-ink-muted">
          {may ? 'No comments yet. Say what you think of this note.' : 'No comments yet.'}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {shown.map((c) => (
            <CommentRow
              key={c.id}
              comment={c}
              about={c.blockId ? (words.get(c.blockId) ?? '') : null}
              onShow={c.blockId ? () => onShow(c.blockId as string) : undefined}
            />
          ))}
        </ul>
      )}
      {may ? (
        <form
          ref={form}
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          {target ? (
            <div className="flex items-center gap-2 border-l-2 border-signal pl-2 text-[13px] leading-5 text-ink-muted">
              <span className="min-w-0 grow truncate">On: {words.get(target) ?? 'a block'}</span>
              <Button variant="text" size="sm" className="px-0" onClick={() => onTarget(null)}>
                Whole note
              </Button>
            </div>
          ) : null}
          <TextArea
            aria-label="Add a comment"
            placeholder="Add a comment"
            className="min-h-20"
            value={text}
            maxLength={10_000}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void send()
              }
            }}
          />
          <div className="flex items-center gap-3">
            <Button type="submit" variant="primary" size="sm" disabled={!text.trim()}>
              Comment
            </Button>
            {error ? (
              <span role="alert" className="text-[13px] text-danger">
                {error}
              </span>
            ) : null}
          </div>
        </form>
      ) : guest && !guest.signedIn && guest.signInFor && onSignIn ? (
        <div className="flex flex-col items-start gap-2">
          <p className="m-0 text-[13px] leading-5 text-ink-muted">
            Sign in to Astra to comment on this note.
          </p>
          <Button variant="outline" size="sm" onClick={onSignIn}>
            Sign in
          </Button>
        </div>
      ) : null}
    </section>
  )
}
