import type { FilesHost } from '@astra/client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { dataUrl, imageMime } from '../docs/bytes'
import { type LatexSources, latexDependencies } from './latex'

/**
 * The other files a Markdown or LaTeX file draws on (included sources, bibliographies, pictures), read
 * through the editor's file access. Paths in a file are relative to it and never leave the repository.
 */

export const folderOf = (path: string) => path.split('/').slice(0, -1).join('/')
export const baseName = (path: string) => path.split('/').pop() ?? path
export const withoutExtension = (name: string) => name.replace(/\.[^./]+$/, '')

/** A path written in a file in `dir`, as a path in the repository; null when it would leave it. */
export function resolvePath(dir: string, written: string): string | null {
  const text = written.replace(/\\/g, '/')
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) return null
  const parts = text.startsWith('/') ? [] : dir.split('/').filter(Boolean)
  for (const part of text.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(part)
  }
  return parts.length > 0 ? parts.join('/') : null
}

const MAX_INCLUDED = 60

/**
 * The files a LaTeX document includes and its bibliographies, as `parseLatex` takes them. TeX looks for all
 * of them from the main file's folder. A file still being read counts as empty, so nothing is reported
 * missing before it has been looked for. `epoch` moves whenever a file is saved: everything is read again.
 */
export function useLatexSources(
  files: FilesHost,
  root: string,
  path: string,
  source: string,
  epoch: number,
): LatexSources {
  const cache = useRef(new Map<string, string | null>()).current
  const asked = useRef(new Map<string, number>()).current
  const [version, setVersion] = useState(0)
  const dir = folderOf(path)

  // Everything the document asks for, following what the files read so far ask for in turn.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` says the cache changed
  const needed = useMemo(() => {
    const inputs: string[] = []
    const bibs = new Set<string>()
    const queue = [source]
    for (let text = queue.shift(); text !== undefined && inputs.length < MAX_INCLUDED; text = queue.shift()) {
      const deps = latexDependencies(text)
      for (const bib of deps.bibs) bibs.add(bib)
      for (const name of deps.inputs) {
        if (inputs.includes(name)) continue
        inputs.push(name)
        const loaded = cache.get(name)
        if (loaded) queue.push(loaded)
      }
    }
    return { inputs, bibs: [...bibs] }
  }, [source, version, cache])

  useEffect(() => {
    let stopped = false
    for (const name of [...needed.inputs, ...needed.bibs]) {
      if (asked.get(name) === epoch) continue
      asked.set(name, epoch)
      const target = resolvePath(dir, name)
      const done = (text: string | null) => {
        if (stopped || cache.get(name) === text) return
        cache.set(name, text)
        setVersion((v) => v + 1)
      }
      if (target === null) done(null)
      else
        files.read(root, target).then(done, () => {
          // A `.tex` name may have been written with its extension left off twice over ("a.b" is "a.b.tex").
          done(null)
        })
    }
    return () => {
      stopped = true
      // Requests cut short are asked again by the next run.
      for (const name of [...needed.inputs, ...needed.bibs]) if (!cache.has(name)) asked.delete(name)
    }
  }, [needed, epoch, files, root, dir, cache, asked])

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` says the cache changed
  return useMemo(() => {
    const pick = (names: string[]) =>
      Object.fromEntries(
        names.map((name) => [name, cache.has(name) ? (cache.get(name) as string | null) : '']),
      )
    return { inputs: pick(needed.inputs), bibs: pick(needed.bibs) }
  }, [needed, version, cache])
}

/** What a picture may be called on disk: TeX tries these extensions when a name has none. */
const PICTURE_EXTENSIONS = ['pdf', 'png', 'jpg', 'jpeg']

/** A PDF figure's first page as a picture (pdf.js loads only when a document has one). */
async function pdfPicture(bytes: Uint8Array): Promise<string | null> {
  const { loadPdf } = await import('../docs/pdfjs')
  const doc = await loadPdf(bytes)
  try {
    const page = await doc.getPage(1)
    const viewport = page.getViewport({ scale: 2 })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    await page.render({ canvas, viewport }).promise
    return canvas.toDataURL('image/png')
  } finally {
    await doc.loadingTask.destroy()
  }
}

async function readPicture(files: FilesHost, root: string, candidates: string[]): Promise<string | null> {
  if (!files.readBytes) return null
  for (const path of candidates) {
    let bytes: Uint8Array
    try {
      bytes = await files.readBytes(root, path)
    } catch {
      continue
    }
    const mime = imageMime(path)
    if (mime) return dataUrl(bytes, mime)
    if (/\.pdf$/i.test(path)) {
      try {
        return await pdfPicture(bytes)
      } catch {
        return null
      }
    }
    return null
  }
  return null
}

/**
 * The repository's pictures a document shows, by the name the document gives them: a `data:` address once
 * read (the desktop shell's content policy allows no other), null when a picture is missing or of a kind a
 * browser can't draw (EPS), undefined while it is being read. `folders` are `\graphicspath` folders.
 */
export function usePictures(
  files: FilesHost,
  root: string,
  path: string,
  names: readonly string[],
  folders: readonly string[],
  epoch: number,
): Readonly<Record<string, string | null | undefined>> {
  const [pictures, setPictures] = useState<Record<string, string | null>>({})
  const asked = useRef(new Map<string, number>()).current
  const dir = folderOf(path)
  const key = `${names.join('\n')}\n\n${folders.join('\n')}`

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the names and folders
  useEffect(() => {
    let stopped = false
    for (const name of names) {
      const last = asked.get(name)
      // A picture that was found stays; one that wasn't is looked for again after a save.
      if (last !== undefined && (last === epoch || last === -1)) continue
      asked.set(name, epoch)
      const candidates: string[] = []
      for (const folder of ['', ...folders]) {
        const written = folder ? `${folder.replace(/\/$/, '')}/${name}` : name
        const variants = /\.[a-zA-Z0-9]+$/.test(name)
          ? [written]
          : PICTURE_EXTENSIONS.map((e) => `${written}.${e}`)
        for (const variant of variants) {
          const resolved = resolvePath(dir, variant)
          if (resolved) candidates.push(resolved)
        }
      }
      void readPicture(files, root, candidates).then((url) => {
        if (url !== null) asked.set(name, -1)
        if (!stopped) setPictures((p) => (p[name] === url && name in p ? p : { ...p, [name]: url }))
      })
    }
    return () => {
      stopped = true
    }
  }, [key, epoch, files, root, dir, asked])

  return pictures
}
