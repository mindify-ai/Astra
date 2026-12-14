#!/usr/bin/env node

// Puts the OpenCode binary the desktop app ships with where Tauri bundles it from:
// src-tauri/binaries/astra-opencode-<target triple>[.exe] (git-ignored). The built-in Astra agent runs on it.
//
// The version and the checksum of each platform's package are pinned in ../opencode.lock.json. The package is
// downloaded from the npm registry, checked against that checksum, and only then is the binary taken out of it;
// a download that does not match is thrown away. To move to a new version, change the lock file (the `integrity`
// values are the registry's `dist.integrity` for `<package>@<version>`) and run this again.
//
//   node scripts/fetch-opencode.mjs                  the target Tauri is building, else this machine's
//   node scripts/fetch-opencode.mjs --target <triple>
//   node scripts/fetch-opencode.mjs --placeholder    an empty stand-in, enough to compile and lint the shell
//
// Phones run no agents: under `tauri ios` or `tauri android` this does nothing.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createGunzip } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const lock = JSON.parse(await readFile(join(here, '..', 'opencode.lock.json'), 'utf8'))
const outDir = join(here, '..', 'src-tauri', 'binaries')

const args = process.argv.slice(2)
const placeholder = args.includes('--placeholder')
const targetArg = args.includes('--target') ? args[args.indexOf('--target') + 1] : undefined

/** This machine's target triple, as rustc names it. */
function hostTriple() {
  try {
    const host = /^host: (.+)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1]
    if (host) return host.trim()
  } catch {
    // No rustc on PATH: go by what Node runs on.
  }
  const arch = { arm64: 'aarch64', x64: 'x86_64' }[process.arch]
  const os = {
    darwin: 'apple-darwin',
    linux: 'unknown-linux-gnu',
    win32: 'pc-windows-msvc',
  }[process.platform]
  if (!arch || !os) throw new Error(`No OpenCode build for ${process.platform} ${process.arch}.`)
  return `${arch}-${os}`
}

/**
 * Writes one file of a tar stream to `to` and skips the rest. npm packages are plain ustar; the one file wanted
 * has a short name, so long-name extensions never matter here.
 */
function extractOne(wanted, to) {
  let pending = Buffer.alloc(0)
  let left = 0 // bytes of the current entry still to come, padding excluded
  let padding = 0
  let file = null // open handle while the wanted entry streams
  let found = false
  return {
    found: () => found,
    sink: new Writable({
      async write(chunk, _encoding, done) {
        try {
          pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
          for (;;) {
            if (left > 0) {
              const take = Math.min(left, pending.length)
              if (take === 0) break
              if (file) await file.write(pending.subarray(0, take))
              pending = pending.subarray(take)
              left -= take
              if (left > 0) break
              if (file) {
                await file.close()
                file = null
              }
            }
            if (padding > 0) {
              const skip = Math.min(padding, pending.length)
              pending = pending.subarray(skip)
              padding -= skip
              if (padding > 0) break
            }
            if (pending.length < 512) break
            const header = pending.subarray(0, 512)
            pending = pending.subarray(512)
            if (header.every((b) => b === 0)) continue // end-of-archive blocks
            const text = (from, length) => header.toString('utf8', from, from + length).replace(/\0.*$/s, '')
            const prefix = text(345, 155)
            const name = prefix ? `${prefix}/${text(0, 100)}` : text(0, 100)
            const size = Number.parseInt(text(124, 12).trim() || '0', 8)
            const type = text(156, 1)
            left = size
            padding = (512 - (size % 512)) % 512
            if ((type === '0' || type === '') && name === wanted) {
              found = true
              file = await open(to, 'w')
            }
          }
          done()
        } catch (e) {
          done(e)
        }
      },
      async final(done) {
        try {
          if (file) await file.close()
          done()
        } catch (e) {
          done(e)
        }
      },
    }),
  }
}

async function main() {
  const mobile = ['ios', 'android'].includes(process.env.TAURI_ENV_PLATFORM ?? '')
  if (mobile && !targetArg) {
    console.log('fetch-opencode: phones run no agents; nothing to fetch.')
    return
  }
  const triple = targetArg ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTriple()
  const target = lock.targets[triple]
  if (!target) {
    throw new Error(
      `opencode.lock.json has no OpenCode build for ${triple}. It has: ${Object.keys(lock.targets).join(', ')}.`,
    )
  }
  const exe = triple.includes('windows') ? '.exe' : ''
  const out = join(outDir, `astra-opencode-${triple}${exe}`)
  const stampPath = join(outDir, `.astra-opencode-${triple}.json`)
  const stamp = JSON.stringify({ version: lock.version, integrity: target.integrity })
  await mkdir(outDir, { recursive: true })

  if (placeholder) {
    // Never over a real binary, and never with a stamp: a later real run always replaces it.
    const there = await stat(out).catch(() => null)
    if (!there) await writeFile(out, '')
    console.log(`fetch-opencode: ${there ? 'kept' : 'wrote a placeholder for'} ${out}`)
    return
  }

  const current = await readFile(stampPath, 'utf8').catch(() => null)
  const size = (await stat(out).catch(() => null))?.size ?? 0
  if (current === stamp && size > 0) {
    console.log(`fetch-opencode: OpenCode ${lock.version} for ${triple} is already in place.`)
    return
  }

  const [algorithm, expected] = target.integrity.split('-', 2)
  if (algorithm !== 'sha512' || !expected) throw new Error(`Unsupported integrity value for ${triple}.`)
  const base = target.package.split('/').pop()
  const url = `${lock.registry}/${target.package}/-/${base}-${lock.version}.tgz`
  console.log(`fetch-opencode: downloading ${target.package}@${lock.version} …`)
  const res = await fetch(url, { redirect: 'error' })
  if (!res.ok || !res.body) throw new Error(`${url} answered ${res.status}.`)

  const partial = `${out}.partial`
  const hash = createHash('sha512')
  const { sink, found } = extractOne(`package/bin/opencode${exe}`, partial)
  try {
    const body = Readable.fromWeb(res.body)
    body.on('data', (chunk) => hash.update(chunk))
    await pipeline(body, createGunzip(), sink)
    const actual = hash.digest('base64')
    if (actual !== expected) {
      throw new Error(
        `The download does not match opencode.lock.json (expected sha512-${expected}, got sha512-${actual}). Nothing was kept.`,
      )
    }
    if (!found()) throw new Error(`The package has no bin/opencode${exe}.`)
    await chmod(partial, 0o755)
    await rm(stampPath, { force: true })
    await rename(partial, out)
    await writeFile(stampPath, stamp)
  } finally {
    await rm(partial, { force: true })
  }
  console.log(`fetch-opencode: wrote ${out}`)
}

main().catch((e) => {
  console.error(`fetch-opencode: ${e.message}`)
  process.exit(1)
})
