// Computer use (Settings › Computer use; the service's `computer.rs`): on a
// Mac the agents' Cua Driver runs embedded, acting with Aries's own
// Accessibility and Screen Recording grants. These are asked for and
// checked here, as only the app can.

import { execFile } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'

import { BrowserWindow, desktopCapturer, ipcMain, shell, systemPreferences } from 'electron'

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

/**
 * OpenSkydive (`openskydive/`), the voice capsule that works the Mac's apps.
 * Aries does not carry it: it is off until the person turns it on in Settings
 * › Computer use, which downloads its notarized app from its own releases
 * into `~/.aries/openskydive`, in a dot folder so it is not one more app in
 * /Applications or Spotlight. macOS lists it on its own under Accessibility
 * and Screen Recording, by its bundle id, and in the Dock while it runs.
 */
const SKYDIVE_SITE = 'https://caoxing9.github.io/openskydive/'
const SKYDIVE_RELEASES = 'https://github.com/caoxing9/openskydive/releases/latest'
const SKYDIVE_LATEST = 'https://api.github.com/repos/caoxing9/openskydive/releases/latest'
const SKYDIVE_HOME = join(homedir(), '.aries', 'openskydive')
const SKYDIVE_COPY = join(SKYDIVE_HOME, 'OpenSkydive.app')
/** Present while OpenSkydive is on: its star in the sidebar, its capsule, its settings. */
const SKYDIVE_ON = join(SKYDIVE_HOME, 'enabled')

const run = (file: string, args: string[]): Promise<boolean> =>
  new Promise((resolve) => execFile(file, args, (error) => resolve(!error)))

/** The OpenSkydive app to run: the downloaded one, else one installed on its own; null without one. */
function skydiveApp(): string | null {
  if (process.platform !== 'darwin') return null
  const apps = [SKYDIVE_COPY, '/Applications/OpenSkydive.app', join(homedir(), 'Applications/OpenSkydive.app')]
  return apps.find((path) => existsSync(join(path, 'Contents/MacOS/openskydive'))) ?? null
}

/** The OpenSkydive binary whose settings Aries shows, while it is on. */
function skydiveBinary(): string | null {
  const app = skydiveApp()
  return app && existsSync(SKYDIVE_ON) ? join(app, 'Contents/MacOS/openskydive') : null
}

export interface SkydiveStatus {
  /** Whether it is on: the star shows and the capsule may come up. */
  enabled: boolean
  /** Whether its app is on this Mac. */
  installed: boolean
  downloading: boolean
}

let downloading = false

function skydiveStatus(): SkydiveStatus {
  return { enabled: existsSync(SKYDIVE_ON), installed: !!skydiveApp(), downloading }
}

/** Tells the pages it came, went or was turned on or off. */
function skydiveChanged(): void {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed()) window.webContents.send('computer:skydiveChanged', skydiveStatus())
}

/** The newest release's app (`OpenSkydive-<version>.zip`), downloaded and unpacked into `SKYDIVE_HOME`. */
async function downloadSkydive(): Promise<void> {
  const releaseRes = await fetch(SKYDIVE_LATEST, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!releaseRes.ok) throw new Error(`HTTP ${releaseRes.status}`)
  const release = (await releaseRes.json()) as { assets?: { name: string; browser_download_url: string }[] }
  const asset = release.assets?.find((a) => /^OpenSkydive.*\.zip$/i.test(a.name))
  if (!asset) throw new Error(t('OpenSkydive has no download yet. Its page has the latest.'))
  const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  if (!response.body) throw new Error('Empty OpenSkydive download')
  await mkdir(SKYDIVE_HOME, { recursive: true })
  const zip = join(SKYDIVE_HOME, 'download.zip')
  const next = join(SKYDIVE_HOME, 'unpacked')
  try {
    await pipeline(Readable.fromWeb(response.body as WebReadableStream), createWriteStream(zip))
    await rm(next, { recursive: true, force: true })
    // ditto keeps the signature and its extended attributes whole.
    if (!(await run('/usr/bin/ditto', ['-x', '-k', zip, next]))) throw new Error('Could not unpack OpenSkydive')
    const unpacked = join(next, 'OpenSkydive.app')
    if (!existsSync(join(unpacked, 'Contents/MacOS/openskydive'))) throw new Error('Not an OpenSkydive download')
    await rm(SKYDIVE_COPY, { recursive: true, force: true })
    await rename(unpacked, SKYDIVE_COPY)
  } finally {
    await rm(zip, { force: true })
    await rm(next, { recursive: true, force: true })
  }
}

/** Ends a running capsule (the app keeps its place on disk). */
const quitSkydive = (): Promise<boolean> =>
  run('/usr/bin/pkill', ['-f', join(SKYDIVE_COPY, 'Contents/MacOS/openskydive')])

// A capsule left running by an older Aries (which started it whether or not it
// was on), or by an Aries that quit, must not outlive the switch being off.
if (process.platform === 'darwin' && !existsSync(SKYDIVE_ON)) void quitSkydive()

ipcMain.handle('computer:skydiveStatus', () => skydiveStatus())
ipcMain.handle('computer:skydiveEnable', async (_event, on: unknown) => {
  if (process.platform !== 'darwin') return skydiveStatus()
  if (on) {
    if (!skydiveApp()) {
      if (downloading) return skydiveStatus()
      downloading = true
      skydiveChanged()
      try {
        await downloadSkydive()
      } finally {
        downloading = false
        skydiveChanged()
      }
    }
    await mkdir(SKYDIVE_HOME, { recursive: true })
    await writeFile(SKYDIVE_ON, '')
  } else {
    await rm(SKYDIVE_ON, { force: true })
    await quitSkydive()
  }
  skydiveChanged()
  return skydiveStatus()
})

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
// with its `openskydive://toggle` link, given to the downloaded app, else to
// one installed on its own; where it is not on, its page. Whether it was
// there to answer.
ipcMain.handle('computer:skydive', async () => {
  if (process.platform !== 'darwin') return false
  const own = skydiveApp()
  if (own && existsSync(SKYDIVE_ON) && (await run('/usr/bin/open', ['-a', own, 'openskydive://toggle']))) return true
  await shell.openExternal(own ? SKYDIVE_SITE : SKYDIVE_RELEASES)
  return false
})
