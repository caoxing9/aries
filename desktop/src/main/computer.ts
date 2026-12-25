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
import { isAtLeastMacOS } from './macosVersion'

const PANE = 'x-apple.systempreferences:com.apple.preference.security'

export interface ComputerPermissions {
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

function changed(): void {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed()) window.webContents.send('computer:permissionsChanged', permissions())
}

function grantSteps(): (GrantStep & { id: 'accessibility' | 'screenRecording' })[] {
  return [
    {
      id: 'accessibility',
      what: t('Accessibility'),
      hint: t('Lets Aries click and type in your apps'),
      granted: () => systemPreferences.isTrustedAccessibilityClient(false),
      open: () => shell.openExternal(`${PANE}?Privacy_Accessibility`),
    },
    {
      id: 'screenRecording',
      what: t('Screen Recording'),
      hint: t('Lets Aries see your apps’ windows'),
      granted: () => systemPreferences.getMediaAccessStatus('screen') === 'granted',
      open: async () => {
        await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => [])
        await shell.openExternal(`${PANE}?Privacy_ScreenCapture`)
      },
    },
  ]
}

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

const SKYDIVE_MINIMUM_MACOS = 14
const SKYDIVE_SITE = 'https://caoxing9.github.io/openskydive/'
const SKYDIVE_RELEASES = 'https://github.com/caoxing9/openskydive/releases/latest'
const SKYDIVE_LATEST = 'https://api.github.com/repos/caoxing9/openskydive/releases/latest'
const SKYDIVE_HOME = join(homedir(), '.aries', 'openskydive')
const SKYDIVE_COPY = join(SKYDIVE_HOME, 'OpenSkydive.app')
const SKYDIVE_ON = join(SKYDIVE_HOME, 'enabled')
const SKYDIVE_RELEASE = join(SKYDIVE_HOME, 'release')
const SKYDIVE_LOG = join(homedir(), 'Library/Logs/OpenSkydive.log')
const SKYDIVE_BINARY = join(SKYDIVE_COPY, 'Contents/MacOS/openskydive')

const run = (file: string, args: string[]): Promise<boolean> =>
  new Promise((resolve) => execFile(file, args, (error) => resolve(!error)))

function skydiveApp(): string | null {
  if (process.platform !== 'darwin') return null
  const apps = [SKYDIVE_COPY, '/Applications/OpenSkydive.app', join(homedir(), 'Applications/OpenSkydive.app')]
  return apps.find((path) => existsSync(join(path, 'Contents/MacOS/openskydive'))) ?? null
}

function skydiveBinary(): string | null {
  const app = skydiveApp()
  return app && existsSync(SKYDIVE_ON) ? join(app, 'Contents/MacOS/openskydive') : null
}

export interface SkydiveStatus {
  supported: boolean
  enabled: boolean
  installed: boolean
  downloading: boolean
}

const skydiveSupported = (): boolean =>
  process.platform === 'darwin' && isAtLeastMacOS(SKYDIVE_MINIMUM_MACOS, process.getSystemVersion())

let downloading = false

function skydiveStatus(): SkydiveStatus {
  const supported = skydiveSupported()
  return { supported, enabled: supported && existsSync(SKYDIVE_ON), installed: !!skydiveApp(), downloading }
}

function skydiveChanged(): void {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed()) window.webContents.send('computer:skydiveChanged', skydiveStatus())
}

interface SkydiveRelease {
  tag: string
  zip: string
}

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

const quitSkydive = (): Promise<boolean> => run('/usr/bin/pkill', ['-f', SKYDIVE_BINARY])

const skydiveRunning = (): Promise<boolean> => run('/usr/bin/pgrep', ['-f', SKYDIVE_BINARY])

async function skydiveQuiet(): Promise<boolean> {
  try {
    return Date.now() - (await stat(SKYDIVE_LOG)).mtimeMs > 10 * 60_000
  } catch {
    return true
  }
}

let updating = false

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

if (process.platform === 'darwin') {
  setTimeout(() => void updateSkydive(), 30_000)
  setInterval(() => void updateSkydive(), 60 * 60_000)
}

if (process.platform === 'darwin' && !existsSync(SKYDIVE_ON)) void quitSkydive()

ipcMain.handle('computer:skydiveStatus', () => skydiveStatus())
ipcMain.handle('computer:skydiveUpdate', async () => {
  if (process.platform === 'darwin') await updateSkydive(true)
  return skydiveStatus()
})
ipcMain.handle('computer:skydiveEnable', async (_event, on: unknown) => {
  if (process.platform !== 'darwin') return skydiveStatus()
  if (on) {
    if (!skydiveSupported()) return skydiveStatus()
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
ipcMain.handle('computer:skydiveModels', async (_event, provider: unknown) => {
  if (provider !== 'local' && provider !== 'custom' && provider !== 'codex') throw new Error('Unknown model')
  return (await skydiveRun<{ models: string[] }>(['models', provider], undefined, 45_000))?.models ?? []
})

ipcMain.handle('computer:skydive', async () => {
  if (process.platform !== 'darwin') return false
  const own = skydiveApp()
  if (own && existsSync(SKYDIVE_ON) && (await run('/usr/bin/open', ['-a', own, 'openskydive://toggle']))) return true
  await shell.openExternal(own ? SKYDIVE_SITE : SKYDIVE_RELEASES)
  return false
})
