// The page of a note: a block editor that keeps one `noteBlock` entity per top-level block. Typing changes the page
// at once; a moment later only the blocks that changed are written (on this device first, to the sync server when
// there is one). Blocks a teammate or another device changes arrive while the page is open and are merged in
// around the cursor.

import './editor.css'
import { type BlockDraft, type NoteBlock, noteBlocks, saveNoteBlocks } from '@astra/client'
import { cx, PlusIcon } from '@astra/ui'
import { type Editor, getSchema } from '@tiptap/core'
import type { Node as PmDocNode, Schema } from '@tiptap/pm/model'
import { NodeSelection } from '@tiptap/pm/state'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useAstraState, useClient } from '../context'
import { menuItemClass } from '../shell/Menu'
import { blockBody, type PmNode, parseBlock, plainText, safeHref } from './doc'
import { embedPdf } from './Embed'
import { noteExtensions, type SlashState, swapBlocks } from './extensions'
import { embedImage, isImageFile } from './image'
import type { BlockChoice } from './slash'
import { changedRange, reconcileDrafts, sameBlocks } from './sync'

/** How long after the last keystroke a page is written, and the longest it waits while typing goes on. */
const SAVE_AFTER_MS = 500
const SAVE_AT_MOST_MS = 2500

export interface NoteEditorHandle {
  /** Writes anything not yet written. */
  flush: () => void
  focus: (at?: 'start' | 'end') => void
  /** Puts a block where the cursor is (the phone's insert sheet). */
  insert: (choice: BlockChoice) => void
  /** The id of the block the cursor or selection is in, if it is in one. */
  selectedBlock: () => string | null
  /** Scrolls a block into view and marks it for a moment. False when the page has no such block. */
  showBlock: (blockId: string) => boolean
}

export interface NoteEditorProps {
  noteId: string
  /** Shows the page without letting it be changed (not an Astra Member). */
  readOnly?: boolean
  ref?: Ref<NoteEditorHandle>
  /** Says whether there are changes not yet written, for the page's status line. */
  onPending?: (pending: boolean) => void
  /** Touch layout: no drag handle, larger targets. */
  touch?: boolean
  /** Adds "Comment" to a block's menu; called with the block's id. */
  onComment?: (blockId: string) => void
  className?: string
}

let sharedSchema: Schema | null = null
/** The editor's schema, to check stored blocks against before an editor exists. */
const schemaOf = (): Schema => {
  sharedSchema ??= getSchema(
    noteExtensions({
      onChange: () => {},
      onKey: () => false,
      host: { pickImage: () => {}, pickPdf: () => {} },
    }),
  )
  return sharedSchema
}

/** A stored block as a node of `schema`, carrying its id. A body the schema refuses becomes a paragraph of its text. */
function nodeOf(schema: Schema, block: NoteBlock): PmDocNode {
  const json = parseBlock(block.body)
  try {
    const node = schema.nodeFromJSON({ ...json, attrs: { ...json.attrs, blockId: block.id } })
    node.check()
    return node
  } catch {
    const words = plainText(json)
    return (schema.nodes.paragraph as NonNullable<Schema['nodes'][string]>).create(
      { blockId: block.id },
      words ? schema.text(words) : null,
    )
  }
}

const isEmptyLine = (node: PmDocNode): boolean => node.type.name === 'paragraph' && node.content.size === 0

const isBlank = (doc: PmDocNode): boolean =>
  doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && doc.firstChild.content.size === 0

