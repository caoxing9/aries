import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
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
          'zustand',
          '@aries/core',
          '@aries/bridge',
        ],
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, 'src/preload/index.ts'),
          island: resolve(import.meta.dirname, 'src/preload/island.ts'),
        },
      },
    },
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve(import.meta.dirname, 'src/renderer/src'),
        clsx: 'cn',
        'tailwind-merge': 'cn/config',
      },
    },
    plugins: [react(), tailwindcss()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, 'src/renderer/index.html'),
          island: resolve(import.meta.dirname, 'src/renderer/island.html'),
        },
      },
    },
  },
})
