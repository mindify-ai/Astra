#!/usr/bin/env node

// The desktop app's update manifest (`latest.json`), built by the release workflow (.github/workflows/release.yml).
//
//   collect --arch <aarch64|x86_64> --out <dir> [--target <dir>]
//     In each desktop build job, after `tauri build` signed the update downloads: finds every `<file>.sig` under
//     `<target>/**/release/bundle` (default apps/desktop/src-tauri/target), and writes a fragment naming the file
//     and its signature for each updater target it serves. The macOS archive is copied to <dir> under a name with
//     its architecture, since both Mac builds call it `Astra.app.tar.gz`; the other installers are already named
//     uniquely and travel with the installers.
//
//   merge --dir <dir> --repo <owner/name> --tag <tag> [--notes-file <file>] [--list <file>]
//     In the publish job: merges the fragments found under <dir> into <dir>/latest.json with download addresses on
//     the release <tag>, deletes the fragments, and writes the file names latest.json points to into --list, so
//     they are uploaded over any older copy (a signature must match the file next to it).
//
// The app (`tauri-plugin-updater`) looks up `{os}-{arch}-{installer}` first, then `{os}-{arch}`.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const FRAGMENT = /^updater-.+\.json$/

/** Which updater targets a signed file serves, by its name; null for files the updater doesn't install. */
export function targetsOf(file, arch) {
  if (file.endsWith('.app.tar.gz')) return [`darwin-${arch}-app`, `darwin-${arch}`]
  if (file.endsWith('.AppImage')) return [`linux-${arch}-appimage`, `linux-${arch}`]
  if (file.endsWith('.deb')) return [`linux-${arch}-deb`]
  if (file.endsWith('.rpm')) return [`linux-${arch}-rpm`]
  if (file.endsWith('.msi')) return [`windows-${arch}-msi`]
  if (file.endsWith('-setup.exe')) return [`windows-${arch}-nsis`, `windows-${arch}`]
  return null
}

function args(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`)
    out[a.slice(2)] = argv[++i]
  }
  return out
}

function walk(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries.flatMap((name) => {
    const path = join(dir, name)
    const st = statSync(path)
    return st.isDirectory() ? walk(path) : [path]
  })
}

function appVersion() {
  const conf = JSON.parse(readFileSync(join(here, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'))
  return conf.version
}

export function collect({ arch, out, target }) {
  if (!['aarch64', 'x86_64'].includes(arch)) throw new Error(`--arch must be aarch64 or x86_64, not ${arch}`)
  if (!out) throw new Error('--out is required')
  const root = resolve(target ?? join(here, '..', 'src-tauri', 'target'))
  const version = appVersion()
  const signed = walk(root).filter((p) => p.endsWith('.sig') && /[\\/]release[\\/]bundle[\\/]/.test(p))
  mkdirSync(out, { recursive: true })
  const platforms = {}
  for (const sig of signed) {
    const file = sig.slice(0, -'.sig'.length)
    const targets = targetsOf(basename(file), arch)
    if (!targets) continue
    let name = basename(file)
    if (name.endsWith('.app.tar.gz')) {
      name = `Astra_${version}_${arch}.app.tar.gz`
      copyFileSync(file, join(out, name))
    }
    const signature = readFileSync(sig, 'utf8').trim()
    for (const t of targets) platforms[t] = { file: name, signature }
  }
  if (Object.keys(platforms).length === 0) throw new Error(`no signed update downloads under ${root}`)
  const os = Object.keys(platforms)[0].split('-')[0]
  writeFileSync(
    join(out, `updater-${os}-${arch}.json`),
    `${JSON.stringify({ version, platforms }, null, 2)}\n`,
  )
  for (const [t, p] of Object.entries(platforms)) console.log(`${t}: ${p.file}`)
}

export function merge({ dir, repo, tag, notes, now = new Date() }) {
  const fragments = walk(dir).filter((p) => FRAGMENT.test(basename(p)))
  if (fragments.length === 0) return null
  let version = null
  const platforms = {}
  const files = new Set()
  for (const path of fragments) {
    const f = JSON.parse(readFileSync(path, 'utf8'))
    if (version && f.version !== version)
      throw new Error(`the builds disagree on the version: ${version} and ${f.version}`)
    version = f.version
    for (const [t, p] of Object.entries(f.platforms)) {
      files.add(p.file)
      platforms[t] = {
        url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(p.file)}`,
        signature: p.signature,
      }
    }
  }
  const manifest = {
    version,
    notes: notes?.trim() || null,
    pub_date: now.toISOString(),
    platforms: Object.fromEntries(Object.entries(platforms).sort(([a], [b]) => a.localeCompare(b))),
  }
  if (manifest.notes === null) delete manifest.notes
  for (const path of fragments) rmSync(path)
  return { manifest, files: [...files] }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [command, ...rest] = process.argv.slice(2)
  const a = args(rest)
  if (command === 'collect') {
    collect(a)
  } else if (command === 'merge') {
    if (!a.dir || !a.repo || !a.tag) throw new Error('merge needs --dir, --repo and --tag')
    const notes = a['notes-file'] ? readFileSync(a['notes-file'], 'utf8') : null
    const merged = merge({ dir: a.dir, repo: a.repo, tag: a.tag, notes })
    if (!merged) {
      console.log('No update downloads in this run (the builds were not signed for updates): no latest.json.')
    } else {
      writeFileSync(join(a.dir, 'latest.json'), `${JSON.stringify(merged.manifest, null, 2)}\n`)
      if (a.list) writeFileSync(a.list, `${['latest.json', ...merged.files].join('\n')}\n`)
      console.log(
        `latest.json: ${merged.manifest.version}, ${Object.keys(merged.manifest.platforms).join(', ')}`,
      )
    }
  } else {
    console.error(
      'usage: updater-manifest.mjs collect --arch <arch> --out <dir> | merge --dir <dir> --repo <r> --tag <t>',
    )
    process.exit(2)
  }
}