export function NoteEditor({
  noteId,
  readOnly = false,
  ref,
  onPending,
  touch = false,
  onComment,
  className,
}: NoteEditorProps) {
  const client = useClient()
  const s = useAstraState()
  const stored = noteBlocks(s, noteId)

  const [slash, setSlash] = useState<SlashState | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const slashNow = useRef<{ state: SlashState | null; index: number }>({ state: null, index: 0 })
  slashNow.current = { state: slash, index: slashIndex }
  const [notice, setNotice] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const pdfInput = useRef<HTMLInputElement>(null)
  const page = useRef<HTMLDivElement>(null)

  // What this editor believes is stored, each node's body as stored, and whether there is typing to write.
  const sync = useRef({
    known: [] as BlockDraft[],
    bodies: new WeakMap<PmDocNode, string>(),
    dirty: false,
    timer: 0 as unknown as ReturnType<typeof setTimeout>,
    since: 0,
  })
  const pendingCb = useRef(onPending)
  pendingCb.current = onPending

  const extensions = useMemo(
    () =>
      noteExtensions({
        onChange: (state) => {
          setSlash(state)
          if (!state || state.query !== slashNow.current.state?.query) setSlashIndex(0)
        },
        onKey: (event) => {
          const { state, index } = slashNow.current
          if (!state) return false
          if (event.key === 'Escape') {
            setSlash(null)
            return true
          }
          if (state.items.length === 0) return false
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const step = event.key === 'ArrowDown' ? 1 : -1
            setSlashIndex((index + step + state.items.length) % state.items.length)
            return true
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            state.choose(state.items[index] as BlockChoice)
            return true
          }
          return false
        },
        host: {
          pickImage: () => fileInput.current?.click(),
          pickPdf: () => pdfInput.current?.click(),
        },
      }),
    [],
  )

  // The page as it is stored when the editor opens. Later changes arrive through `pull`.
  const initial = useMemo(() => {
    const schema = schemaOf()
    const blocks = noteBlocks(client.getState(), noteId)
    return {
      blocks,
      content: blocks.length ? { type: 'doc', content: blocks.map((b) => nodeOf(schema, b).toJSON()) } : '',
    }
  }, [client, noteId])

  const bodyOf = useCallback((node: PmDocNode): string => {
    const { bodies } = sync.current
    let body = bodies.get(node)
    if (body === undefined) {
      body = blockBody(node.toJSON() as PmNode)
      bodies.set(node, body)
    }
    return body
  }, [])

  // The page as it would be stored. An empty last line the editor keeps for the cursor is not part of it until
  // something is typed there, so opening a note never writes to it.
  const draftsOf = useCallback(
    (doc: PmDocNode): BlockDraft[] => {
      const st = sync.current
      const now = noteBlocks(client.getState(), noteId)
      const drafts: BlockDraft[] = []
      if (now.length === 0 && isBlank(doc)) return drafts
      doc.forEach((node) => {
        if (node.attrs.blockId) drafts.push({ id: node.attrs.blockId as string, body: bodyOf(node) })
      })
      const last = doc.lastChild
      if (last && isEmptyLine(last) && drafts.length > 0) {
        const id = last.attrs.blockId as string
        if (!st.known.some((k) => k.id === id) && !now.some((b) => b.id === id)) drafts.pop()
      }
      return drafts
    },
    [client, noteId, bodyOf],
  )
  const draftsRef = useRef(draftsOf)
  draftsRef.current = draftsOf

  const flushRef = useRef<() => void>(() => {})
  const editor = useEditor(
    {
      extensions,
      content: initial.content,
      editable: !readOnly,
      editorProps: {
        attributes: {
          'aria-label': 'Note',
          'aria-multiline': 'true',
          role: 'textbox',
          spellcheck: 'true',
        },
        handlePaste: (_view, event) => {
          const files = [...(event.clipboardData?.files ?? [])].filter(isImageFile)
          if (files.length === 0) return false
          event.preventDefault()
          void addImages(files)
          return true
        },
        handleDrop: (view, event, _slice, moved) => {
          const files = [...((event as DragEvent).dataTransfer?.files ?? [])].filter(isImageFile)
          if (moved || files.length === 0) return false
          event.preventDefault()
          const at = view.posAtCoords({
            left: (event as DragEvent).clientX,
            top: (event as DragEvent).clientY,
          })
          void addImages(files, at?.pos)
          return true
        },
      },
      onCreate: ({ editor: e }) => {
        // Untouched blocks keep the exact text they are stored as, so opening a page never rewrites it.
        const { bodies } = sync.current
        e.state.doc.forEach((node, _offset, i) => {
          const block = initial.blocks[i]
          if (block && block.id === node.attrs.blockId) bodies.set(node, block.body)
        })
        sync.current.known = initial.blocks.map(({ id, body }) => ({ id, body }))
      },
      onUpdate: ({ transaction, editor: e }) => {
        if (transaction.getMeta('remote')) return
        const st = sync.current
        if (!st.dirty) {
          // The editor tidying up after itself (an id for a block, a last line for the cursor) is not an edit.
          const drafts = draftsRef.current(e.state.doc)
          if (
            drafts.length === st.known.length &&
            drafts.every((d, i) => d.id === st.known[i]?.id && d.body === st.known[i]?.body)
          )
            return
          st.dirty = true
          st.since = Date.now()
          pendingCb.current?.(true)
        }
        clearTimeout(st.timer)
        if (Date.now() - st.since >= SAVE_AT_MOST_MS) flushRef.current()
        else st.timer = setTimeout(() => flushRef.current(), SAVE_AFTER_MS)
      },
      onBlur: () => flushRef.current(),
    },
    [noteId],
  )

  const flush = useCallback(() => {
    const st = sync.current
    clearTimeout(st.timer)
    if (!st.dirty || !editor || editor.isDestroyed) return
    st.dirty = false
    pendingCb.current?.(false)
    if (readOnly) return
    const now = noteBlocks(client.getState(), noteId)
    const drafts = draftsOf(editor.state.doc)
    const pageNow = reconcileDrafts(new Map(st.known.map((k) => [k.id, k.body])), now, drafts)
    st.known = pageNow
    saveNoteBlocks(client, noteId, pageNow).then(
      (r) => {
        if (r.skipped.length)
          setNotice('A block is too large to keep. Make its picture smaller and try again.')
      },
      (e: unknown) => setNotice(e instanceof Error ? e.message : 'This note could not be saved.'),
    )
  }, [client, editor, noteId, readOnly, draftsOf])
  flushRef.current = flush

  // Blocks changed in the workspace (a teammate, another device, an undo of ours somewhere else): bring the page
  // in line, replacing only the run of blocks that differs so the cursor and everything around it stay put.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `stored` is the trigger; the freshest state is read inside
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const st = sync.current
    if (st.dirty) flush()
    const now = noteBlocks(client.getState(), noteId)
    if (sameBlocks(st.known, now)) return
    const doc = editor.state.doc
    st.known = now.map(({ id, body }) => ({ id, body }))
    if (now.length === 0 && isBlank(doc)) return
    const have = new Map<string, PmDocNode>()
    const old: PmDocNode[] = []
    doc.forEach((node) => {
      old.push(node)
      if (node.attrs.blockId) have.set(node.attrs.blockId as string, node)
    })
    const schema = editor.schema
    const next = now.map((b) => {
      const mine = have.get(b.id)
      if (mine && bodyOf(mine) === b.body) return mine
      const node = nodeOf(schema, b)
      st.bodies.set(node, b.body)
      return node
    })
    // The empty last line the cursor may be on stays, though it is not stored.
    const last = doc.lastChild
    if (last && isEmptyLine(last) && !now.some((b) => b.id === last.attrs.blockId)) next.push(last)
    if (next.length === 0)
      next.push((schema.nodes.paragraph as NonNullable<Schema['nodes'][string]>).create())
    const [start, endOld, endNew] = changedRange(old, next)
    if (start === endOld && start === endNew) return
    let from = 0
    for (let i = 0; i < start; i++) from += (old[i] as PmDocNode).nodeSize
    let to = from
    for (let i = start; i < endOld; i++) to += (old[i] as PmDocNode).nodeSize
    const tr = editor.state.tr.replaceWith(from, to, next.slice(start, endNew))
    editor.view.dispatch(tr.setMeta('addToHistory', false).setMeta('remote', true))
  }, [stored, editor])

  useEffect(() => {
    editor?.setEditable(!readOnly)
  }, [editor, readOnly])

  // Nothing typed is lost to closing the page, switching notes or putting the app away.
  useEffect(() => {
    const save = () => flushRef.current()
    const onHide = () => {
      if (document.visibilityState === 'hidden') save()
    }
    window.addEventListener('pagehide', save)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('pagehide', save)
      document.removeEventListener('visibilitychange', onHide)
      save()
    }
  }, [])

  async function addImages(files: File[], at?: number) {
    if (!editor) return
    setNotice(null)
    for (const file of files) {
      try {
        const img = await embedImage(file)
        const alt = file.name.replace(/\.[^.]+$/, '')
        const node = { type: 'image', attrs: { ...img, alt } }
        // With a block selected (an embed just made), the picture goes after it, not in its place.
        const selection = editor.state.selection
        const where = at ?? (selection instanceof NodeSelection ? selection.to : undefined)
        if (where !== undefined) editor.chain().focus().insertContentAt(where, node).run()
        else editor.chain().focus().insertContent(node).run()
      } catch (e) {
        setNotice(e instanceof Error ? e.message : 'The picture could not be added.')
      }
    }
  }

  useImperativeHandle(
    ref,
    () => ({
      flush: () => flushRef.current(),
      focus: (at = 'end') => void editor?.commands.focus(at),
      insert: (choice) => {
        if (editor)
          choice.run(editor, {
            pickImage: () => fileInput.current?.click(),
            pickPdf: () => pdfInput.current?.click(),
          })
      },
      selectedBlock: () => {
        if (!editor || editor.isDestroyed) return null
        // A cursor nobody put there (a page just opened) is not a choice of block.
        if (editor.state.selection.empty && !editor.isFocused) return null
        const { $from } = editor.state.selection
        const node = $from.depth === 0 ? $from.nodeAfter : $from.node(1)
        return typeof node?.attrs.blockId === 'string' ? node.attrs.blockId : null
      },
      showBlock: (blockId) => {
        if (!editor || editor.isDestroyed) return false
        let at = -1
        editor.state.doc.forEach((node, offset) => {
          if (node.attrs.blockId === blockId) at = offset
        })
        const dom = at < 0 ? null : editor.view.nodeDOM(at)
        if (!(dom instanceof HTMLElement)) return false
        dom.scrollIntoView({ block: 'center', behavior: 'smooth' })
        dom.classList.add('note-block-shown')
        setTimeout(() => dom.classList.remove('note-block-shown'), 1600)
        return true
      },
    }),
    [editor],
  )

  return (
    <div ref={page} className={cx('note-page', touch ? 'pl-0' : 'pl-12', className)}>
      <EditorContent editor={editor} />
      {editor && !readOnly ? (
        <>
          {touch ? null : <BlockHandle editor={editor} page={page} onComment={onComment} />}
          <FormatBar editor={editor} />
          {slash ? (
            <SlashList
              state={slash}
              index={slashIndex}
              onHover={setSlashIndex}
              onClose={() => setSlash(null)}
            />
          ) : null}
        </>
      ) : null}
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        aria-label="Add a picture"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ''
          void addImages(files)
        }}
      />
      <input
        ref={pdfInput}
        type="file"
        accept="application/pdf"
        hidden
        aria-label="Add a PDF"
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (!file || !editor) return
          setNotice(null)
          embedPdf(file).then(
            (src) => editor.chain().focus().setEmbed('pdf', { src, title: file.name }).run(),
            (err: unknown) => setNotice(err instanceof Error ? err.message : 'The PDF could not be added.'),
          )
        }}
      />
      {notice ? (
        <p role="alert" className="m-0 mt-3 flex items-center gap-3 border border-line px-3 py-2 text-[13px]">
          <span className="grow">{notice}</span>
          <button
            type="button"
            className="border-0 bg-transparent p-0 text-[13px] text-ink-muted underline hover:text-ink"
            onClick={() => setNotice(null)}
          >
            Dismiss
          </button>
        </p>
      ) : null}
    </div>
  )
}

