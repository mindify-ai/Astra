// Builds crates/astra-sim-wasm and copies the module to packages/sim/src/generated, where the web and
// desktop builds pick it up. Run it (`pnpm sim:wasm`) after changing crates/astra-sim or the wrapper; the
// module is committed so that building the UI needs no Rust toolchain.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const build = spawnSync(
  'cargo',
  ['build', '-p', 'astra-sim-wasm', '--target', 'wasm32-unknown-unknown', '--profile', 'wasm'],
  { cwd: root, stdio: 'inherit' },
)
if (build.status !== 0) process.exit(build.status ?? 1)

const built = join(root, 'target/wasm32-unknown-unknown/wasm/astra_sim_wasm.wasm')
const out = join(root, 'packages/sim/src/generated/astra_sim.wasm')
mkdirSync(dirname(out), { recursive: true })
copyFileSync(built, out)
console.log(`packages/sim/src/generated/astra_sim.wasm  ${(statSync(out).size / 1024).toFixed(0)} KB`)
