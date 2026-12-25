import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, dialog, ipcMain, net, autoUpdater as squirrel } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { ReleaseNotes, UpdateState } from '../shared/bridge'
import { appLog } from './frame'
import { download, findNewer, NEW_ID, ownBundleId, replaceOnExit } from './newId'
import { changesOf, compareVersions, releasesOfFeed } from './releaseNotes'
import { failWhenStalled, type StallableRequest } from './stall'
import { focusedWindow, mainWindow, sendToAll } from './window'

const FIRST_CHECK_AFTER = 15_000
const CHECK_EVERY = 5 * 60 * 1000

let every = CHECK_EVERY
let scheduled = false
let timer: ReturnType<typeof setInterval> | undefined

function schedule(): void {
  if (timer) clearInterval(timer)
  timer = every > 0 ? setInterval(() => void checkForUpdates(), every) : undefined
}

let state: UpdateState = { status: 'idle' }
const listeners = new Set<(state: UpdateState) => void>()

export function updateState(): UpdateState {
  return state
}

export function onUpdateState(listener: (state: UpdateState) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

let installing = false

function setState(next: UpdateState): void {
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

function offeredAlone(): void {
  if (state.status === 'ready' && state.fetching) setState({ ...state, fetching: undefined })
}

let lastSaid = ''
function say(level: 'INFO' | 'WARN', message: string): void {
  if (level === 'WARN' && message === lastSaid) return
  lastSaid = level === 'WARN' ? message : ''
  appLog(level, 'updates', message)
}

function unsupportedReason(): string | null {
  if (process.env.ARIES_UPDATE_URL) return null
  if (!app.isPackaged) return 'Development builds do not update themselves'
  if (process.platform !== 'darwin') return null
  const exe = app.getPath('exe')
  if (exe.startsWith('/Volumes/') || exe.includes('/AppTranslocation/')) {
    return 'Move Aries to the Applications folder to get updates'
  }
  return null
}

function signedWithDeveloperId(): Promise<boolean> {
  const bundle = dirname(dirname(dirname(app.getPath('exe'))))
  return new Promise((resolve) => {
    execFile('codesign', ['-dv', '--verbose=2', bundle], (error, _stdout, stderr) => {
      resolve(!error && /Authority=Developer ID Application/.test(stderr) && !/Signature=adhoc/.test(stderr))
    })
  })
}

function packagedChannel(): string | undefined {
  try {
    return /^channel:\s*(\S+)/m.exec(readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf8'))?.[1]
  } catch {
    return undefined
  }
}

const RELEASES = 'https://api.github.com/repos/caoxing9/aries/releases?per_page=60'
const RELEASES_FEED = 'https://github.com/caoxing9/aries/releases.atom'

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
  } catch {}
  try {
    const res = await net.fetch(RELEASES_FEED)
    return res.ok ? releasesOfFeed(await res.text()) : null
  } catch {
    return null
  }
}

async function changelog(from: string, to: string): Promise<ReleaseNotes[] | null> {
  const all = await allReleases()
  return (
    all
      ?.filter((r) => compareVersions(r.version, from) > 0 && compareVersions(r.version, to) <= 0)
      .sort((a, b) => compareVersions(b.version, a.version)) ?? null
  )
}

let oldId: Promise<boolean> = Promise.resolve(false)
let fresh: string | null = null
let replacing = false

async function checkNewId(current: string): Promise<boolean> {
  setState({ status: 'checking' })
  const newer = await findNewer(current)
  if (!newer) return false
  setState({ status: 'downloading', version: newer.version, percent: 0 })
  fresh = await download(newer.version, newer.zip, (percent) => {
    const rounded = Math.round(percent)
    if (state.status === 'downloading' && rounded !== state.percent) setState({ ...state, percent: rounded })
  })
  setState({ status: 'ready', version: newer.version })
  return true
}

function replaceWithNewId(reopen: boolean): void {
  if (!fresh || replacing) return
  replacing = true
  replaceOnExit(fresh, reopen)
}

let checking: Promise<void> | null = null
let checkFailed: string | null = null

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
    autoUpdater.autoDownload = false
    let found: string | undefined
    try {
      const result = await autoUpdater.checkForUpdates()
      if (result?.isUpdateAvailable) found = result.updateInfo.version
    } finally {
      autoUpdater.autoDownload = true
    }
    if (!found || compareVersions(found, ready) <= 0 || state.status !== 'ready' || state.fetching) return
    say('INFO', `${found} found, newer than ${ready} which is ready: fetching it`)
    setState({ ...state, fetching: found })
    autoUpdater.downloadUpdate().catch(() => {})
  })()
    .catch((error: Error) => {
      checkFailed = error.message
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
  setImmediate(() => autoUpdater.quitAndInstall(false, true))
}

export async function checkForUpdatesFromMenu(): Promise<void> {
  const owner = focusedWindow() ?? mainWindow() ?? undefined
  const show = (options: Electron.MessageBoxOptions) =>
    owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options)
  if (state.status === 'unsupported') {
    await show({ type: 'info', message: 'Updates are not available', detail: state.reason })
    return
  }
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
  app.on('before-quit', () => {
    if (timer) clearInterval(timer)
    timer = undefined
  })
  app.on('will-quit', () => replaceWithNewId(false))

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.logger = null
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
    if (state.status !== 'downloading') return
    const percent = Math.round(progress.percent)
    if (percent !== state.percent) setState({ ...state, percent })
  })
  let handedOver: Extract<UpdateState, { status: 'ready' }> | null = null
  autoUpdater.on('update-downloaded', (info) => {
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
    offeredAlone()
    setState({ status: 'error', message })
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
    setTimeout(() => every > 0 && void checkForUpdates(), FIRST_CHECK_AFTER)
    scheduled = true
    schedule()
  })
}
