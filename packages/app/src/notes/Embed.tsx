// Embeds: a web page, a YouTube video or a PDF, shown inside a note. A page or a video belongs to someone else's
// server, so it loads only when the reader asks (one click), in a sandboxed frame with no referrer; the note
// itself never fetches anything. A PDF is kept inside the note and drawn here, so it reads offline.

import { mergeAttributes, Node } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import { type NodeViewProps, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react'
import { lazy, Suspense, useState } from 'react'
import { useHost } from '../context'
import { type EmbedKind, embedLink, embedSource, safeFrameUrl, youtubeId } from './doc'

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    embed: {
      /** Puts an embed where the cursor is; without a source it shows the form that asks for one. */
      setEmbed: (kind: EmbedKind, attrs?: { src?: string; title?: string }) => ReturnType
    }
  }
}

// pdf.js loads when a note with a PDF is opened.
const PdfEmbed = lazy(() => import('./PdfEmbed').then((m) => ({ default: m.PdfEmbed })))

/** A PDF may be this long as a `data:` URL (about 1.9 MB of file), so its block still fits a note. */
export const MAX_PDF_CHARS = 2_600_000

/** A PDF file as a `data:` URL a note can hold. Rejects with a message a person can read. */
export function embedPdf(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.type !== 'application/pdf') return reject(new Error('This file is not a PDF.'))
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('The PDF could not be read.'))
    reader.onload = () => {
      const src = String(reader.result).replace(/^data:[^,]*,/, 'data:application/pdf;base64,')
      if (src.length > MAX_PDF_CHARS)
        reject(new Error('A note keeps PDFs up to about 1.9 MB. This one is larger.'))
      else resolve(src)
    }
    reader.readAsDataURL(file)
  })
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

const barClass = 'flex min-h-9 items-center gap-3 border-b border-line px-3'
const specClass = 'font-mono text-spec text-ink-muted uppercase'
const linkClass = 'border-0 bg-transparent p-0 text-[13px] text-ink-muted underline hover:text-ink'

