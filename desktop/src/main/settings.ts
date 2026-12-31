import { execFile } from 'node:child_process'
import { existsSync, type FSWatcher, lstatSync, readFileSync, watch } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { app, ipcMain, shell } from 'electron'
import { dataDir, dataPath, readJson, writePrivate } from './bridge/files'
import { serviceHome } from './service'
import { sendToAll } from './window'

export const SETTINGS_KEYS = [
  'appearance',
  'colorTheme',
  'accentColor',
  'backgroundColor',
  'bubbleColor',
  'fontFamily',
  'monoFontFamily',
  'fontSize',
  'contentWidth',
  'contentWidthPercent',
  'compact',
  'tableLines',
  'sidebarTone',
  'linkColor',
  'codeTheme',
  'readFont',
  'messageSize',
  'codeSize',
  'lineHeight',
  'paragraph',
  'bubbleStyle',
  'bubbleSide',
  'bubbleRadius',
  'tableZebra',
  'showDiskUsage',
  'timestamps',
  'turnDuration',
  'radius',
  'composerShape',
  'vibrancy',
  'motion',
] as const
const settingsFile = (): string => dataPath('settings.json')

let lastWritten: string | null = null
let settingsWatcher: FSWatcher | null = null
let settingsTimer: ReturnType<typeof setTimeout> | null = null
let watchingSettings = false
let settingsNeedsReattach = false

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function parseSettingsKeys(v: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (v && typeof v === 'object') for (const k of SETTINGS_KEYS) if (k in v) out[k] = (v as Record<string, unknown>)[k]
  return out
}

export function readSettingsFile(): Record<string, unknown> {
  return parseSettingsKeys(readJson(settingsFile()))
}

export function writeSettingsFile(patch: unknown): void {
  if (!patch || typeof patch !== 'object') return
  const now = readJson(settingsFile())
  const next: Record<string, unknown> = now && typeof now === 'object' ? { ...(now as Record<string, unknown>) } : {}
  for (const k of SETTINGS_KEYS) {
    if (!(k in patch)) continue
    const value = (patch as Record<string, unknown>)[k]
    if (value === null || value === undefined) delete next[k]
    else next[k] = value
  }
  const text = `${JSON.stringify(next, null, 2)}\n`
  if (text === readText(settingsFile())) return
  lastWritten = text
  writePrivate(settingsFile(), text)
  if (watchingSettings && !settingsWatcher) attachSettingsWatcher()
}

export function stopWatchingSettingsFile(): void {
  watchingSettings = false
  settingsNeedsReattach = false
  if (settingsTimer) clearTimeout(settingsTimer)
  settingsTimer = null
  settingsWatcher?.close()
  settingsWatcher = null
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function attachSettingsWatcher(): void {
  settingsWatcher?.close()
  settingsWatcher = null
  settingsNeedsReattach = false
  const file = settingsFile()
  const dir = dirname(file)
  const changed = async () => {
    settingsTimer = null
    const reattach = settingsNeedsReattach
    settingsNeedsReattach = false
    let text: string | null = null
    try {
      text = await readFile(file, 'utf8')
    } catch {}
    if (!watchingSettings) return
    if (reattach) attachSettingsWatcher()
    if (text === null) {
      lastWritten = null
      return
    }
    if (text === lastWritten) return
    lastWritten = text
    try {
      sendToAll('settings:fileChanged', parseSettingsKeys(JSON.parse(text)))
    } catch {}
  }
  const schedule = (reattach: boolean) => {
    if (reattach) settingsNeedsReattach = true
    if (settingsTimer) clearTimeout(settingsTimer)
    settingsTimer = setTimeout(() => void changed(), 150)
  }
  if (isSymlink(file)) {
    try {
      const watcher = watch(file, (event) => {
        schedule(event === 'rename')
      })
      watcher.on('error', () => {
        if (settingsWatcher === watcher) {
          watcher.close()
          settingsWatcher = null
        }
      })
      settingsWatcher = watcher
    } catch {}
    return
  }
  if (!existsSync(dir)) return
  try {
    const watcher = watch(dir, (_event, filename) => {
      if (filename && filename !== 'settings.json') return
      schedule(isSymlink(file))
    })
    watcher.on('error', () => {
      if (settingsWatcher === watcher) {
        watcher.close()
        settingsWatcher = null
      }
    })
    settingsWatcher = watcher
  } catch {}
}

export function watchSettingsFile(): void {
  lastWritten = readText(settingsFile())
  watchingSettings = true
  attachSettingsWatcher()
}

function openSettingsFile(): void {
  if (!existsSync(settingsFile())) {
    writePrivate(settingsFile(), {})
    if (watchingSettings && !settingsWatcher) attachSettingsWatcher()
  }
  if (process.platform === 'darwin') execFile('/usr/bin/open', ['-t', settingsFile()], () => {})
  else void shell.openPath(settingsFile())
}

function openServiceConfigFile(): void {
  const file = join(serviceHome(), 'config.json')
  if (!existsSync(file)) writePrivate(file, {})
  if (process.platform === 'darwin') execFile('/usr/bin/open', ['-t', file], () => {})
  else void shell.openPath(file)
}

function run(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeout = 600_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      { env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const text = `${stdout}${stderr}`
          const last = text
            .split('\n')
            .reverse()
            .find((l) => l.trim())
          reject(new Error(last?.trim() || error.message))
        } else resolve(String(stdout))
      },
    )
  })
}

const FONTS_SCRIPT =
  'ObjC.import("AppKit");' +
  'const fams = $.NSFontManager.sharedFontManager.availableFontFamilies.js.map((x) => x.js).filter((f) => !f.startsWith("."));' +
  'JSON.stringify(fams.map((f) => { const font = $.NSFont.fontWithNameSize(f, 12); return { name: f, fixed: !!(font && font.js && font.isFixedPitch) } }))'

let fonts: Promise<{ name: string; fixed: boolean }[]> | null = null

function fontFamilies(): Promise<{ name: string; fixed: boolean }[]> {
  if (process.platform !== 'darwin') return Promise.resolve([])
  fonts ??= run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', FONTS_SCRIPT], process.env, 20_000)
    .then((out) => JSON.parse(out) as { name: string; fixed: boolean }[])
    .catch(() => {
      fonts = null
      return []
    })
  return fonts
}

export function registerSettings(): void {
  watchSettingsFile()
  app.on('before-quit', stopWatchingSettingsFile)
  ipcMain.handle('settings:fonts', () => fontFamilies())
  ipcMain.handle('settings:file', () => readSettingsFile())
  ipcMain.handle('settings:writeFile', (_event, patch: unknown) => writeSettingsFile(patch))
  ipcMain.handle('settings:openFile', () => openSettingsFile())
  ipcMain.handle('settings:openServiceConfig', () => openServiceConfigFile())
  ipcMain.handle('settings:openLogs', () => {
    const log = join(serviceHome(), 'service.log')
    if (existsSync(log)) shell.showItemInFolder(log)
    else void shell.openPath(dataDir())
  })
  ipcMain.handle('settings:home', () => homedir())
}
