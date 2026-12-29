import { mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sentMessages: { channel: string; args: unknown[] }[] = []

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => tmpdir() },
  ipcMain: { handle: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}))

vi.mock('./window', () => ({
  sendToAll: (channel: string, ...args: unknown[]) => {
    sentMessages.push({ channel, args })
  },
}))

import { readSettingsFile, stopWatchingSettingsFile, watchSettingsFile, writeSettingsFile } from './settings'

const roots: string[] = []
beforeEach(() => {
  sentMessages.length = 0
})
afterEach(() => {
  stopWatchingSettingsFile()
  roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
})

describe('settings file persistence and watching', () => {
  it('persists turnDuration in settings.json across unrelated edits and resets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-settings-file-'))
    roots.push(dir)
    const prev = process.env.ARIES_DATA_DIR
    process.env.ARIES_DATA_DIR = dir
    try {
      writeSettingsFile({ turnDuration: 'top-right' })
      expect(readSettingsFile()).toEqual({ turnDuration: 'top-right' })

      writeSettingsFile({ compact: true })
      expect(readSettingsFile()).toEqual({ turnDuration: 'top-right', compact: true })

      writeSettingsFile({ turnDuration: null })
      expect(readSettingsFile()).toEqual({ compact: true })
    } finally {
      if (prev === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prev
    }
  })

  it('keeps watching settings.json across rename+change atomic saves and delete/recreate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-settings-watch-'))
    roots.push(dir)
    const prev = process.env.ARIES_DATA_DIR
    process.env.ARIES_DATA_DIR = dir
    const file = join(dir, 'settings.json')
    try {
      writeFileSync(file, JSON.stringify({ compact: false }))
      watchSettingsFile()

      const tmp = join(dir, 'settings.tmp.json')
      writeFileSync(tmp, JSON.stringify({ compact: true }))
      renameSync(tmp, file)
      await new Promise((r) => setTimeout(r, 20))
      writeFileSync(file, JSON.stringify({ compact: true, fontSize: 15 }))

      await vi.waitFor(
        () => {
          expect(sentMessages.at(-1)).toEqual({
            channel: 'settings:fileChanged',
            args: [{ compact: true, fontSize: 15 }],
          })
        },
        { timeout: 3000 },
      )

      writeFileSync(file, JSON.stringify({ compact: true, fontSize: 16 }))
      await vi.waitFor(
        () => {
          expect(sentMessages.at(-1)).toEqual({
            channel: 'settings:fileChanged',
            args: [{ compact: true, fontSize: 16 }],
          })
        },
        { timeout: 3000 },
      )

      unlinkSync(file)
      await new Promise((r) => setTimeout(r, 250))

      writeFileSync(file, JSON.stringify({ compact: false, fontSize: 18 }))
      await vi.waitFor(
        () => {
          expect(sentMessages.at(-1)).toEqual({
            channel: 'settings:fileChanged',
            args: [{ compact: false, fontSize: 18 }],
          })
        },
        { timeout: 3000 },
      )

      writeFileSync(file, JSON.stringify({ compact: false, fontSize: 19 }))
      await vi.waitFor(
        () => {
          expect(sentMessages.at(-1)).toEqual({
            channel: 'settings:fileChanged',
            args: [{ compact: false, fontSize: 19 }],
          })
        },
        { timeout: 3000 },
      )
    } finally {
      stopWatchingSettingsFile()
      if (prev === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prev
    }
  })
})
