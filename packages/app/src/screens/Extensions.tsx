import {
  DEFAULT_REGISTRY,
  ExtensionError,
  type InstalledExtension,
  iconFor,
  parseExtensionId,
  type RegistryExtension,
} from '@astra/client'
import { Button, cx, Eyebrow, Field, FileIcon, MobileTopBar, Spec, Status, TextInput } from '@astra/ui'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { usePlatform, useTelemetry, useUi } from '../context'
import { type InstalledColorTheme, type InstalledIconTheme, useExtensions } from '../extensions'
import { MobileFrame, useLinkRenderer } from '../mobile/MobileShell'
import { resolveTheme, type ThemeVariants } from '../preferences'
import { ThemePreview } from '../shared/themePreview'
import { AppHeader, Page } from '../shell/AppHeader'

/** Names the icon samples show: one of each kind a theme usually draws differently. */
const SAMPLES = [
  'src',
  'index.ts',
  'App.tsx',
  'package.json',
  'README.md',
  'main.rs',
  'Dockerfile',
  '.gitignore',
]

const message = (e: unknown) =>
  e instanceof ExtensionError ? e.message : 'Something went wrong. Try again, or install from a .vsix file.'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ── Search and install ─────────────────────────────────────────────────────

function useBusy() {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const run = async (key: string, f: () => Promise<string>) => {
    setBusy(key)
    setError(null)
    setDone(null)
    try {
      setDone(await f())
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(null)
    }
  }
  return { busy, error, done, run }
}

function Feedback({ error, done }: { error: string | null; done: string | null }) {
  if (error)
    return (
      <p role="alert" className="m-0">
        <Status tone="danger">{error}</Status>
      </p>
    )
  if (done)
    return (
      <p role="status" className="m-0">
        <Status tone="success">{done}</Status>
      </p>
    )
  return null
}

/**
 * Install by link (`/extensions?install=publisher.name`): always asks first. A link can come from anywhere, so
 * it only fills this in.
 */
function InstallRequest({ id, mobile }: { id: string; mobile?: boolean }) {
  const ext = useExtensions()
  const telemetry = useTelemetry()
  const [dismissed, setDismissed] = useState(false)
  const { busy, error, done, run } = useBusy()
  const valid = parseExtensionId(id)
  if (dismissed) return null
  const host = new URL(ext.registry.url).host
  return (
    <section
      aria-label="Install from a link"
      className="flex flex-col gap-3 border border-line-strong bg-surface-raised p-4"
    >
      <Spec>Install from a link</Spec>
      {valid ? (
        <>
          <p className="m-0">
            Install <b className="font-mono font-medium">{id}</b> from {host}? Astra applies its color themes
            and file icons; any code in it never runs.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              size={mobile ? 'touchSm' : 'sm'}
              disabled={busy !== null || !!done}
              onClick={() =>
                run('link', async () => {
                  const e = await ext.installFromRegistry(id)
                  telemetry.capture('extension_installed', { source: 'link' })
                  return `${e.displayName} ${e.version} is installed.`
                })
              }
            >
              {busy ? 'Installing…' : 'Install'}
            </Button>
            <Button size={mobile ? 'touchSm' : 'sm'} variant="text" onClick={() => setDismissed(true)}>
              {done ? 'Close' : 'Cancel'}
            </Button>
          </div>
        </>
      ) : (
        <p className="m-0">
          <Status tone="danger">“{id}” is not an extension id. Ids look like publisher.name.</Status>
        </p>
      )}
      <Feedback error={error} done={done} />
    </section>
  )
}

