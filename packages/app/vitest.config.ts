import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    // Stylesheets are skipped in tests, except KaTeX's: exported pages carry it, and a test reads one.
    css: { include: [/katex\.min\.css/] },
  },
})
