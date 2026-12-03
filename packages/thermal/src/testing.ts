/// <reference types="node" />
/**
 * For tests that run in Node: start a solver from the module on disk, where the app would fetch it.
 * Stand it in for `loadSolver` with `vi.mock('@astra/thermal', …)`.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSolver, type Solver } from './index'

let bytes: Uint8Array<ArrayBuffer> | undefined

export async function solverFromDisk(): Promise<Solver> {
  // A path, not `solverUrl`: under a browser-like test environment that is an http address.
  bytes ??= new Uint8Array(readFileSync(join(import.meta.dirname, 'generated', 'astra_thermal.wasm')))
  return createSolver(bytes)
}