/** Where a floating panel goes: under `rect` (above when there is no room), kept inside the window. */
function place(rect: DOMRect | null, width: number, height: number): { left: number; top: number } {
  if (!rect) return { left: 0, top: 0 }
  const vw = window.innerWidth
  const vh = window.innerHeight
  const left = Math.max(8, Math.min(rect.left, vw - width - 8))
  const below = rect.bottom + 6
  const top = below + height > vh - 8 && rect.top - height - 6 > 8 ? rect.top - height - 6 : below
  return { left, top }
}

const overlayClass = 'fixed z-50 border border-line bg-surface-overlay shadow-lg'

/** The "/" menu: the blocks that match what was typed, by group. */
function SlashList({
  state,
  index,
  onHover,
  onClose,
}: {
  state: SlashState
  index: number
  onHover: (i: number) => void
  onClose: () => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const height = Math.min(340, state.items.length * 44 + 56)
  const at = place(state.rect, 288, height)
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls when the choice moves
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [index])
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (!list.current?.contains(e.target as Node)) onClose()
    }
    window.addEventListener('mousedown', away)
    return () => window.removeEventListener('mousedown', away)
  }, [onClose])
  let group = ''
  return (
    <div
      ref={list}
      role="listbox"
      aria-label="Blocks"
      className={cx(overlayClass, 'flex max-h-[340px] w-72 flex-col overflow-y-auto py-1')}
      style={at}
    >
      {state.items.length === 0 ? (
        <p className="m-0 px-3 py-2 text-[13px] text-ink-muted">No block is called that.</p>
      ) : null}
      {state.items.map((item, i) => {
        const head = item.group !== group ? item.group : null
        group = item.group
        return (
          <div key={item.id} className="contents">
            {head && !state.query ? (
              <div className="px-3 pt-2 pb-1 font-mono text-spec text-ink-muted uppercase">{head}</div>
            ) : null}
            <button
              type="button"
              role="option"
              aria-selected={i === index}
              // Keeps the cursor in the page, so the block goes where the slash was.
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => onHover(i)}
              onClick={() => state.choose(item)}
              className={cx(
                'flex min-h-11 w-full shrink-0 items-center gap-3 border-0 px-3 py-1 text-left',
                i === index ? 'bg-surface-raised' : 'bg-transparent',
              )}
            >
              <span className="flex min-w-0 grow flex-col">
                <span className="truncate text-[13px] leading-5 font-medium text-ink">{item.name}</span>
                <span className="truncate text-[12px] leading-4 text-ink-muted">{item.hint}</span>
              </span>
              {item.shortcut ? (
                <span className="shrink-0 font-mono text-spec text-ink-muted">{item.shortcut}</span>
              ) : null}
            </button>
          </div>
        )
      })}
    </div>
  )
}

