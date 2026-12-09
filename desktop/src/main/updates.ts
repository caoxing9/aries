// The app's own updates, with electron-updater. A packaged app reads its
// feed from `app-update.yml` (written by electron-builder from the
// `publish` entry in `electron-builder.yml`): the newest `v*` release on
// GitHub, its `latest-mac.yml` and zip. An update downloads quietly; the sidebar then offers
// to restart into it (`window.aries.updates`), and quitting installs it.
// An app with Sophon's old bundle id moves to the new one itself (newId.ts).

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
// Electron's own updater, Squirrel on a Mac: electron-updater downloads an update, then hands it to this one, which
// is what installs it.
import { app, dialog, ipcMain, net, autoUpdater as squirrel } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { ReleaseNotes, UpdateState } from '../shared/bridge'
import { appLog } from './frame'
import { download, findNewer, NEW_ID, ownBundleId, replaceOnExit } from './newId'
import { changesOf, compareVersions, releasesOfFeed } from './releaseNotes'
import { failWhenStalled, type StallableRequest } from './stall'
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
  // fetched: only that newer one, ready, takes its place (the same one says
  // what is being fetched).
  if (
    state.status === 'ready' &&
    !installing &&
    !(next.status === 'ready' && compareVersions(next.version, state.version) >= 0)
  )
    return
  state = next
  sendToAll('updates:state', state)
  for (const listener of listeners) listener(state)
}

/** The update offered, without a newer one being fetched (that one failed, or was put aside). */
function offeredAlone(): void {
  if (state.status === 'ready' && state.fetching) setState({ ...state, fetching: undefined })
}

let lastSaid = ''
/** Into the app's log (`~/.aries/aries.log`): what was found and fetched, and what failed, once for each new failure. */
function say(level: 'INFO' | 'WARN', message: string): void {
  if (level === 'WARN' && message === lastSaid) return
  lastSaid = level === 'WARN' ? message : ''
  appLog(level, 'updates', message)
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
/** Why the last check failed; null when it did not. */
let checkFailed: string | null = null

/**
 * Looks for an update; one found starts downloading. With one already
 * downloaded it goes on looking, for a release newer still: that one is
 * fetched (the state's `fetching`) and offered instead once Squirrel has it
 * (a restart then lands on the newest). Done once the looking is: a
 * download goes on after.
 */
export function checkForUpdates(): Promise<void> {
  if (state.status === 'unsupported' || state.status === 'downloading' || installing) return Promise.resolve()
  checking ??= (async () => {
    checkFailed = null
    const ready = state.status === 'ready' ? state.version : null
    if ((await oldId) && (await checkNewId(ready ?? app.getVersion()))) return
    if (!ready) {
      await autoUpdater.checkForUpdates()
      return
    }
    // Only a newer one is fetched: the same one again would be handed to Squirrel anew every look.
    autoUpdater.autoDownload = false
    let found: string | undefined
    try {
      const result = await autoUpdater.checkForUpdates()
      if (result?.isUpdateAvailable) found = result.updateInfo.version
    } finally {
      autoUpdater.autoDownload = true
    }
    // One fetched at a time: a newer one still is fetched once this one is ready.
    if (!found || compareVersions(found, ready) <= 0 || state.status !== 'ready' || state.fetching) return
    say('INFO', `${found} found, newer than ${ready} which is ready: fetching it`)
    setState({ ...state, fetching: found })
    // What fails is told by the `error` event.
    autoUpdater.downloadUpdate().catch(() => {})
  })()
    .catch((error: Error) => {
      checkFailed = error.message
      // Said once with the `error` event's (the same message): not twice.
      say('WARN', error.message)
      setState({ status: 'error', message: error.message })
    })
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
  // With one ready, it looks for a newer one first: that one, found, downloads in its place.
  const ready = state.status === 'ready'
  await checkForUpdates()
  const now = state as UpdateState
  if (ready && now.status === 'ready') {
    if (now.fetching) {
      await show({
        type: 'info',
        message: `Aries ${now.fetching} is available`,
        detail: `It is downloading, in place of ${now.version}; Aries offers to restart once it is ready.`,
      })
      return
    }
    const { response } = await show({
      type: 'info',
      message: `Aries ${now.version} is ready`,
      detail: checkFailed
        ? `Could not look for a newer one: ${checkFailed}. Restart Aries to finish updating.`
        : 'It is the newest. Restart Aries to finish updating.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) installUpdate()
    return
  }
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

/** electron-updater's requests (the feed, the zip, its pieces) fail once nothing has come for their timeout (`stall.ts`). */
function failStalledRequests(): void {
  type Executor = {
    addErrorAndTimeoutHandlers(request: StallableRequest, reject: (error: Error) => void, timeout?: number): void
  }
  const executor = (autoUpdater as unknown as { httpExecutor?: Executor | null }).httpExecutor
  if (!executor) return
  const add = executor.addErrorAndTimeoutHandlers.bind(executor)
  executor.addErrorAndTimeoutHandlers = (request, reject, timeout = 60_000) => {
    add(request, reject, timeout)
    failWhenStalled(request, reject, timeout)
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

  failStalledRequests()

  autoUpdater.on('checking-for-update', () => setState({ status: 'checking' }))
  autoUpdater.on('update-not-available', () => setState({ status: 'idle', checkedAt: new Date().toISOString() }))
  autoUpdater.on('update-available', (info) => {
    if (state.status !== 'ready') say('INFO', `${info.version} found: downloading it`)
    setState({ status: 'downloading', version: info.version, percent: 0 })
  })
  autoUpdater.on('download-progress', (progress) => {
    if (state.status === 'downloading') setState({ ...state, percent: Math.round(progress.percent) })
  })
  // On a Mac electron-updater says it has an update before Squirrel does (it hands the update over after): it is
  // offered once Squirrel has it, for a restart to install that one and not the one Squirrel had before.
  let handedOver: Extract<UpdateState, { status: 'ready' }> | null = null
  autoUpdater.on('update-downloaded', (info) => {
    // Its notes, for the dialog that shows what changed (one string, or one per release since this one).
    const raw = info.releaseNotes
    const notes =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw)
          ? raw.map((n) => `### ${n.version}\n\n${n.note ?? ''}`).join('\n\n')
          : undefined
    const ready = { status: 'ready' as const, version: info.version, notes }
    if (process.platform !== 'darwin') {
      say('INFO', `${info.version} downloaded`)
      setState(ready)
      return
    }
    say('INFO', `${info.version} downloaded: handing it to macOS`)
    handedOver = ready
  })
  if (process.platform === 'darwin')
    squirrel.on('update-downloaded', () => {
      if (!handedOver) return
      say('INFO', `${handedOver.version} is ready to install`)
      setState(handedOver)
      handedOver = null
    })
  autoUpdater.on('error', (error) => {
    const message = error?.message ?? String(error)
    say('WARN', message)
    handedOver = null
    // A newer one that failed: the one offered stays, and is looked past again later.
    offeredAlone()
    // A failed download goes back to looking later; what failed is said.
    setState({ status: 'error', message })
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
