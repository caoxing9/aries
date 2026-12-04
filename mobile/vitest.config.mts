import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Logic alone (no native modules): what imports them is mocked in each test.
// The release's scripts too (`scripts/*.test.mjs`).
export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: { include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs'] },
})
