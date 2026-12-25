// Computer use (Settings › Computer use; the service's `computer.rs`): on a
// Mac the agents' Cua Driver runs embedded, acting with Aries's own
// Accessibility and Screen Recording grants. These are asked for and
// checked here, as only the app can.

import { execFile } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'

import { BrowserWindow, desktopCapturer, ipcMain, shell, systemPreferences } from 'electron'

import type { SkydiveConfig } from '../shared/bridge'
import { type GrantStep, showGrantDock } from './grantDock'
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

/** The grants, in the order they are asked for, each with how to get to its list. */
function grantSteps(): (GrantStep & { id: 'accessibility' | 'screenRecording' })[] {
  return [
    {
      id: 'accessibility',
      what: t('Accessibility'),
      hint: t('Lets Aries click and type in your apps'),
      granted: () => systemPreferences.isTrustedAccessibilityClient(false),
      // Not macOS's own prompt: the pane, with Aries to drag into its list.
      open: () => shell.openExternal(`${PANE}?Privacy_Accessibility`),
    },
    {
      id: 'screenRecording',
      what: t('Screen Recording'),
      hint: t('Lets Aries see your apps’ windows'),
      granted: () => systemPreferences.getMediaAccessStatus('screen') === 'granted',
      open: async () => {
        // Asking for the screen's sources is what puts Aries in the list.
        await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => [])
        await shell.openExternal(`${PANE}?Privacy_ScreenCapture`)
      },
    },
  ]
}