function EmbedView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const host = useHost()
  const kind = node.attrs.kind as EmbedKind
  const source = embedSource(kind, node.attrs.src)
  const link = embedLink(kind, node.attrs.src)
  const title = (node.attrs.title as string | null) ?? null
  const [loaded, setLoaded] = useState(false)
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<string | null>(null)

  const submit = () => {
    const video = youtubeId(draft)
    const page = safeFrameUrl(
      /^[a-z][a-z0-9+.-]*:/i.test(draft.trim()) ? draft.trim() : `https://${draft.trim()}`,
    )
    if (video) updateAttributes({ kind: 'youtube', src: video })
    else if (kind === 'youtube') return setProblem('This is not a YouTube link.')
    else if (page && draft.trim()) updateAttributes({ kind: 'web', src: page })
    else return setProblem('Paste a link that starts with https://')
    // The person who pasted the link asked for it: show it at once.
    setLoaded(true)
  }
  const open = link ? (
    <a
      href={link}
      target="_blank"
      rel="noopener noreferrer"
      className={linkClass}
      onClick={(e) => {
        if (!host.openUrl) return
        e.preventDefault()
        host.openUrl(link)
      }}
    >
      Open
    </a>
  ) : null

  return (
    <NodeViewWrapper
      data-embed={kind}
      className={`note-embed ${selected ? 'is-selected' : ''}`}
      // The frame, not the page, takes typing and clicks inside it.
      contentEditable={false}
    >
      {!source ? (
        kind === 'pdf' || !editor.isEditable ? null : (
          <form
            className="flex flex-wrap items-center gap-2 p-3"
            onSubmit={(e) => {
              e.preventDefault()
              submit()
            }}
          >
            <span className={specClass}>{kind === 'youtube' ? 'YouTube video' : 'Web page'}</span>
            <input
              // biome-ignore lint/a11y/noAutofocus: the form appears because the person asked for an embed
              autoFocus
              aria-label={kind === 'youtube' ? 'YouTube link' : 'Page address'}
              placeholder={kind === 'youtube' ? 'Paste a YouTube link' : 'Paste a link, https://…'}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value)
                setProblem(null)
              }}
              className="h-8 min-w-48 grow rounded-sm border border-line-strong bg-surface px-2 text-[13px] text-ink"
            />
            <button
              type="submit"
              className="h-8 border border-line-strong bg-transparent px-3 text-[12px] font-semibold tracking-[0.12em] text-ink uppercase hover:border-ink"
            >
              Embed
            </button>
            {problem ? (
              <span role="alert" className="basis-full text-[13px] text-ink-muted">
                {problem}
              </span>
            ) : null}
          </form>
        )
      ) : kind === 'pdf' ? (
        <Suspense fallback={<div className="p-3 text-[13px] text-ink-muted">Opening the PDF…</div>}>
          <PdfEmbed src={source} name={title ?? 'PDF'} />
        </Suspense>
      ) : (
        <>
          <div className={barClass} data-drag-handle>
            <span className={specClass}>{kind === 'youtube' ? 'YouTube' : 'Web page'}</span>
            <span className="min-w-0 grow truncate text-[13px] text-ink-muted">
              {kind === 'youtube' ? (title ?? '') : hostOf(source)}
            </span>
            {open}
          </div>
          {loaded ? (
            <iframe
              title={title ?? (kind === 'youtube' ? 'YouTube video' : hostOf(source))}
              src={
                kind === 'youtube'
                  ? `https://www.youtube-nocookie.com/embed/${source}?autoplay=1&rel=0`
                  : source
              }
              sandbox={
                kind === 'youtube'
                  ? 'allow-scripts allow-same-origin allow-presentation allow-popups'
                  : 'allow-scripts allow-same-origin allow-forms allow-popups'
              }
              // YouTube refuses to play without knowing the page's origin; other pages are told nothing.
              referrerPolicy={kind === 'youtube' ? 'strict-origin' : 'no-referrer'}
              allow={kind === 'youtube' ? 'autoplay; encrypted-media; picture-in-picture; fullscreen' : ''}
              allowFullScreen={kind === 'youtube'}
              loading="lazy"
              className={
                kind === 'youtube' ? 'block aspect-video w-full border-0' : 'block h-[480px] w-full border-0'
              }
            />
          ) : (
            <button
              type="button"
              onClick={() => setLoaded(true)}
              className={`flex w-full flex-col items-center justify-center gap-2 border-0 bg-surface-sunken text-ink-muted hover:text-ink ${
                kind === 'youtube' ? 'aspect-video' : 'h-40'
              }`}
            >
              {kind === 'youtube' ? (
                <svg
                  aria-hidden="true"
                  width="44"
                  height="44"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.2"
                >
                  <path d="M3 3h18v18H3z" />
                  <path d="M10 8.5v7l6-3.5z" fill="currentColor" />
                </svg>
              ) : null}
              <span className="text-[12px] font-semibold tracking-[0.12em] uppercase">
                {kind === 'youtube' ? 'Play video' : 'Load page'}
              </span>
              <span className="max-w-[90%] truncate text-[12px]">
                {kind === 'youtube' ? 'Plays from youtube-nocookie.com' : `Loads ${hostOf(source)}`}
              </span>
            </button>
          )}
        </>
      )}
    </NodeViewWrapper>
  )
}

/** The embed block. Its source is checked for its kind wherever it is read (`doc.ts`). */
export const Embed = Node.create({
  name: 'embed',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: 'web', parseHTML: (el) => el.getAttribute('data-embed') },
      src: { default: null, parseHTML: (el) => el.getAttribute('data-src') },
      title: { default: null, parseHTML: (el) => el.getAttribute('data-title') },
    }
  },
  parseHTML() {
    return [{ tag: 'div[data-embed]' }]
  },
  renderHTML({ node, HTMLAttributes }) {
    // A copied embed carries its address; a PDF's own bytes stay out of the clipboard's HTML.
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-embed': node.attrs.kind,
        'data-src': node.attrs.kind === 'pdf' ? null : node.attrs.src,
        'data-title': node.attrs.title,
      }),
    ]
  },
  addNodeView() {
    return ReactNodeViewRenderer(EmbedView)
  },
  addCommands() {
    return {
      setEmbed:
        (kind, attrs = {}) =>
        ({ commands, state }) => {
          const node = {
            type: this.name,
            attrs: { kind, src: attrs.src ?? null, title: attrs.title ?? null },
          }
          // With a block selected (the embed just made), the new one goes after it, not in its place.
          return state.selection instanceof NodeSelection
            ? commands.insertContentAt(state.selection.to, node)
            : commands.insertContent(node)
        },
    }
  },
})
