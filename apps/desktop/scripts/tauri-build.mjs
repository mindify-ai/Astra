#!/usr/bin/env node

// `tauri build`, with the arguments passed through: `pnpm app:build --target aarch64-apple-darwin`.
//
// On macOS, Tauri's .dmg step ends by scripting Finder to lay out the disk image's window. That step is cosmetic
// and unreliable: Finder answers "Can't set statusbar visible of container window" (-10006) when the window isn't
// ready, and the whole build fails with a finished Astra.app and no .dmg. Tauri leaves the step out when CI=true,
// which is how the release workflow has always built the .dmg people download. So build the same way here: the
// image holds Astra.app and the Applications link, in Finder's default layout.
//
// To get the laid-out window anyway, set TAURI_BUNDLER_DMG_IGNORE_CI=true.

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const tauri = createRequire(import.meta.url).resolve('@tauri-apps/cli/tauri.js')
const env = { ...process.env }
if (process.platform === 'darwin' && !env.CI) env.CI = 'true'

const { status, signal, error } = spawnSync(process.execPath, [tauri, 'build', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
})
if (error) throw error
if (signal) process.kill(process.pid, signal)
process.exit(status ?? 1)