// The one asked for, then the other when it is missing too: computer use needs both.
ipcMain.handle('computer:ask', async (_event, which: unknown) => {
  if (process.platform !== 'darwin') return permissions()
  const missing = grantSteps().filter((step) => !step.granted())
  const asked = missing.find((step) => step.id === which)
  if (asked) {
    await asked.open()
    void showGrantDock([asked, ...missing.filter((step) => step !== asked)], changed)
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
 * While it is on, Aries looks for a newer release now and then and puts it
 * in place of its copy (`updateSkydive`); every release is signed alike, so
 * the grants carry over.
 */
const SKYDIVE_SITE = 'https://caoxing9.github.io/openskydive/'
const SKYDIVE_RELEASES = 'https://github.com/caoxing9/openskydive/releases/latest'
const SKYDIVE_LATEST = 'https://api.github.com/repos/caoxing9/openskydive/releases/latest'
const SKYDIVE_HOME = join(homedir(), '.aries', 'openskydive')
const SKYDIVE_COPY = join(SKYDIVE_HOME, 'OpenSkydive.app')
/** Present while OpenSkydive is on: its star in the sidebar, its capsule, its settings. */
const SKYDIVE_ON = join(SKYDIVE_HOME, 'enabled')
/** The release tag the copy came from; none for a copy from before Aries kept it. */
const SKYDIVE_RELEASE = join(SKYDIVE_HOME, 'release')
/** What the capsule writes as it works: untouched for a while, it is not in the middle of anything. */
const SKYDIVE_LOG = join(homedir(), 'Library/Logs/OpenSkydive.log')
const SKYDIVE_BINARY = join(SKYDIVE_COPY, 'Contents/MacOS/openskydive')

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

interface SkydiveRelease {
  tag: string
  zip: string
}

/** The newest release: its tag and its app's zip (`OpenSkydive-<version>.zip`). */
async function latestSkydive(): Promise<SkydiveRelease> {
  const releaseRes = await fetch(SKYDIVE_LATEST, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!releaseRes.ok) throw new Error(`HTTP ${releaseRes.status}`)
  const release = (await releaseRes.json()) as {
    tag_name?: string
    assets?: { name: string; browser_download_url: string }[]
  }
  const asset = release.assets?.find((a) => /^OpenSkydive.*\.zip$/i.test(a.name))
  if (!asset) throw new Error(t('OpenSkydive has no download yet. Its page has the latest.'))
  return { tag: release.tag_name || asset.browser_download_url, zip: asset.browser_download_url }
}

/** A release's app (the newest when none is given), downloaded and unpacked in place of the copy in `SKYDIVE_HOME`. */
async function downloadSkydive(release?: SkydiveRelease): Promise<void> {
  const { tag, zip: url } = release ?? (await latestSkydive())
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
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
    await writeFile(SKYDIVE_RELEASE, tag)
  } finally {
    await rm(zip, { force: true })
    await rm(next, { recursive: true, force: true })
  }
}

/** Ends a running capsule (the app keeps its place on disk). */
const quitSkydive = (): Promise<boolean> => run('/usr/bin/pkill', ['-f', SKYDIVE_BINARY])

const skydiveRunning = (): Promise<boolean> => run('/usr/bin/pgrep', ['-f', SKYDIVE_BINARY])

/** Whether the capsule has written nothing for ten minutes: no conversation to cut off. */
async function skydiveQuiet(): Promise<boolean> {
  try {
    return Date.now() - (await stat(SKYDIVE_LOG)).mtimeMs > 10 * 60_000
  } catch {
    return true
  }
}

let updating = false

/**
 * Puts the newest release in place of the copy when it is another than the
 * one the copy came from. A capsule at work is left alone (asked again
 * later); a quiet one is quit and started again on the new copy. `now`:
 * asked for in Settings (a copy too old for them), so even one at work.
 */
async function updateSkydive(now = false): Promise<void> {
  if (updating || downloading || !existsSync(SKYDIVE_ON) || !existsSync(SKYDIVE_BINARY)) return
  updating = true
  try {
    const latest = await latestSkydive()
    const have = existsSync(SKYDIVE_RELEASE) ? (await readFile(SKYDIVE_RELEASE, 'utf8')).trim() : ''
    if (latest.tag === have) return
    const running = await skydiveRunning()
    if (running && !now && !(await skydiveQuiet())) return
    if (now) {
      downloading = true
      skydiveChanged()
    }
    await downloadSkydive(latest)
    if (running) {
      await quitSkydive()
      for (let i = 0; i < 30 && (await skydiveRunning()); i++) await new Promise((r) => setTimeout(r, 100))
      await run('/usr/bin/open', ['-g', '-a', SKYDIVE_COPY])
    }
    console.log(`OpenSkydive updated to ${latest.tag}`)
  } catch (error) {
    console.warn('Could not update OpenSkydive:', (error as Error).message)
    if (now) throw error
  } finally {
    updating = false
    if (now) {
      downloading = false
      skydiveChanged()
    }
  }
}

// A while after Aries starts, then every hour.
if (process.platform === 'darwin') {
  setTimeout(() => void updateSkydive(), 30_000)
  setInterval(() => void updateSkydive(), 60 * 60_000)
}

// A capsule left running by an older Aries (which started it whether or not it
// was on), or by an Aries that quit, must not outlive the switch being off.
if (process.platform === 'darwin' && !existsSync(SKYDIVE_ON)) void quitSkydive()

ipcMain.handle('computer:skydiveStatus', () => skydiveStatus())
// Settings found the copy too old for what they show: the newest, now.
ipcMain.handle('computer:skydiveUpdate', async () => {
  if (process.platform === 'darwin') await updateSkydive(true)
  return skydiveStatus()
})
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

/** Runs `openskydive config …` and reads the JSON it prints; null when there is no OpenSkydive. */
function skydiveRun<T>(args: string[], stdin?: string, timeout = 10_000): Promise<T | null> {
  const binary = skydiveBinary()
  if (!binary) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ['config', ...args], { timeout }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr.trim().replace(/^openskydive: /, '') || error.message))
      try {
        resolve(JSON.parse(stdout) as T)
      } catch {
        reject(new Error('OpenSkydive gave no settings'))
      }
    })
    // The key goes in on stdin, never on the command line.
    child.stdin?.end(stdin ?? '')
  })
}

const skydiveConfig = (args: string[], stdin?: string): Promise<SkydiveConfig | null> =>
  skydiveRun<SkydiveConfig>(args, stdin)

const PROVIDERS = new Set(['gemini', 'openai', 'custom'])
const SETTINGS = new Set([
  'provider',
  'voice',
  'model.gemini',
  'model.openai',
  'model.local',
  'model.custom',
  'model.codex',
  'endpoint.local',
  'endpoint.custom',
])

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
// What the local or custom server offers, asked by OpenSkydive (it holds the
// key), or what the ChatGPT plan offers through the person's Codex CLI.
ipcMain.handle('computer:skydiveModels', async (_event, provider: unknown) => {
  if (provider !== 'local' && provider !== 'custom' && provider !== 'codex') throw new Error('Unknown model')
  // Codex starts once to answer: give it longer.
  return (await skydiveRun<{ models: string[] }>(['models', provider], undefined, 45_000))?.models ?? []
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
