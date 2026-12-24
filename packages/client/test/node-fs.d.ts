// The client package doesn't depend on Node types; these are the Node APIs its tests use.
declare module 'node:fs' {
  export function readFileSync(path: URL, encoding: 'utf8'): string
  export function readFileSync(path: string): Uint8Array<ArrayBuffer>
  export function writeFileSync(path: string, data: string | Uint8Array): void
  export function mkdirSync(path: string, options: { recursive: true }): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options: { recursive: true; force: true }): void
  export function readdirSync(
    path: string,
    options: { recursive: true; withFileTypes: true },
  ): { name: string; parentPath: string; isFile(): boolean }[]
}
declare module 'node:os' {
  export function tmpdir(): string
}
declare module 'node:child_process' {
  export function execFileSync(file: string, args: string[], options: { cwd: string; stdio: 'pipe' }): unknown
}
