// The pieces both tabs of Skills & MCP are made of: a list beside a panel, rows, a gallery, a panel and its footer.

import { Button, cx, Eyebrow, inlineLinkClass, Spec, Status, Switch, TextInput } from '@astra/ui'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { useHost, usePlatform } from '../../context'
import { BackBar, MobileFrame } from '../../mobile/MobileShell'
import { MobileSheet } from '../../mobile/Sheet'
import { AppHeader, Page } from '../../shell/AppHeader'

export const TITLE = 'Skills & MCP'

export const useTouch = () => usePlatform().layout === 'mobile'

/**
 * The screen: the list, and what is open in it beside it, each scrolling by itself. On a phone the open item is a
 * sheet over the list.
 */
export function Split({
  children,
  panel,
  panelLabel,
  open,
  onClose,
}: {
  children: ReactNode
  panel: ReactNode
  panelLabel: string
  /** Whether a person opened something: the desktop always shows a panel, the phone only then. */
  open: boolean
  onClose: () => void
}) {
  if (useTouch())
    return (
      <MobileFrame
        top={<BackBar title={TITLE} to="/agents" />}
        pushed
        className="flex flex-col gap-6 px-4 pt-4 pb-8"
      >
        {children}
        <MobileSheet title={panelLabel} open={open} onClose={onClose}>
          {panel}
        </MobileSheet>
      </MobileFrame>
    )
  return (
    <Page fill header={<AppHeader title={TITLE} />}>
      <div className="flex min-h-0 grow">
        <main id="astra-screen" className="min-w-0 grow overflow-y-auto">
          <div className="mx-auto flex max-w-[1040px] flex-col gap-8 px-8 py-8">{children}</div>
        </main>
        <aside
          aria-label={panelLabel}
          className="flex w-[clamp(340px,36%,500px)] shrink-0 flex-col border-l border-line bg-surface-alt"
        >
          {panel}
        </aside>
      </div>
    </Page>
  )
}

/** Search over everything on the tab, and the way to write one's own. */
export function Toolbar({
  label,
  placeholder,
  query,
  onQuery,
  action,
  onAction,
}: {
  label: string
  placeholder: string
  query: string
  onQuery: (query: string) => void
  action: string
  onAction: () => void
}) {
  const touch = useTouch()
  return (
    <div className="flex flex-wrap items-center gap-3">
      <TextInput
        type="search"
        aria-label={label}
        size={touch ? 'touch' : 'md'}
        className="min-w-0 flex-[1_1_240px]"
        placeholder={placeholder}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && query) {
            e.preventDefault()
            onQuery('')
          }
        }}
      />
      <Button variant="outline" size={touch ? 'touch' : 'md'} onClick={onAction}>
        {action}
      </Button>
    </div>
  )
}

export function Section({
  id,
  title,
  aside,
  children,
}: {
  id: string
  title: ReactNode
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <Eyebrow as="h2" id={id}>
          {title}
        </Eyebrow>
        {aside}
      </div>
      {children}
    </section>
  )
}

/** One of the workspace's own: open it by its name, turn it on or off by its switch. */
export function Row({
  name,
  tag,
  detail,
  status,
  selected,
  onSelect,
  enabled,
  onEnabled,
}: {
  name: string
  tag?: ReactNode
  detail?: ReactNode
  status: ReactNode
  selected: boolean
  onSelect: () => void
  /** Null for one not saved yet: there is nothing to turn on. */
  enabled: boolean | null
  onEnabled?: (on: boolean) => void
}) {
  const touch = useTouch()
  return (
    <li
      className={cx(
        'flex items-center border-b border-line-subtle transition-colors',
        selected ? 'bg-signal-soft' : 'hover:bg-surface-raised',
      )}
    >
      <button
        type="button"
        aria-label={name}
        aria-pressed={selected}
        onClick={onSelect}
        className={cx(
          'flex min-h-14 min-w-0 grow flex-wrap items-center gap-x-4 gap-y-1 border-0 bg-transparent py-2.5 text-left text-ink',
          touch ? 'pr-2 pl-0' : 'px-3',
        )}
      >
        <span className="flex min-w-0 grow basis-52 flex-col gap-0.5">
          <span className="flex items-baseline gap-3">
            <span className="truncate font-medium">{name}</span>
            {tag}
          </span>
          {detail}
        </span>
        {status}
      </button>
      <span className={cx('flex w-9 shrink-0 justify-center', touch ? 'w-11' : 'mr-3')}>
        {enabled === null || !onEnabled ? null : (
          <Switch label={`Use ${name}`} checked={enabled} onChange={onEnabled} touch={touch} />
        )}
      </span>
    </li>
  )
}

export function Rows({ children }: { children: ReactNode }) {
  return <ul className="m-0 list-none border-t border-line p-0">{children}</ul>
}

/** A grid ruled with hairlines: cells overlap by one, so neighbours share a line and a short last row ends clean. */
export function Gallery({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul
      aria-label={label}
      className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(230px,1fr))] pt-px pr-0 pb-0 pl-px"
    >
      {children}
    </ul>
  )
}

