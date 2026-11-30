import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  // electron-updater goes into the main bundle: the packaged app then
  // carries no node_modules at all (`electron-builder.yml`).
  main: { build: { externalizeDeps: { exclude: ['electron-updater'] } } },
  preload: {},
  renderer: {
    resolve: { alias: { '@': resolve(import.meta.dirname, 'src/renderer/src') } },
    plugins: [react(), tailwindcss()],
  },
})
