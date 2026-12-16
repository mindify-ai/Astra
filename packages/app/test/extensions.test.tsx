import { readFileSync } from 'node:fs'
import {
  demoSeed,
  type ExtensionRegistry,
  MockClient,
  memoryExtensionStore,
  type RegistryExtension,
  readExtension,
} from '@astra/client'
import { FileIcon } from '@astra/ui'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AstraApp, AstraProvider } from '../src'
import type { ExtensionsConfig } from '../src/extensions'

const here = import.meta.dirname
const STARTER = `${here}/../../../fixtures/extensions/starter`
const FILES = [
  'package.json',
  'themes/starter-dark.json',
  'themes/starter-light.json',
  'themes/starter-base.json',
  'icons/starter-icons.json',
  ...['file', 'folder', 'folder-open', 'folder-src', 'typescript', 'test', 'json', 'json-light', 'rust'].map(
    (n) => `icons/${n}.svg`,
  ),
]

/** The starter extension packed as `vsce package` packs it. */
function starterVsix(): Uint8Array {
  const entries: Record<string, Uint8Array> = { 'extension.vsixmanifest': strToU8('<PackageManifest/>') }
  for (const f of FILES) entries[`extension/${f}`] = new Uint8Array(readFileSync(`${STARTER}/${f}`))
  return zipSync(entries)
}

const listing: RegistryExtension = {
  id: 'mindify.astra-starter',
  namespace: 'mindify',
  name: 'astra-starter',
  version: '1.0.0',
  displayName: 'Astra Starter',
  description: 'A color theme and icons.',
  iconUrl: null,
  downloadUrl: 'https://cdn.example/starter.vsix',
  sha256Url: null,
  downloadCount: 1234,
  verified: true,
}

function fakeRegistry(): ExtensionRegistry & { downloads: number } {
  const r = {
    url: 'https://open-vsx.org',
    downloads: 0,
    search: async () => [listing],
    get: async (id: string) => {
      if (id.toLowerCase() !== listing.id) throw new Error('no such extension')
      return listing
    },
    download: async () => {
      r.downloads++
      return starterVsix()
    },
  }
  return r
}

const mount = (path: string, extensions: ExtensionsConfig) =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform="mac"
      history={{ memory: path }}
      extensions={extensions}
    />,
  )

const styleSheet = () => document.getElementById('astra-extension-themes')?.textContent ?? ''

beforeEach(() => localStorage.clear())
afterEach(() => {
  localStorage.clear()
  delete document.documentElement.dataset.theme
  delete document.documentElement.dataset.variant
  document.getElementById('astra-extension-themes')?.remove()
})