const MARKS: { mark: string; label: string; glyph: ReactNode; run: (e: Editor) => void }[] = [
  { mark: 'bold', label: 'Bold', glyph: <b>B</b>, run: (e) => e.chain().focus().toggleBold().run() },
  { mark: 'italic', label: 'Italic', glyph: <i>I</i>, run: (e) => e.chain().focus().toggleItalic().run() },
  {
    mark: 'underline',
    label: 'Underline',
    glyph: <u>U</u>,
    run: (e) => e.chain().focus().toggleUnderline().run(),
  },
  {
    mark: 'strike',
    label: 'Strikethrough',
    glyph: <s>S</s>,
    run: (e) => e.chain().focus().toggleStrike().run(),
  },
  {
    mark: 'code',
    label: 'Code',
    glyph: <span className="font-mono text-[12px]">{'<>'}</span>,
    run: (e) => e.chain().focus().toggleCode().run(),
  },
  {
    mark: 'highlight',
    label: 'Highlight',
    glyph: <span className="bg-warning-soft px-1">H</span>,
    run: (e) => e.chain().focus().toggleHighlight().run(),
  },
]

/** The bar over selected text: bold, italic, underline, strikethrough, code, highlight, and a link. */
function FormatBar({ editor }: { editor: Editor }) {
  const sel = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const { from, to, empty } = e.state.selection
      const text = !empty && !(e.state.selection instanceof NodeSelection) && !e.isActive('codeBlock')
      return {
        show: text && e.isFocused,
        from,
        to,
        active: MARKS.filter((m) => e.isActive(m.mark))
          .map((m) => m.mark)
          .join(' '),
        link: (e.getAttributes('link').href as string | undefined) ?? null,
      }
    },
  })
  const [linking, setLinking] = useState(false)
  const [href, setHref] = useState('')
  const [held, setHeld] = useState(false)
  // While the mouse is still selecting, the bar waits.
  useEffect(() => {
    const down = (e: MouseEvent) => setHeld(editor.view.dom.contains(e.target as Node))
    const up = () => setHeld(false)
    window.addEventListener('mousedown', down)
    window.addEventListener('mouseup', up)
    return () => {
      window.removeEventListener('mousedown', down)
      window.removeEventListener('mouseup', up)
    }
  }, [editor])
  const visible = (sel.show || linking) && !held
  useEffect(() => {
    if (!sel.show && !linking) setLinking(false)
  }, [sel.show, linking])
  if (!visible) return null
  let rect: DOMRect | null = null
  try {
    const a = editor.view.coordsAtPos(sel.from)
    const b = editor.view.coordsAtPos(sel.to)
    const top = Math.min(a.top, b.top)
    rect = new DOMRect(
      Math.min(a.left, b.left),
      top,
      Math.abs(b.left - a.left),
      Math.max(a.bottom, b.bottom) - top,
    )
  } catch {
    return null
  }
  const width = linking ? 320 : 248
  const left = Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 8))
  const top = rect.top - 44 > 8 ? rect.top - 44 : rect.bottom + 8
  const apply = () => {
    const url = safeHref(/^[a-z][a-z0-9+.-]*:/i.test(href.trim()) ? href : `https://${href.trim()}`)
    if (url && href.trim()) editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run()
    else editor.chain().focus().extendMarkRange('link').unsetLink().run()
    setLinking(false)
  }
  const button =
    'flex h-9 w-9 items-center justify-center border-0 bg-transparent p-0 text-[14px] hover:bg-surface-raised'
  return (
    <div
      role="toolbar"
      aria-label="Format"
      className={cx(overlayClass, 'flex h-9 items-stretch')}
      style={{ left, top, width }}
    >
      {linking ? (
        <form
          className="flex grow items-stretch"
          onSubmit={(e) => {
            e.preventDefault()
            apply()
          }}
        >
          <input
            // biome-ignore lint/a11y/noAutofocus: the field opens because the person asked for it
            autoFocus
            aria-label="Link address"
            placeholder="Paste or type a link"
            value={href}
            onChange={(e) => setHref(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setLinking(false)
                editor.commands.focus()
              }
            }}
            className="min-w-0 grow border-0 bg-transparent px-3 text-[13px] text-ink outline-none"
          />
          <button
            type="submit"
            className={cx(button, 'w-auto px-3 text-[12px] font-semibold tracking-[0.12em] uppercase')}
          >
            {href.trim() ? 'Link' : 'Remove'}
          </button>
        </form>
      ) : (
        <>
          {MARKS.map((m) => (
            <button
              key={m.mark}
              type="button"
              aria-label={m.label}
              title={m.label}
              aria-pressed={sel.active.split(' ').includes(m.mark)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => m.run(editor)}
              className={cx(button, sel.active.split(' ').includes(m.mark) ? 'text-signal' : 'text-ink')}
            >
              {m.glyph}
            </button>
          ))}
          <button
            type="button"
            aria-label="Link"
            title="Link"
            aria-pressed={sel.link !== null}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setHref(sel.link ?? '')
              setLinking(true)
            }}
            className={cx(
              button,
              'w-auto grow border-l border-line px-2 text-[12px] font-semibold tracking-[0.12em] uppercase',
              sel.link ? 'text-signal' : 'text-ink',
            )}
          >
            Link
          </button>
        </>
      )}
    </div>
  )
}