export function Cell({
  name,
  description,
  meta,
  selected,
  onSelect,
  added,
  action,
}: {
  name: string
  description: string
  meta: ReactNode
  selected: boolean
  onSelect: () => void
  /** It is in the workspace: opening it opens the workspace's own. */
  added: boolean
  /** The button that adds it from here, when it can be added without looking first. */
  action?: { label: string; onClick: () => void }
}) {
  const touch = useTouch()
  return (
    <li
      className={cx(
        'relative -mt-px -ml-px flex min-h-37 flex-col gap-1.5 border border-line p-4 transition-colors',
        selected ? 'bg-signal-soft' : 'hover:bg-surface-raised',
      )}
    >
      {/* The whole cell opens it; the button on top of it adds it. */}
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className="border-0 bg-transparent p-0 text-left font-medium text-ink after:absolute after:inset-0 focus-visible:shadow-none focus-visible:after:shadow-[var(--focus-ring)]"
      >
        {name}
      </button>
      <p className="m-0 line-clamp-3 text-[13px] leading-5 text-ink-muted">{description}</p>
      <div className="-mb-2 mt-auto flex min-h-8 items-center justify-between gap-3">
        <Spec className="truncate">{meta}</Spec>
        {added ? (
          <Status tone="success" className="shrink-0">
            Added
          </Status>
        ) : action ? (
          <Button
            variant="text"
            size={touch ? 'touchSm' : 'sm'}
            aria-label={`${action.label} ${name}`}
            className="relative -mr-2 px-2! text-ink"
            onClick={action.onClick}
          >
            {action.label}
          </Button>
        ) : null}
      </div>
    </li>
  )
}

/** What is open: a heading, a body that scrolls, and a footer that stays in view. A form when it can be saved. */
export function Panel({
  eyebrow,
  title,
  status,
  children,
  footer,
  form,
}: {
  eyebrow: ReactNode
  title: string
  status?: ReactNode
  children: ReactNode
  footer: ReactNode
  form?: { label: string; onSubmit: () => void }
}) {
  const touch = useTouch()
  const inner = (
    <>
      <header
        className={cx('flex shrink-0 flex-col gap-2', touch ? '' : 'border-b border-line px-6 pt-8 pb-5')}
      >
        <div className="flex min-h-5 items-center justify-between gap-4">
          <Eyebrow>{eyebrow}</Eyebrow>
          {status}
        </div>
        {/* The phone's sheet has it as its title. */}
        {touch ? null : <h2 className="m-0 text-title wrap-anywhere">{title}</h2>}
      </header>
      <div className={cx('flex flex-col gap-5', touch ? '' : 'min-h-0 grow overflow-y-auto px-6 py-5')}>
        {children}
      </div>
      <footer
        className={cx(
          'flex shrink-0 flex-col gap-3 border-t border-line',
          touch ? 'pt-4' : 'bg-surface-alt px-6 py-4',
        )}
      >
        {footer}
      </footer>
    </>
  )
  const box = cx('flex flex-col', touch ? 'gap-5' : 'min-h-0 grow')
  if (!form) return <div className={box}>{inner}</div>
  return (
    <form
      aria-label={form.label}
      className={box}
      onSubmit={(e) => {
        e.preventDefault()
        form.onSubmit()
      }}
    >
      {inner}
    </form>
  )
}

/** Save, throw away what was typed, delete (which asks first). */
export function EditorActions({
  save,
  canSave,
  dirty,
  onDiscard,
  discard = 'Discard',
  name,
  onDelete,
  saved,
}: {
  save: string
  canSave: boolean
  dirty: boolean
  onDiscard: () => void
  discard?: string
  name: string
  /** Absent for one not saved yet. */
  onDelete?: () => void
  /** Said once it is saved, until something is typed. */
  saved: boolean
}) {
  const [confirming, setConfirming] = useState(false)
  const size = useTouch() ? 'touch' : 'md'
  if (confirming && onDelete)
    return (
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <Button
          variant="outline"
          size={size}
          className="max-w-full"
          onClick={() => {
            setConfirming(false)
            onDelete()
          }}
        >
          <span className="truncate">Delete {name}</span>
        </Button>
        <Button variant="text" size={size} onClick={() => setConfirming(false)}>
          Keep
        </Button>
        <span className="basis-full text-[13px] leading-5 text-ink-muted">
          It goes for everyone in the workspace.
        </span>
      </div>
    )
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
      <Button type="submit" size={size} disabled={!canSave}>
        {save}
      </Button>
      {dirty ? (
        <Button variant="text" size={size} onClick={onDiscard}>
          {discard}
        </Button>
      ) : null}
      <span role="status" className="grow">
        {saved && !dirty ? <Status tone="success">Saved</Status> : null}
      </span>
      {onDelete ? (
        <Button variant="text" size={size} aria-label={`Delete ${name}`} onClick={() => setConfirming(true)}>
          Delete
        </Button>
      ) : null}
    </div>
  )
}

/** A page outside the app: the desktop app opens it in the browser. */
export function OutLink({ href, children }: { href: string; children: ReactNode }) {
  const host = useHost()
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cx(inlineLinkClass, 'underline underline-offset-2')}
      onClick={(e) => {
        if (!host.openUrl) return
        e.preventDefault()
        host.openUrl(href)
      }}
    >
      {children}
    </a>
  )
}
