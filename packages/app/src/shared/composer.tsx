import type { FilesHost } from '@astra/client'
import { AgentGlyph, cx, FileIcon, Spec } from '@astra/ui'
import {
  type KeyboardEvent,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useAstraState, useHost } from '../context'
import {
  activeDraftToken,
  activeToken,
  cut,
  type DraftChoice,
  type DraftCommand,
  harnessLabel,
  knownFiles,
  type Mention,
  matchDraftCommands,
  rank,
  type SlashCommand,
} from './harness'

/** Folders the file walk never enters. */
const SKIP = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
])
const WALK_LIMIT = 4000

/** Lists up to WALK_LIMIT files under `root`, breadth first (for `@` mentions and the Robotics screen). */
export async function walkFiles(files: FilesHost, root: string): Promise<string[]> {
  const out: string[] = []
  const queue = ['']
  while (queue.length > 0 && out.length < WALK_LIMIT) {
    const dir = queue.shift() ?? ''
    let entries: Awaited<ReturnType<FilesHost['list']>>
    try {
      entries = await files.list(root, dir)
    } catch {
      continue
    }
    for (const e of entries) {
      if (e.kind === 'dir') {
        if (!SKIP.has(e.name)) queue.push(e.path)
      } else out.push(e.path)
    }
  }
  return out
}

/**
 * Files to offer after `@` on this repository: the ones missions touched, plus (on the desktop app) the
 * repository's own files, read once the first time someone types `@`.
 */
function useMentionFiles(repoId: string | null): [string[], () => void] {
  const s = useAstraState()
  const host = useHost()
  const repo = repoId ? s.repositories[repoId] : undefined
  const { missions, results, messages, missionAgents } = s
  const known = useMemo(
    () => (repoId ? knownFiles({ missions, results, messages, missionAgents }, repoId) : []),
    [repoId, missions, results, messages, missionAgents],
  )
  const [disk, setDisk] = useState<string[] | null>(null)
  const started = useRef<string | null>(null)
  const root = repo?.path ?? null
  const load = useCallback(() => {
    if (!host.files || !root || started.current === root) return
    started.current = root
    void walkFiles(host.files, root).then(setDisk, () => setDisk([]))
  }, [host.files, root])
  const all = useMemo(() => (disk ? [...new Set([...known, ...disk])].sort() : known), [known, disk])
  return [all, load]
}

type Item =
  | { type: 'command'; key: string; command: SlashCommand }
  | { type: 'draft'; key: string; command: DraftCommand }
  | { type: 'choice'; key: string; choice: DraftChoice }
  | { type: 'mention'; key: string; mention: Mention }

/** What the buttons round a composer can do to it. */
export interface ComposerHandle {
  /** Puts the caret back in the text, at its end. */
  focus: () => void
  /** Types `text` at the caret, as a person would: `/` and `@` open their lists. */
  type: (text: string) => void
}

export interface ComposerProps {
  id?: string
  /** Accessible name, e.g. "Message". */
  label: string
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  disabled?: boolean
  placeholder?: string
  /** Offered after `/` at the start of the message, and sent as part of it. */
  commands?: SlashCommand[]
  /** Offered after `/` wherever a word can start, instead of `commands`: they act on the draft when picked. */
  draftCommands?: DraftCommand[]
  /** Agents (and anything else) offered after `@`, before files. */
  mentions: Mention[]
  /** Repository whose files are offered after `@`; null offers none. */
  repoId: string | null
  /** Called when someone picks an agent mention (to address that agent). */
  onPickMention?: (mention: Mention) => void
  className?: string
  /** No border of its own: the box around it carries the border and the focus. */
  bare?: boolean
  /** Which Enter submits: Enter alone, as in a chat, or with ⌘ or Ctrl where Enter is a new line. */
  submitOn?: 'enter' | 'modEnter'
  /** `below` opens the lists under the nearest positioned box, not over the text. */
  menu?: 'above' | 'below'
  /** The text's height in pixels before it scrolls. */
  maxHeight?: number
  textClassName?: string
  describedBy?: string
  handle?: Ref<ComposerHandle>
}