/** The block the pointer is over: its position in the page and where it is on screen. */
interface Hovered {
  pos: number
  top: number
}

/**
 * The handle beside the block under the pointer: "+" adds a block below it and opens the "/" menu; the grip drags
 * the block to another place, and a click on it opens the block's menu (move, duplicate, delete).
 */
function BlockHandle({
  editor,
  page,
  onComment,
}: {
  editor: Editor
  page: React.RefObject<HTMLDivElement | null>
  onComment?: (blockId: string) => void
}) {
  const [hover, setHover] = useState<Hovered | null>(null)
  const [menu, setMenu] = useState(false)
  const menuNow = useRef(menu)
  menuNow.current = menu
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = page.current
    if (!el) return
    let frame = 0
    const onMove = (e: MouseEvent) => {
      if (menuNow.current || box.current?.contains(e.target as Node)) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (editor.isDestroyed) return
        const view = editor.view
        const area = view.dom.getBoundingClientRect()
        if (e.clientY < area.top || e.clientY > area.bottom) return setHover(null)
        const at = view.posAtCoords({ left: area.left + 24, top: e.clientY })
        if (!at) return
        const $pos = view.state.doc.resolve(
          at.inside >= 0 && view.state.doc.resolve(at.inside).depth === 0 ? at.inside : at.pos,
        )
        const pos = $pos.depth === 0 ? $pos.pos : $pos.before(1)
        const dom = view.nodeDOM(pos)
        if (!(dom instanceof HTMLElement)) return
        const top = dom.getBoundingClientRect().top - el.getBoundingClientRect().top
        setHover((h) => (h && h.pos === pos && h.top === top ? h : { pos, top }))
      })
    }
    const onLeave = () => {
      if (!menuNow.current) setHover(null)
    }
    el.addEventListener('mousemove', onMove)
    el.addEventListener('mouseleave', onLeave)
    // Typing moves blocks under a still pointer; the handle comes back with the next move.
    const onType = () => {
      if (!menuNow.current) setHover(null)
    }
    editor.on('update', onType)
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('mousemove', onMove)
      el.removeEventListener('mouseleave', onLeave)
      editor.off('update', onType)
    }
  }, [editor, page])

  useEffect(() => {
    if (!menu) return
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setMenu(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false)
    }
    window.addEventListener('mousedown', away)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', away)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  if (!hover) return null
  const node = editor.state.doc.nodeAt(hover.pos)
  if (!node) return null
  const index = editor.state.doc.resolve(hover.pos).index(0)
  const last = editor.state.doc.childCount - 1
  const act = (run: () => void) => () => {
    run()
    setMenu(false)
    setHover(null)
  }
  const add = () => {
    const at = hover.pos + node.nodeSize
    editor
      .chain()
      .focus()
      .insertContentAt(at, { type: 'paragraph' })
      .setTextSelection(at + 1)
      .insertContent('/')
      .run()
    setHover(null)
  }
  const button =
    'flex h-6 w-5 items-center justify-center border-0 bg-transparent p-0 text-ink-muted hover:bg-surface-raised hover:text-ink'
  // Headings sit lower on their line than text does.
  const nudge = node.type.name === 'heading' ? ([0, 8, 5, 3][node.attrs.level as number] ?? 3) : 3
  return (
    <div ref={box} className="absolute left-0 z-10 flex items-center" style={{ top: hover.top + nudge }}>
      <button
        type="button"
        aria-label="Add a block below"
        title="Add a block below"
        onClick={add}
        className={button}
      >
        <PlusIcon size={14} />
      </button>
      <button
        type="button"
        draggable
        aria-label="Block menu. Drag to move the block"
        title="Drag to move. Click for more"
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu((m) => !m)}
        onDragStart={(e) => {
          const view = editor.view
          view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, hover.pos)))
          view.dragging = { slice: view.state.selection.content(), move: true }
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', node.textContent || ' ')
          const dom = view.nodeDOM(hover.pos)
          if (dom instanceof HTMLElement) e.dataTransfer.setDragImage(dom, 0, 0)
        }}
        onDragEnd={() => {
          editor.view.dragging = null
          setHover(null)
        }}
        className={cx(button, 'cursor-grab')}
      >
        <svg aria-hidden="true" width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
          <circle cx="2" cy="2" r="1.3" />
          <circle cx="8" cy="2" r="1.3" />
          <circle cx="2" cy="7" r="1.3" />
          <circle cx="8" cy="7" r="1.3" />
          <circle cx="2" cy="12" r="1.3" />
          <circle cx="8" cy="12" r="1.3" />
        </svg>
      </button>
      {menu ? (
        <div
          role="menu"
          aria-label="Block"
          className="absolute top-7 left-0 z-50 flex w-48 flex-col border border-line bg-surface-overlay py-1 shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            disabled={index === 0}
            className={cx(menuItemClass, 'disabled:text-ink-muted')}
            onClick={act(() => editor.view.dispatch(swapBlocks(editor.state, index - 1)))}
          >
            Move up
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={index === last}
            className={cx(menuItemClass, 'disabled:text-ink-muted')}
            onClick={act(() => editor.view.dispatch(swapBlocks(editor.state, index)))}
          >
            Move down
          </button>
          <button
            type="button"
            role="menuitem"
            className={menuItemClass}
            onClick={act(() =>
              // The copy gets an id of its own (extensions.ts, BlockIds).
              editor.view.dispatch(editor.state.tr.insert(hover.pos + node.nodeSize, node)),
            )}
          >
            Duplicate
          </button>
          {onComment && typeof node.attrs.blockId === 'string' ? (
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={act(() => onComment(node.attrs.blockId as string))}
            >
              Comment
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className={menuItemClass}
            onClick={act(() =>
              editor.view.dispatch(editor.state.tr.delete(hover.pos, hover.pos + node.nodeSize)),
            )}
          >
            Delete
          </button>
        </div>
      ) : null}
    </div>
  )
}
