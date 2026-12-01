// The app's own updates, with electron-updater. A packaged app reads its
// feed from `app-update.yml` (written by electron-builder from the
// `publish` entry in `electron-builder.yml`): the newest `v*` release on
// GitHub, its `latest-mac.yml` and zip. An update downloads quietly; the sidebar then offers
// to restart into it (`window.sophon.updates`), and quitting installs it.

import { execFile } from 'node:child_process'
import { dirname } from 'node:path'
import { app, dialog, ipcMain } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { UpdateState } from '../shared/bridge'
import { mainWindow, sendToRenderer } from './window'

const FIRST_CHECK_AFTER = 15_000
const CHECK_EVERY = 4 * 60 * 60 * 1000

let state: UpdateState = { status: 'idle' }
const listeners = new Set<(state: UpdateState) => void>()

export function updateState(): UpdateState {
  return state
}

/** Told of every change (the menu's "Restart to Update"). */
export function onUpdateState(listener: (state: UpdateState) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function setState(next: UpdateState): void {
  state = next
  sendToRenderer('updates:state', state)
  for (const listener of listeners) listener(state)
}

/** Why this copy cannot update itself, if it cannot. */
function unsupportedReason(): string | null {
  if (process.env.SOPHON_UPDATE_URL) return null
  if (!app.isPackaged) return 'Development builds do not update themselves'
  if (process.platform !== 'darwin') return null
  const exe = app.getPath('exe')
  // Opened from the disk image, or from Downloads before it was moved
  // (macOS runs it from a read-only copy): it cannot replace itself.
  if (exe.startsWith('/Volumes/') || exe.includes('/AppTranslocation/')) {
    return 'Move Sophon to the Applications folder to get updates'
  }
  return null
}

/**
 * Whether the app is signed with a Developer ID: Squirrel installs an
 * update only when its signature matches the app's own, which an ad hoc
 * signature never does.
 */
function signedWithDeveloperId(): Promise<boolean> {
  const bundle = dirname(dirname(dirname(app.getPath('exe'))))
  return new Promise((resolve) => {
    execFile('codesign', ['-dv', '--verbose=2', bundle], (error, _stdout, stderr) => {
      resolve(!error && /Authority=Developer ID Application/.test(stderr) && !/Signature=adhoc/.test(stderr))
    })
  })
}

let checking: Promise<void> | null = null

/** Looks for an update; one found starts downloading. */
export function checkForUpdates(): Promise<void> {
  if (state.status === 'unsupported' || state.status === 'ready' || state.status === 'downloading') return Promise.resolve()
  checking ??= autoUpdater
    .checkForUpdates()
    .then(() => undefined)
    .catch((error: Error) => setState({ status: 'error', message: error.message }))
    .finally(() => {
      checking = null
    })
  return checking
}

export function installUpdate(): void {
  if (state.status !== 'ready') return
  // Quits (closing the window keeps its place first), installs, opens again.
  setImmediate(() => autoUpdater.quitAndInstall(false, true))
}

/** "Check for Updates…" in the menu: says what it found, as a Mac app does. */
export async function checkForUpdatesFromMenu(): Promise<void> {
  const owner = mainWindow() ?? undefined
  const show = (options: Electron.MessageBoxOptions) =>
    owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options)
  if (state.status === 'unsupported') {
    await show({ type: 'info', message: 'Updates are not available', detail: state.reason })
    return
  }
  if (state.status === 'ready') {
    const { response } = await show({
      type: 'info',
      message: `Sophon ${state.version} is ready`,
      detail: 'Restart Sophon to finish updating.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) installUpdate()
    return
  }
  await checkForUpdates()
  const now = state as UpdateState
  if (now.status === 'idle') {
    await show({ type: 'info', message: 'Sophon is up to date', detail: `Version ${app.getVersion()} is the newest.` })
  } else if (now.status === 'downloading') {
    await show({
      type: 'info',
      message: `Sophon ${now.version} is available`,
      detail: 'It is downloading; Sophon offers to restart once it is ready.',
    })
  } else if (now.status === 'error') {
    await show({ type: 'warning', message: 'Could not check for updates', detail: now.message })
  }
}

export function setUpUpdates(): void {
  ipcMain.handle('updates:state', () => state)
  ipcMain.handle('updates:check', () => checkForUpdates())
  ipcMain.on('updates:install', () => installUpdate())

  const reason = unsupportedReason()
  if (reason) {
    state = { status: 'unsupported', reason }
    return
  }

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.logger = null
  // A feed of one's own, for trying an update locally (`npx http-server dist`).
  if (process.env.SOPHON_UPDATE_URL) {
    autoUpdater.forceDevUpdateConfig = true
    autoUpdater.setFeedURL({ provider: 'generic', url: process.env.SOPHON_UPDATE_URL })
  }

  autoUpdater.on('checking-for-update', () => setState({ status: 'checking' }))
  autoUpdater.on('update-not-available', () => setState({ status: 'idle', checkedAt: new Date().toISOString() }))
  autoUpdater.on('update-available', (info) => setState({ status: 'downloading', version: info.version, percent: 0 }))
  autoUpdater.on('download-progress', (progress) => {
    if (state.status === 'downloading') setState({ ...state, percent: Math.round(progress.percent) })
  })
  autoUpdater.on('update-downloaded', (info) => {
    // Its notes, for the dialog that shows what changed (one string, or one per release since this one).
    const raw = info.releaseNotes
    const notes = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((n) => `### ${n.version}\n\n${n.note ?? ''}`).join('\n\n') : undefined
    setState({ status: 'ready', version: info.version, notes })
  })
  autoUpdater.on('error', (error) => {
    // A failed download goes back to looking later; what failed is said.
    setState({ status: 'error', message: error?.message ?? String(error) })
  })

  const signed = process.platform !== 'darwin' || process.env.SOPHON_UPDATE_URL ? Promise.resolve(true) : signedWithDeveloperId()
  void signed.then((ok) => {
    if (!ok) {
      setState({ status: 'unsupported', reason: 'This build is not signed with a Developer ID, so it cannot update itself' })
      return
    }
    setTimeout(() => void checkForUpdates(), FIRST_CHECK_AFTER)
    setInterval(() => void checkForUpdates(), CHECK_EVERY)
  })
}
