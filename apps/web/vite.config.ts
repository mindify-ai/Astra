import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import pkg from './package.json' with { type: 'json' }

/**
 * Writes `version.json` beside the app: its version and the hashed path of its entry script, which changes
 * whenever any of the app's code does. An open page compares it with its own entry (`webUpdates` in
 * @astra/client) to notice a new deploy and offer to reload onto it.
 */
function buildManifest(): Plugin {
  let base = '/'
  return {
    name: 'astra-version-json',
    apply: 'build',
    configResolved(config) {
      base = config.base
    },
    generateBundle(_, bundle) {
      const entry = Object.values(bundle).find((c) => c.type === 'chunk' && c.isEntry)
      if (!entry) this.error('version.json: the build has no entry script')
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: `${JSON.stringify({ version: pkg.version, entry: `${base}${entry.fileName}` })}\n`,
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), buildManifest()],
  define: { __ASTRA_VERSION__: JSON.stringify(pkg.version) },
  server: { port: 5173, strictPort: true, host: '127.0.0.1' },
  preview: { port: 4173, strictPort: true, host: '127.0.0.1' },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks: (id) =>
          id.includes('node_modules/react') || id.includes('node_modules/@tanstack') ? 'vendor' : undefined,
      },
    },
  },
})