const listClass =
  'absolute left-0 z-40 flex max-h-80 flex-col overflow-y-auto border border-line bg-surface-overlay py-1 shadow-lg'
const aboveClass = 'bottom-full mb-1 w-full min-w-[280px] max-w-[560px]'
/** As wide as the box it hangs from, edge to edge with its border. */
const belowClass = 'top-full -left-px -right-px mt-1 max-sm:max-h-56'

const NO_COMMANDS: SlashCommand[] = []

/**
 * The chat prompt: a growing text area that sends on Enter (Shift+Enter breaks the line) and completes `/`
 * commands and `@` mentions the way Claude Code and Codex do, from a list under the caret.
 */
export function Composer({
  id,
  label,
  value,
  onChange,
  onSubmit,
  disabled,
  placeholder,
  commands = NO_COMMANDS,
  draftCommands,
  mentions,
  repoId,
  onPickMention,
  className,
  bare = false,
  submitOn = 'enter',
  menu = 'above',
  maxHeight = 200,
  textClassName,
  describedBy,
  handle,
}: ComposerProps) {
  const listId = useId()
  const ref = useRef<HTMLTextAreaElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const [caret, setCaret] = useState(0)
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [files, loadFiles] = useMentionFiles(repoId)

  // The list a button opened, so that leaving it without a pick takes the button's character away again.
  const typed = useRef<number | null>(null)

  const draft = !disabled && draftCommands ? activeDraftToken(value, caret, draftCommands) : null
  const plain = disabled ? null : activeToken(value, caret)
  const token = draft
    ? { trigger: '/' as const, query: draft.query, start: draft.start }
    : draftCommands && plain?.trigger === '/'
      ? null
      : plain
  const choosing = draft?.command ?? null
  const tokenKey = token ? `${token.trigger}${token.start}` : null
  const open = token !== null && tokenKey !== dismissed

  useImperativeHandle(handle, () => ({
    focus: () => {
      const el = ref.current
      if (!el) return
      el.focus()
      // After React has written a new value, so the caret lands at its end.
      requestAnimationFrame(() => el.setSelectionRange(el.value.length, el.value.length))
    },
    type: (text) => {
      const at =
        ref.current === document.activeElement ? (ref.current?.selectionStart ?? caret) : value.length
      const gap = at > 0 && !/\s/.test(value.charAt(at - 1)) ? ' ' : ''
      typed.current = at + gap.length
      replace(value.slice(0, at) + gap + text + value.slice(at), at + gap.length + text.length)
      setDismissed(null)
    },
  }))

  /** Writes the text and puts the caret in it. */
  const replace = (next: string, at: number) => {
    pendingCaret.current = at
    setCaret(at)
    if (next === value) placeCaret()
    else onChange(next)
  }
  const placeCaret = () => {
    const at = pendingCaret.current
    const el = ref.current
    if (at === null || !el) return
    pendingCaret.current = null
    el.focus()
    el.setSelectionRange(at, at)
  }

  useEffect(() => {
    if (token?.trigger === '@') loadFiles()
  }, [token?.trigger, loadFiles])

  const items: Item[] = useMemo(() => {
    if (!token) return []
    if (choosing) {
      const choices = choosing.choices?.(token.query) ?? []
      return choices.map((choice) => ({ type: 'choice' as const, key: choice.value, choice }))
    }
    if (token.trigger === '/' && draftCommands) {
      return matchDraftCommands(draftCommands, token.query).map((command) => ({
        type: 'draft' as const,
        key: command.name,
        command,
      }))
    }
    if (token.trigger === '/') {
      return rank(commands, token.query, (c) => c.name, 50).map((c) => ({
        type: 'command' as const,
        key: `${c.harness}:${c.name}`,
        command: c,
      }))
    }
    const agents = rank(mentions, token.query, (m) => m.value, 4)
    const paths = rank(
      files.map((f): Mention => ({ kind: 'file', value: f, label: f })),
      token.query,
      (m) => m.value,
      8,
    )
    return [...agents, ...paths].map((m) => ({
      type: 'mention' as const,
      key: `${m.kind}:${m.value}`,
      mention: m,
    }))
  }, [token, choosing, commands, draftCommands, mentions, files])

  // biome-ignore lint/correctness/useExhaustiveDependencies: back to the first item whenever the query changes
  useEffect(() => setActive(0), [tokenKey, token?.query])

  // Grow with the text, up to its cap; then it scrolls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the text changes
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`
    // After a completion, put the caret just past what was inserted.
    placeCaret()
  }, [value])

  const pick = (item: Item) => {
    if (!token) return
    typed.current = null
    if (item.type === 'choice') {
      const rest = cut(value, token.start, caret)
      item.choice.pick()
      replace(rest, token.start)
      return
    }
    if (item.type === 'draft') {
      if (item.command.choices) {
        const insert = `/${item.command.name} `
        replace(value.slice(0, token.start) + insert + value.slice(caret), token.start + insert.length)
      } else runDraft(item.command, cut(value, token.start, caret), token.start)
      return
    }
    const insert = item.type === 'command' ? `/${item.command.name} ` : `@${item.mention.value} `
    replace(value.slice(0, token.start) + insert + value.slice(caret), token.start + insert.length)
    if (item.type === 'mention') onPickMention?.(item.mention)
  }

  /** Runs a draft command on the text left without it. */
  const runDraft = (command: DraftCommand, rest: string, at: number) => {
    const next = command.run?.(rest)
    replace(next ?? rest, next === undefined ? at : next.length)
  }

  /** Closes the list. One a button opened leaves nothing behind when nothing was typed after it. */
  const dismiss = () => {
    setDismissed(tokenKey)
    if (token && !token.query && typed.current === token.start) {
      const rest = cut(value, token.start, caret)
      setCaret(token.start)
      onChange(rest)
    }
    typed.current = null
  }

  const change = (next: string, at: number) => {
    // A command typed out at the start, then a space, runs as if picked: `/plan sketch the queue`.
    const lead = draftCommands ? /^\/([\w-]+)\s/.exec(next) : null
    const command = lead ? draftCommands?.find((c) => c.run && c.name === lead[1]) : undefined
    if (lead && command && next !== value) {
      runDraft(command, next.slice(lead[0].length), Math.max(0, at - lead[0].length))
      return
    }
    onChange(next)
    setCaret(at)
    setDismissed(null)
  }

  const showList = open && items.length > 0
  // A value typed for a command that opens the text, and that nothing matches: say so, and don't send it.
  const noMatch = open && items.length === 0 && choosing !== null && token?.start === 0
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    if (showList) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const d = e.key === 'ArrowDown' ? 1 : -1
        setActive((i) => (i + d + items.length) % items.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const item = items[active]
        if (item) {
          e.preventDefault()
          pick(item)
          return
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        dismiss()
        return
      }
    }
    if (noMatch && e.key === 'Enter') {
      e.preventDefault()
      return
    }
    const mod = e.metaKey || e.ctrlKey
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && (submitOn === 'enter' || mod)) {
      e.preventDefault()
      onSubmit()
    }
  }

  const track = () => setCaret(ref.current?.selectionStart ?? value.length)
  const optionId = (i: number) => `${listId}-${i}`

  // A list can open past the edge of the screen, and the arrow keys can move past what it shows.
  useEffect(() => {
    if (showList && menu === 'below') document.getElementById(listId)?.scrollIntoView?.({ block: 'nearest' })
  }, [showList, menu, listId])
  useEffect(() => {
    if (showList) document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [active, showList, listId])

  // A mission's prompt is many lines of prose: a text box to a screen reader, with a list that opens from it.
  return (
    <div className={cx('flex min-w-0', menu === 'above' && 'relative', className)}>
      <textarea
        ref={ref}
        id={id}
        rows={1}
        aria-label={label}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        {...(draftCommands ? undefined : { role: 'combobox', 'aria-expanded': showList })}
        aria-describedby={describedBy}
        aria-controls={showList ? listId : undefined}
        aria-activedescendant={showList ? optionId(active) : undefined}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => change(e.target.value, e.target.selectionStart ?? e.target.value.length)}
        onSelect={track}
        onClick={track}
        onKeyDown={onKeyDown}
        onBlur={() => (open ? dismiss() : undefined)}
        className={cx(
          'box-border min-h-10 w-full resize-none text-ink',
          textClassName ?? (bare ? 'px-4 pt-4 pb-3 leading-5' : 'leading-5'),
          bare
            ? 'border-0 bg-transparent focus-visible:shadow-none placeholder:text-ink-muted'
            : 'rounded-sm border border-line-strong bg-surface-raised px-3 py-[9px]',
        )}
      />
      {showList ? (
        <div
          id={listId}
          role="listbox"
          aria-label={token?.trigger === '/' ? 'Commands' : 'Mentions'}
          className={cx(listClass, menu === 'below' ? belowClass : aboveClass)}
        >
          {items.map((item, i) => (
            <div
              key={item.key}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => (i === active ? undefined : setActive(i))}
              onClick={() => pick(item)}
              onKeyDown={() => {}}
              className={cx(
                'flex min-h-9 cursor-pointer items-center gap-3 px-3 py-1.5',
                'text-ink',
                i === active && 'bg-signal-soft',
              )}
            >
              {item.type === 'draft' ? (
                <>
                  <span className="w-24 shrink-0 font-mono text-data sm:w-28">/{item.command.name}</span>
                  <span className="min-w-0 grow truncate text-body-sm text-ink-muted">
                    {item.command.description}
                  </span>
                  <Spec className="shrink-0 max-sm:hidden">{item.command.tag}</Spec>
                </>
              ) : item.type === 'choice' ? (
                <>
                  <span className="min-w-0 grow truncate font-mono text-data">{item.choice.value}</span>
                  {item.choice.detail ? <Spec className="shrink-0">{item.choice.detail}</Spec> : null}
                </>
              ) : item.type === 'command' ? (
                <>
                  <span className="shrink-0 font-mono text-data">
                    /{item.command.name}
                    {item.command.args ? <span className="text-ink-muted"> {item.command.args}</span> : null}
                  </span>
                  <span className="min-w-0 grow truncate text-body-sm text-ink-muted">
                    {item.command.description}
                  </span>
                  <Spec className="shrink-0">{harnessLabel[item.command.harness]}</Spec>
                </>
              ) : item.mention.kind === 'agent' ? (
                <>
                  <AgentGlyph letter={item.mention.label.slice(0, 1)} className="size-5 text-[11px]" />
                  <span className="shrink-0">{item.mention.label}</span>
                  <span className="min-w-0 grow truncate text-body-sm text-ink-muted">
                    {item.mention.detail}
                  </span>
                  <Spec className="shrink-0">AGENT</Spec>
                </>
              ) : (
                <>
                  <FileIcon name={item.mention.value.split('/').pop() ?? item.mention.value} size={14} />
                  <span className="min-w-0 grow truncate font-mono text-data" title={item.mention.value}>
                    {item.mention.value}
                  </span>
                  <Spec className="shrink-0">FILE</Spec>
                </>
              )}
            </div>
          ))}
        </div>
      ) : noMatch ? (
        <p
          role="status"
          className={cx(
            listClass,
            menu === 'below' ? belowClass : aboveClass,
            'm-0 px-3 py-2.5! text-body-sm text-ink-muted',
          )}
        >
          Nothing matches “{token?.query}”.
        </p>
      ) : null}
    </div>
  )
}
