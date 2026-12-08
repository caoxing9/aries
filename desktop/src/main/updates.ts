// The app's own updates, with electron-updater. A packaged app reads its
// feed from `app-update.yml` (written by electron-builder from the
// `publish` entry in `electron-builder.yml`): the newest `v*` release on
// GitHub, its `latest-mac.yml` and zip. An update downloads quietly; the sidebar then offers
// to restart into it (`window.aries.updates`), and quitting installs it.
// An app with Sophon's old bundle id moves to the new one itself (newId.ts).

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, dialog, ipcMain, net } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { ReleaseNotes, UpdateState } from '../shared/bridge'
import { download, findNewer, NEW_ID, ownBundleId, replaceOnExit } from './newId'
import { changesOf, compareVersions, releasesOfFeed } from './releaseNotes'
import { focusedWindow, mainWindow, sendToAll } from './window'

const FIRST_CHECK_AFTER = 15_000
/** How often it looks again until the settings say (a release reaches a running app within minutes). */
const CHECK_EVERY = 5 * 60 * 1000

/** How often it looks, as the settings say; 0, only when asked. */
let every = CHECK_EVERY
let scheduled = false
let timer: ReturnType<typeof setInterval> | undefined

/** Looks every `every` from now on (none while it is 0). */
function schedule(): void {
  if (timer) clearInterval(timer)
  timer = every > 0 ? setInterval(() => void checkForUpdates(), every) : undefined
}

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

/** Restarting into the downloaded update: what fails now is said. */
let installing = false

function setState(next: UpdateState): void {
  // A downloaded update stays offered while a newer one is looked for and
  // fetched: only that newer one, ready, takes its place.
  if (
    state.status === 'ready' &&
    !installing &&
    !(next.status === 'ready' && compareVersions(next.version, state.version) > 0)
  )
    return
  state = next
  sendToAll('updates:state', state)
  for (const listener of listeners) listener(state)
}

