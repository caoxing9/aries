import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  // The main process's packages go into its bundle: the packaged app then
  // carries no node_modules at all (`electron-builder.yml`). A package the
  // main process imports and this list lacks is missing in a packaged app.
  main: {
    build: {
      externalizeDeps: {
        exclude: [
          'electron-updater',
          'ws',
          '@noble/ciphers',
          '@noble/curves',
          '@noble/hashes',
          'bonjour-service',
          'fflate',
          'qrcode',
          'tweetnacl',
          // The workspace's own packages, TypeScript sources.
          '@aries/core',
          '@aries/bridge',
        ],
      },
    },
  },
  preload: {},
  renderer: {
    resolve: { alias: { '@': resolve(import.meta.dirname, 'src/renderer/src') } },
    plugins: [react(), tailwindcss()],
  },
})
