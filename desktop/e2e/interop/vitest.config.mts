import { defineConfig } from 'vitest/config'

// The interop tests: the earlier phone app's Rust code (`aries-interop`, beside this
// file) against the Electron app's bridge, with a service, a relay and a
// home of their own. `pnpm run interop` builds what they run first.
export default defineConfig({
  test: { include: ['e2e/interop/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false },
})