/** Why this copy cannot update itself, if it cannot. */
function unsupportedReason(): string | null {
  if (process.env.ARIES_UPDATE_URL) return null
  if (!app.isPackaged) return 'Development builds do not update themselves'
  if (process.platform !== 'darwin') return null
  const exe = app.getPath('exe')
  // Opened from the disk image, or from Downloads before it was moved
  // (macOS runs it from a read-only copy): it cannot replace itself.
  if (exe.startsWith('/Volumes/') || exe.includes('/AppTranslocation/')) {
    return 'Move Aries to the Applications folder to get updates'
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

/** The channel the packaged app reads (`app-update.yml`): `aries` with the new id, else `latest`. */
function packagedChannel(): string | undefined {
  try {
    return /^channel:\s*(\S+)/m.exec(readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf8'))?.[1]
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// What changed

const RELEASES = 'https://api.github.com/repos/caoxing9/aries/releases?per_page=60'
// The same releases' feed (the newest ten): not held to the API's sixty an hour for each address, which an office's network soon spends.
const RELEASES_FEED = 'https://github.com/caoxing9/aries/releases.atom'

/** Every release, from the API, else from the feed; `null` when GitHub cannot be read. */
async function allReleases(): Promise<ReleaseNotes[] | null> {
  try {
    const res = await net.fetch(RELEASES, { headers: { Accept: 'application/vnd.github+json' } })
    if (res.ok) {
      const list = (await res.json()) as {
        tag_name: string
        body?: string | null
        published_at?: string | null
        draft?: boolean
        prerelease?: boolean
      }[]
      return list
        .filter((r) => !r.draft && !r.prerelease)
        .map((r) => ({
          version: r.tag_name.replace(/^v/, ''),
          date: r.published_at ?? undefined,
          changes: changesOf(r.body ?? ''),
        }))
    }
  } catch {
    // The feed, then.
  }
  try {
    const res = await net.fetch(RELEASES_FEED)
    return res.ok ? releasesOfFeed(await res.text()) : null
  } catch {
    return null
  }
}

/** The releases after `from` up to `to`, newest first; `null` when GitHub cannot be read. */
async function changelog(from: string, to: string): Promise<ReleaseNotes[] | null> {
  const all = await allReleases()
  return (
    all
      ?.filter((r) => compareVersions(r.version, from) > 0 && compareVersions(r.version, to) <= 0)
      .sort((a, b) => compareVersions(b.version, a.version)) ?? null
  )
}

// ---------------------------------------------------------------------------
// From the old bundle id to the new

/** Whether this is a Mac app with an id other than the new one (Sophon's `dev.sophon.app`). */
let oldId: Promise<boolean> = Promise.resolve(false)
/** The new app, downloaded and checked, waiting for this one to quit. */
let fresh: string | null = null
let replacing = false

/**
 * The new id's feed, for an app with the old one: a newer version there is
 * downloaded and checked. False when it has none, for the old feed to be
 * looked at as before.
 */
async function checkNewId(current: string): Promise<boolean> {
  setState({ status: 'checking' })
  const newer = await findNewer(current)
  if (!newer) return false
  setState({ status: 'downloading', version: newer.version, percent: 0 })
  fresh = await download(newer.version, newer.zip, (percent) => {
    if (state.status === 'downloading') setState({ ...state, percent })
  })
  setState({ status: 'ready', version: newer.version })
  return true
}

/** The new app in this one's place once this one quits; opened again when `reopen`. */
function replaceWithNewId(reopen: boolean): void {
  if (!fresh || replacing) return
  replacing = true
  replaceOnExit(fresh, reopen)
}

// ---------------------------------------------------------------------------

let checking: Promise<void> | null = null

/**
 * Looks for an update; one found starts downloading. With one already
 * downloaded it goes on looking, for a release newer still: that one is
 * fetched and offered instead (a restart then lands on the newest).
 */
export function checkForUpdates(): Promise<void> {
  if (state.status === 'unsupported' || state.status === 'downloading' || installing) return Promise.resolve()
  checking ??= (async () => {
    const ready = state.status === 'ready' ? state.version : null
    if ((await oldId) && (await checkNewId(ready ?? app.getVersion()))) return
    if (!ready) {
      await autoUpdater.checkForUpdates()
      return
    }
    // Only a newer one is fetched: the same one again would be handed to Squirrel anew every look.
    autoUpdater.autoDownload = false
    try {
      const result = await autoUpdater.checkForUpdates()
      if (result?.isUpdateAvailable && compareVersions(result.updateInfo.version, ready) > 0)
        await autoUpdater.downloadUpdate()
    } finally {
      autoUpdater.autoDownload = true
    }
  })()
    .catch((error: Error) => setState({ status: 'error', message: error.message }))
    .finally(() => {
      checking = null
    })
  return checking
}

export function installUpdate(): void {
  if (state.status !== 'ready') return
  installing = true
  if (fresh) {
    replaceWithNewId(true)
    setImmediate(() => app.quit())
    return
  }
  // Quits (closing the window keeps its place first), installs, opens again.
  setImmediate(() => autoUpdater.quitAndInstall(false, true))
}

/** "Check for Updates…" in the menu: says what it found, as a Mac app does. */
export async function checkForUpdatesFromMenu(): Promise<void> {
  const owner = focusedWindow() ?? mainWindow() ?? undefined
  const show = (options: Electron.MessageBoxOptions) =>
    owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options)
  if (state.status === 'unsupported') {
    await show({ type: 'info', message: 'Updates are not available', detail: state.reason })
    return
  }
  if (state.status === 'ready') {
    const { response } = await show({
      type: 'info',
      message: `Aries ${state.version} is ready`,
      detail: 'Restart Aries to finish updating.',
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
    await show({ type: 'info', message: 'Aries is up to date', detail: `Version ${app.getVersion()} is the newest.` })
  } else if (now.status === 'downloading') {
    await show({
      type: 'info',
      message: `Aries ${now.version} is available`,
      detail: 'It is downloading; Aries offers to restart once it is ready.',
    })
  } else if (now.status === 'error') {
    await show({ type: 'warning', message: 'Could not check for updates', detail: now.message })
  }
}

export function setUpUpdates(): void {
  ipcMain.handle('updates:state', () => state)
  ipcMain.handle('updates:check', () => checkForUpdates())
  ipcMain.on('updates:install', () => installUpdate())
  ipcMain.handle('updates:changelog', (_e, from: string, to: string) => changelog(from, to))
  ipcMain.on('updates:every', (_e, minutes: unknown) => {
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) return
    const next = minutes === 0 ? 0 : Math.max(1, minutes) * 60 * 1000
    if (next === every) return
    every = next
    if (scheduled) schedule()
  })

  const reason = unsupportedReason()
  if (reason) {
    state = { status: 'unsupported', reason }
    return
  }

  if (process.platform === 'darwin') oldId = ownBundleId().then((id) => !!id && id !== NEW_ID)
  // Quitting installs the new app as it does an update.
  app.on('will-quit', () => replaceWithNewId(false))

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.logger = null
  // A feed of one's own, for trying an update locally (`npx http-server dist`).
  if (process.env.ARIES_UPDATE_URL) {
    autoUpdater.forceDevUpdateConfig = true
    autoUpdater.setFeedURL({ provider: 'generic', url: process.env.ARIES_UPDATE_URL, channel: packagedChannel() })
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
    const notes =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw)
          ? raw.map((n) => `### ${n.version}\n\n${n.note ?? ''}`).join('\n\n')
          : undefined
    setState({ status: 'ready', version: info.version, notes })
  })
  autoUpdater.on('error', (error) => {
    // A failed download goes back to looking later; what failed is said.
    setState({ status: 'error', message: error?.message ?? String(error) })
    // A restart that failed: Retry looks again.
    installing = false
  })

  const signed =
    process.platform !== 'darwin' || process.env.ARIES_UPDATE_URL ? Promise.resolve(true) : signedWithDeveloperId()
  void signed.then((ok) => {
    if (!ok) {
      setState({
        status: 'unsupported',
        reason: 'This build is not signed with a Developer ID, so it cannot update itself',
      })
      return
    }
    // The first look soon after opening, unless updates are looked for only when asked.
    setTimeout(() => every > 0 && void checkForUpdates(), FIRST_CHECK_AFTER)
    scheduled = true
    schedule()
  })
}
