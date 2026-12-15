// Computer use (Settings › Computer use; the service's `computer.rs`): on a
// Mac the agents' Cua Driver runs embedded, acting with Aries's own
// Accessibility and Screen Recording grants. These are asked for and
// checked here, as only the app can.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { app, BrowserWindow, desktopCapturer, ipcMain, shell, systemPreferences } from 'electron'

import type { SkydiveConfig } from '../shared/bridge'
import { showGrantDock } from './grantDock'
import { t } from './i18n'

const PANE = 'x-apple.systempreferences:com.apple.preference.security'

export interface ComputerPermissions {
  /** Whether this computer asks for these grants at all (a Mac). */
  mac: boolean
  accessibility: boolean
  screenRecording: boolean
}

function permissions(): ComputerPermissions {
  if (process.platform !== 'darwin') return { mac: false, accessibility: true, screenRecording: true }
  return {
    mac: true,
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    screenRecording: systemPreferences.getMediaAccessStatus('screen') === 'granted',
  }
}

ipcMain.handle('computer:permissions', () => permissions())

/** Tells the pages a grant came, so Settings shows it without waiting to be in front again. */
function changed(): void {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed()) window.webContents.send('computer:permissionsChanged', permissions())
}

ipcMain.handle('computer:ask', async (_event, which: unknown) => {
  if (process.platform !== 'darwin') return permissions()
  if (which === 'accessibility') {
    // Not macOS's own prompt: the pane, with Aries to drag into its list.
    if (!systemPreferences.isTrustedAccessibilityClient(false)) {
      await shell.openExternal(`${PANE}?Privacy_Accessibility`)
      void showGrantDock(t('Accessibility'), () => systemPreferences.isTrustedAccessibilityClient(false), changed)
    }
  } else if (which === 'screenRecording') {
    // Asking for the screen's sources is what puts Aries in the list.
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => [])
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
      await shell.openExternal(`${PANE}?Privacy_ScreenCapture`)
      void showGrantDock(
        t('Screen Recording'),
        () => systemPreferences.getMediaAccessStatus('screen') === 'granted',
        changed,
      )
    }
  }
  return permissions()
})

/** OpenSkydive (`openskydive/`), the voice capsule that works the Mac's apps. */
const SKYDIVE_SITE = 'https://caoxing9.github.io/openskydive/'

/**
 * The OpenSkydive Aries carries, `Contents/Resources/OpenSkydive.app`
 * (`scripts/stage-openskydive.sh`); null in a build without it, or run
 * from source.
 */
function carriedSkydive(): string | null {
  if (!app.isPackaged) return null
  const path = join(process.resourcesPath, 'OpenSkydive.app')
  return existsSync(path) ? path : null
}

/**
 * The OpenSkydive binary whose settings Aries shows: the carried copy's,
 * else one installed on its own (a build run from source).
 */
function skydiveBinary(): string | null {
  if (process.platform !== 'darwin') return null
  const apps = [carriedSkydive(), '/Applications/OpenSkydive.app', join(homedir(), 'Applications/OpenSkydive.app')]
  for (const path of apps) {
    const binary = path && join(path, 'Contents/MacOS/openskydive')
    if (binary && existsSync(binary)) return binary
  }
  return null
}

/** Runs `openskydive config …` and reads the settings it prints; null when there is none. */
function skydiveConfig(args: string[], stdin?: string): Promise<SkydiveConfig | null> {
  const binary = skydiveBinary()
  if (!binary) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ['config', ...args], { timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr.trim() || error.message))
      try {
        resolve(JSON.parse(stdout) as SkydiveConfig)
      } catch {
        reject(new Error('OpenSkydive gave no settings'))
      }
    })
    // The key goes in on stdin, never on the command line.
    child.stdin?.end(stdin ?? '')
  })
}

const PROVIDERS = new Set(['gemini', 'openai', 'local'])
const SETTINGS = new Set(['provider', 'voice', 'model.gemini', 'model.openai', 'model.local', 'endpoint.local'])

// Settings › Computer use › OpenSkydive: its model, key and voice, kept by
// OpenSkydive itself (its defaults and the login keychain).
ipcMain.handle('computer:skydiveConfig', () => skydiveConfig([]))
ipcMain.handle('computer:skydiveSet', (_event, name: unknown, value: unknown) => {
  if (typeof name !== 'string' || !SETTINGS.has(name) || typeof value !== 'string') throw new Error('Unknown setting')
  return skydiveConfig(['set', name, value])
})
ipcMain.handle('computer:skydiveKey', (_event, provider: unknown, key: unknown) => {
  if (typeof provider !== 'string' || !PROVIDERS.has(provider) || typeof key !== 'string')
    throw new Error('Unknown model')
  return skydiveConfig(['key', provider], key)
})

// The sidebar's capsule button: brings up or puts away OpenSkydive's capsule
// with its `openskydive://toggle` link, given to the copy inside Aries (so
// it needs no install of its own), else to one installed on its own; where
// there is none, its page. Whether it was there to answer.
ipcMain.handle('computer:skydive', async () => {
  if (process.platform !== 'darwin') return false
  const carried = carriedSkydive()
  if (carried) {
    const opened = await new Promise<boolean>((resolve) =>
      execFile('/usr/bin/open', ['-a', carried, 'openskydive://toggle'], (error) => resolve(!error)),
    )
    if (opened) return true
  }
  if (app.getApplicationNameForProtocol('openskydive://')) {
    await shell.openExternal('openskydive://toggle')
    return true
  }
  await shell.openExternal(SKYDIVE_SITE)
  return false
})