function InstallBar({ mobile }: { mobile?: boolean }) {
  const ext = useExtensions()
  const telemetry = useTelemetry()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<RegistryExtension[] | null>(null)
  const { busy, error, done, run } = useBusy()
  const file = useRef<HTMLInputElement>(null)
  const size = mobile ? 'touch' : 'md'

  const search = (e: FormEvent) => {
    e.preventDefault()
    const q = query.trim()
    if (!q) return
    // An exact id goes straight to that extension; a query that only looks like one ("vue.js") is searched.
    void run('search', async () => {
      const exact = parseExtensionId(q) ? await ext.registry.get(q).catch(() => null) : null
      const list = exact ? [exact] : await ext.registry.search({ query: q, category: 'Themes', size: 20 })
      setResults(list)
      return ''
    })
  }

  const install = (r: RegistryExtension) =>
    run(r.id, async () => {
      const e = await ext.installFromRegistry(r.id, r.version)
      telemetry.capture('extension_installed', { source: 'registry' })
      return `${e.displayName} ${e.version} is installed.`
    })

  const pickFile = async (f: File | undefined) => {
    if (!f) return
    await run('file', async () => {
      const e = await ext.installFile({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })
      telemetry.capture('extension_installed', { source: 'file' })
      return `${e.displayName} ${e.version} is installed.`
    })
    if (file.current) file.current.value = ''
  }

  const installedVersion = (id: string) => ext.installed.find((e) => e.id === id.toLowerCase())?.version

  return (
    <section aria-labelledby="ext-install" className="flex flex-col gap-4">
      <Eyebrow as="h2" id="ext-install">
        Install
      </Eyebrow>
      <form onSubmit={search} className="flex flex-wrap items-end gap-3">
        <Field
          label={`Search ${new URL(ext.registry.url).host} for themes and icon packs`}
          className="min-w-0 grow"
        >
          {(id) => (
            <TextInput
              id={id}
              size={size}
              type="search"
              value={query}
              placeholder="One Dark, Dracula, material icons, or publisher.name"
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
        </Field>
        <Button type="submit" size={mobile ? 'touch' : 'md'} disabled={!query.trim() || busy !== null}>
          {busy === 'search' ? 'Searching…' : 'Search'}
        </Button>
        <Button
          variant="outline"
          size={mobile ? 'touch' : 'md'}
          disabled={busy !== null}
          onClick={() => file.current?.click()}
        >
          {busy === 'file' ? 'Installing…' : 'Install from file'}
        </Button>
        <input
          ref={file}
          type="file"
          accept=".vsix"
          aria-label="Extension package (.vsix)"
          className="hidden"
          onChange={(e) => void pickFile(e.target.files?.[0])}
        />
      </form>
      <Feedback error={error} done={done || null} />
      {results ? (
        results.length ? (
          <ul aria-label="Search results" className="m-0 flex list-none flex-col border-t border-line p-0">
            {results.map((r) => {
              const have = installedVersion(r.id)
              return (
                <li
                  key={r.id}
                  className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line-subtle py-3"
                >
                  <div className="flex min-w-0 flex-[1_1_280px] flex-col">
                    <b className="font-medium">{r.displayName}</b>
                    <Spec className="truncate">
                      {r.id} · {r.version} · {r.downloadCount.toLocaleString('en')} downloads
                      {r.verified ? ' · verified publisher' : ''}
                    </Spec>
                    {r.description ? (
                      <span className="line-clamp-2 text-[13px] leading-5 text-ink-muted">
                        {r.description}
                      </span>
                    ) : null}
                  </div>
                  {have === r.version ? (
                    <Status tone="success">Installed</Status>
                  ) : (
                    <Button
                      size={mobile ? 'touchSm' : 'sm'}
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => void install(r)}
                    >
                      {busy === r.id ? 'Installing…' : have ? `Update to ${r.version}` : 'Install'}
                    </Button>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="m-0 text-ink-muted">No themes or icon packs match “{query.trim()}”.</p>
        )
      ) : null}
    </section>
  )
}

// ── Installed ──────────────────────────────────────────────────────────────

function UseButton({
  inUse,
  onUse,
  mobile,
  children,
}: {
  inUse: boolean
  onUse: () => void
  mobile?: boolean
  children: string
}) {
  return inUse ? (
    <Status tone="working">In use</Status>
  ) : (
    <Button size={mobile ? 'touchSm' : 'sm'} variant="outline" onClick={onUse} aria-label={`Use ${children}`}>
      Use
    </Button>
  )
}

function ColorThemeRow({ t, mobile }: { t: InstalledColorTheme; mobile?: boolean }) {
  const ui = useUi()
  const inUse = ui.themeVariants[t.theme] === t.id && resolveTheme(ui.theme) === t.theme
  const use = () => {
    ui.setThemeVariants({ ...ui.themeVariants, [t.theme]: t.id } as ThemeVariants)
    if (resolveTheme(ui.theme) !== t.theme) ui.setTheme(t.theme)
  }
  return (
    <li className="flex items-center gap-3 py-2">
      <span className="w-28 shrink-0 overflow-hidden border border-line">
        <ThemePreview theme={t.theme} variant={t.id} />
      </span>
      <span className="flex min-w-0 grow flex-col">
        <span>{t.label}</span>
        <Spec>{t.highContrast ? `${t.theme} · high contrast` : t.theme}</Spec>
      </span>
      <UseButton inUse={inUse} onUse={use} mobile={mobile}>
        {t.label}
      </UseButton>
    </li>
  )
}

function IconThemeRow({ t, mobile }: { t: InstalledIconTheme; mobile?: boolean }) {
  const ui = useUi()
  const light = resolveTheme(ui.theme) === 'light'
  return (
    <li className="flex flex-wrap items-center gap-3 py-2">
      <span aria-hidden className="flex w-28 shrink-0 flex-wrap gap-1.5 border border-line p-1.5">
        {SAMPLES.map((n) => {
          const src = iconFor(t, n, { folder: n === 'src', light })
          return src ? (
            <img key={n} src={src} alt="" width={16} height={16} className="size-4 object-contain" />
          ) : (
            <FileIcon key={n} name={n} folder={n === 'src'} />
          )
        })}
      </span>
      <span className="flex min-w-0 grow flex-col">
        <span>{t.label}</span>
        <Spec>{plural(Object.keys(t.icons).length, 'icon')}</Spec>
      </span>
      {ui.iconTheme === t.id ? (
        <span className="flex items-center gap-3">
          <Status tone="working">In use</Status>
          <Button size={mobile ? 'touchSm' : 'sm'} variant="text" onClick={() => ui.setIconTheme(null)}>
            Use Astra icons
          </Button>
        </span>
      ) : (
        <UseButton inUse={false} onUse={() => ui.setIconTheme(t.id)} mobile={mobile}>
          {t.label}
        </UseButton>
      )}
    </li>
  )
}

function InstalledRow({ e, mobile }: { e: InstalledExtension; mobile?: boolean }) {
  const ext = useExtensions()
  const [confirming, setConfirming] = useState(false)
  const notes = [
    ...e.skipped,
    ...e.colorThemes.flatMap((t) => t.warnings.map((w) => `${t.label}: ${w}`)),
    ...e.iconThemes.flatMap((t) => t.warnings.map((w) => `${t.label}: ${w}`)),
  ]
  const source = e.source.kind === 'registry' ? new URL(e.source.registry).host : `file ${e.source.fileName}`
  return (
    <li className="flex flex-col gap-2 border-b border-line-subtle py-4">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="flex min-w-0 grow flex-col">
          <b className="font-medium">{e.displayName}</b>
          <Spec>
            {e.id} · {e.version} · from {source}
          </Spec>
          {e.description ? (
            <span className="text-[13px] leading-5 text-ink-muted">{e.description}</span>
          ) : null}
        </div>
        {confirming ? (
          <span className="flex items-center gap-3">
            <Button size={mobile ? 'touchSm' : 'sm'} onClick={() => void ext.remove(e.id)}>
              Remove {e.displayName}
            </Button>
            <Button size={mobile ? 'touchSm' : 'sm'} variant="text" onClick={() => setConfirming(false)}>
              Keep
            </Button>
          </span>
        ) : (
          <Button size={mobile ? 'touchSm' : 'sm'} variant="text" onClick={() => setConfirming(true)}>
            Remove
          </Button>
        )}
      </div>
      {e.colorThemes.length ? (
        <ul aria-label={`${e.displayName} color themes`} className="m-0 flex list-none flex-col p-0">
          {e.colorThemes.map((t) => (
            <ColorThemeRow key={t.id} t={{ ...t, extensionId: e.id }} mobile={mobile} />
          ))}
        </ul>
      ) : null}
      {e.iconThemes.length ? (
        <ul aria-label={`${e.displayName} file icons`} className="m-0 flex list-none flex-col p-0">
          {e.iconThemes.map((t) => (
            <IconThemeRow key={t.id} t={{ ...t, extensionId: e.id }} mobile={mobile} />
          ))}
        </ul>
      ) : null}
      {notes.length ? (
        <details className="text-[13px] leading-5 text-ink-muted">
          <summary className="cursor-pointer">{plural(notes.length, 'note')}</summary>
          <ul className="m-0 mt-1 flex list-disc flex-col gap-1 pl-5">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </li>
  )
}

function InstalledList({ mobile }: { mobile?: boolean }) {
  const ext = useExtensions()
  return (
    <section aria-labelledby="ext-installed" className="flex flex-col gap-2">
      <Eyebrow as="h2" id="ext-installed">
        Installed on this device
      </Eyebrow>
      {!ext.ready ? (
        <p className="m-0 text-ink-muted">Reading installed extensions…</p>
      ) : ext.installed.length ? (
        <ul className="m-0 flex list-none flex-col border-t border-line p-0">
          {ext.installed.map((e) => (
            <InstalledRow key={e.id} e={e} mobile={mobile} />
          ))}
        </ul>
      ) : (
        <p className="m-0 text-ink-muted">
          None yet. Search above, or install a .vsix file you built or downloaded.
        </p>
      )}
    </section>
  )
}

function RegistrySetting({ mobile }: { mobile?: boolean }) {
  const ext = useExtensions()
  const [value, setValue] = useState(ext.registry.url)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setValue(ext.registry.url), [ext.registry.url])
  return (
    <section aria-labelledby="ext-registry" className="flex flex-col gap-3">
      <Eyebrow as="h2" id="ext-registry">
        Registry
      </Eyebrow>
      <p className="m-0 text-ink-muted">
        Any server that speaks the Open VSX API: open-vsx.org, or one your organisation runs.
      </p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          setError(ext.setRegistryUrl(value))
        }}
      >
        <Field label="Registry address" className="min-w-0 grow">
          {(id) => (
            <TextInput
              id={id}
              size={mobile ? 'touch' : 'md'}
              mono
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          )}
        </Field>
        <Button
          type="submit"
          variant="outline"
          size={mobile ? 'touch' : 'md'}
          disabled={value === ext.registry.url}
        >
          Save
        </Button>
        {ext.registry.url !== DEFAULT_REGISTRY ? (
          <Button
            variant="text"
            size={mobile ? 'touch' : 'md'}
            onClick={() => setError(ext.setRegistryUrl(null))}
          >
            Use open-vsx.org
          </Button>
        ) : null}
      </form>
      {error ? <Status tone="danger">{error}</Status> : null}
    </section>
  )
}

function ExtensionsBody({ install, mobile }: { install?: string; mobile?: boolean }) {
  return (
    <>
      {install ? <InstallRequest id={install} mobile={mobile} /> : null}
      <InstallBar mobile={mobile} />
      <InstalledList mobile={mobile} />
      <RegistrySetting mobile={mobile} />
    </>
  )
}

const intro =
  'Color themes, file icon themes and syntax colours made for VS Code install here, from Open VSX or a .vsix file. Astra reads only what they draw: an extension’s code never runs. Extensions are kept on this device.'

/** Extensions (docs/EXTENSIONS.md): install VS Code themes and icon packs, and choose which to use. */
export function Extensions({ install }: { install?: string }) {
  return (
    <Page header={<AppHeader nav={null} />}>
      <main className="flex min-w-0 max-w-[880px] grow flex-col gap-10 p-8">
        <div className="flex max-w-[640px] flex-col gap-2">
          <Eyebrow>Extensions</Eyebrow>
          <h1 className="m-0 text-title">Themes and icons from VS Code extensions</h1>
          <p className="m-0 text-ink-muted">{intro}</p>
        </div>
        <ExtensionsBody install={install} />
      </main>
    </Page>
  )
}

export function MobileExtensions({ install }: { install?: string }) {
  const { mobileVariant } = usePlatform()
  const render = useLinkRenderer()
  return (
    <MobileFrame
      top={
        <MobileTopBar
          variant={mobileVariant}
          title="Extensions"
          back={{ to: '/settings', label: 'Settings' }}
          renderLink={render}
        />
      }
      className={cx('flex flex-col gap-8 px-4 pt-2 pb-[max(env(safe-area-inset-bottom),24px)]')}
    >
      <p className="m-0 text-ink-muted">{intro}</p>
      <ExtensionsBody install={install} mobile />
    </MobileFrame>
  )
}
