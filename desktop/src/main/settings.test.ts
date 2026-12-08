import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => tmpdir() },
  ipcMain: { handle: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}))

import { commandLine, findCli, installOf, readSettingsFile, versionOf, writeSettingsFile } from './settings'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))

describe('settings CLI install detection', () => {
  it('recognizes native agy, native claude, brew, and npm installs', () => {
    expect(installOf('/Users/me/.local/bin/agy')).toEqual({ kind: 'agy-native' })
    expect(installOf('/Users/me/.local/share/antigravity/bin/agy')).toEqual({ kind: 'agy-native' })
    expect(installOf('/opt/homebrew/Caskroom/antigravity-cli/1.5.21/agy')).toEqual({
      kind: 'brew-cask',
      name: 'antigravity-cli',
    })
    expect(installOf('/Users/me/.local/share/claude/versions/2.1.321')).toEqual({ kind: 'claude-native' })
    expect(installOf('/opt/homebrew/Cellar/codex/0.1.0/bin/codex')).toEqual({ kind: 'brew-formula', name: 'codex' })
    expect(installOf('/usr/local/lib/node_modules/@openai/codex/bin/codex')).toEqual({
      kind: 'npm',
      name: '@openai/codex',
    })
  })

  it('produces the right manual update command line', () => {
    expect(commandLine({ kind: 'agy-native' })).toBe('agy update')
    expect(commandLine({ kind: 'claude-native' })).toBe('claude update')
    expect(commandLine({ kind: 'brew-cask', name: 'antigravity-cli' })).toBe('brew upgrade --cask antigravity-cli')
  })

  it('extracts semantic versions and finds native agy on macOS', () => {
    expect(versionOf('agy 1.5.21')).toBe('1.5.21')
    expect(versionOf('2.1.321 (Claude Code)')).toBe('2.1.321')
    if (process.platform === 'darwin') {
      const home = mkdtempSync(join(tmpdir(), 'aries-find-cli-'))
      roots.push(home)
      const bin = join(home, '.local/bin/agy')
      mkdirSync(join(home, '.local/bin'), { recursive: true })
      writeFileSync(bin, '#!/bin/sh\n')
      expect(findCli('antigravity', home)).toBe(bin)
    }
  })

  it('persists turnDuration in settings.json across unrelated edits and resets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-settings-file-'))
    roots.push(dir)
    const prev = process.env.ARIES_DATA_DIR
    process.env.ARIES_DATA_DIR = dir
    try {
      writeSettingsFile({ turnDuration: 'top-right' })
      expect(readSettingsFile()).toEqual({ turnDuration: 'top-right' })

      // Editing an unrelated key preserves turnDuration.
      writeSettingsFile({ compact: true })
      expect(readSettingsFile()).toEqual({ turnDuration: 'top-right', compact: true })

      // Resetting clears turnDuration without disturbing other keys.
      writeSettingsFile({ turnDuration: null })
      expect(readSettingsFile()).toEqual({ compact: true })
    } finally {
      if (prev === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prev
    }
  })
})