describe('extensions', () => {
  it('asks before installing from a link, then installs and uses a theme', async () => {
    const registry = fakeRegistry()
    const store = memoryExtensionStore()
    mount('/extensions?install=mindify.astra-starter', { store, registry })
    const user = userEvent.setup()
    const request = await screen.findByRole('region', { name: 'Install from a link' })
    // Nothing is fetched until the person confirms.
    expect(registry.downloads).toBe(0)
    expect(within(request).getByText(/any code in it never runs/)).toBeTruthy()
    await user.click(within(request).getByRole('button', { name: 'Install' }))
    expect(await within(request).findByText('Astra Starter 1.0.0 is installed.')).toBeTruthy()
    expect((await store.list()).map((e) => e.id)).toEqual(['mindify.astra-starter'])

    // Its themes are drawn as variants.
    await waitFor(() =>
      expect(styleSheet()).toContain("[data-variant='ext-mindify-astra-starter-starter-dark']"),
    )
    const dark = screen.getByRole('list', { name: 'Astra Starter color themes' })
    await user.click(within(dark).getByRole('button', { name: 'Use Starter Dark' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.variant).toBe('ext-mindify-astra-starter-starter-dark')
    expect(JSON.parse(localStorage.getItem('astra.themeVariants') ?? '{}').dark).toBe(
      'ext-mindify-astra-starter-starter-dark',
    )
    expect(within(dark).getAllByText('In use')).toHaveLength(1)

    // Using the light one switches to the light theme.
    await user.click(within(dark).getByRole('button', { name: 'Use Starter Light' }))
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('refuses a link that is not an extension id', async () => {
    mount('/extensions?install=../../etc', { store: memoryExtensionStore(), registry: fakeRegistry() })
    expect(await screen.findByText(/is not an extension id/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  })

  it('searches the registry and installs from the results', async () => {
    const registry = fakeRegistry()
    mount('/extensions', { store: memoryExtensionStore(), registry })
    const user = userEvent.setup()
    await user.type(await screen.findByRole('searchbox'), 'starter')
    await user.click(screen.getByRole('button', { name: 'Search' }))
    const results = await screen.findByRole('list', { name: 'Search results' })
    expect(within(results).getByText(/verified publisher/)).toBeTruthy()
    await user.click(within(results).getByRole('button', { name: 'Install' }))
    expect(await within(results).findByText('Installed')).toBeTruthy()
    expect(registry.downloads).toBe(1)
  })

  it('installs a .vsix file and says what it could not read', async () => {
    mount('/extensions', { store: memoryExtensionStore(), registry: fakeRegistry() })
    const user = userEvent.setup()
    const input = (await screen.findByLabelText('Extension package (.vsix)')) as HTMLInputElement
    const file = new File([starterVsix() as Uint8Array<ArrayBuffer>], 'starter.vsix')
    await user.upload(input, file)
    expect(await screen.findByText('Astra Starter 1.0.0 is installed.')).toBeTruthy()
    expect(screen.getByText(/from file starter.vsix/)).toBeTruthy()
    // The glyph icons in the icon theme are noted.
    expect(screen.getByText(/font glyphs/)).toBeTruthy()

    await user.upload(input, new File(['not a zip'], 'bad.vsix'))
    expect(await screen.findByText('This is not a .vsix package (not a zip).')).toBeTruthy()
  })

  it('removes an extension and puts Astra’s look back', async () => {
    const ext = readExtension(starterVsix(), { kind: 'file', fileName: 'starter.vsix' })
    const store = memoryExtensionStore([ext])
    localStorage.setItem(
      'astra.themeVariants',
      JSON.stringify({ dark: 'ext-mindify-astra-starter-starter-dark', light: 'frontier' }),
    )
    localStorage.setItem('astra.iconTheme', 'mindify.astra-starter/starter-icons')
    mount('/extensions', { store, registry: fakeRegistry() })
    const user = userEvent.setup()
    expect(await screen.findByText('Astra Starter')).toBeTruthy()
    expect(document.documentElement.dataset.variant).toBe('ext-mindify-astra-starter-starter-dark')
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    await user.click(screen.getByRole('button', { name: 'Remove Astra Starter' }))
    await waitFor(() => expect(document.documentElement.dataset.variant).toBe('frontier'))
    expect(localStorage.getItem('astra.iconTheme')).toBe('')
    expect(await store.list()).toEqual([])
    expect(styleSheet()).toBe('')
  })

  it('draws file icons from the chosen icon theme, as images', async () => {
    const ext = readExtension(starterVsix(), { kind: 'file', fileName: 'starter.vsix' })
    localStorage.setItem('astra.iconTheme', 'mindify.astra-starter/starter-icons')
    const { container } = render(
      <AstraProvider
        client={new MockClient({ seed: demoSeed, latency: 0 })}
        platform="mac"
        extensions={{ store: memoryExtensionStore([ext]), registry: fakeRegistry() }}
      >
        <FileIcon name="main.ts" />
        <FileIcon name="src" folder />
      </AstraProvider>,
    )
    await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(2))
    const [ts, src] = [...container.querySelectorAll('img')]
    expect(ts?.getAttribute('src')).toBe(ext.iconThemes[0]?.icons.typescript)
    expect(src?.getAttribute('src')).toBe(ext.iconThemes[0]?.icons['folder-src'])
    expect(ts?.getAttribute('alt')).toBe('')
  })

  it('lists extension themes beside Astra’s own in Settings', async () => {
    const ext = readExtension(starterVsix(), { kind: 'file', fileName: 'starter.vsix' })
    mount('/settings', { store: memoryExtensionStore([ext]), registry: fakeRegistry() })
    const user = userEvent.setup()
    const dark = await screen.findByRole('group', { name: 'Dark theme' })
    await user.click(await within(dark).findByRole('radio', { name: 'Starter Dark' }))
    expect(document.documentElement.dataset.variant).toBe('ext-mindify-astra-starter-starter-dark')
    const icons = screen.getByRole('group', { name: 'File icons' })
    await user.click(within(icons).getByRole('radio', { name: 'Starter Icons' }))
    expect(localStorage.getItem('astra.iconTheme')).toBe('mindify.astra-starter/starter-icons')
  })
})
