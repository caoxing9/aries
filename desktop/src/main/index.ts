import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron'
import type { Appearance, EditorId } from '../shared/bridge'
import { setUpAppIcon } from './appIcon'
import { setUpDiagnostics } from './diagnostics'
import { setUpFrame } from './frame'
import { setUpIsland } from './island'
import { setUpLid } from './lid'
import { openUrl, setUpLinks, urlsIn } from './links'
import { registerLanguage } from './i18n'
import { setUpMenu } from './menu'
import { setUpNotifications } from './notifications'
import { readPrefs, writePrefs } from './prefs'
import { registerFiles } from './files'
import { registerGithub } from './github'
import { registerFileScheme, registerTimeline } from './timeline'
import { registerUpgrade } from './upgrade'
import { registerComposer } from './composer'
import { hostEndpoint, startHosts } from './bridge'
import { gitRunner, moveEarlierData, renameBundle } from './migrate'
import { stopNow } from './service'
import { setUpUpdates, updateState } from './updates'
import {
  createConversationWindow,
  createMainWindow,
  mainWindow,
  setPageZoom,
  showMainWindow,
  windowState,
} from './window'
import './claude'
import './usage'
import { registerSettings } from './settings'

// The app's own data (window place, the page's storage) in a folder of its
// own; under the e2e harness, in its throwaway home.
// The name in its menus and dialogs (the data folder is set by path below, not by it).
app.setName('Aries')
// `ARIES_LANG=en|zh`: the page's language whatever the system's (tests,
// screenshots); the page reads it as the system's.
if (process.env.ARIES_LANG) {
  app.commandLine.appendSwitch('lang', process.env.ARIES_LANG.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US')
}
if (process.env.ARIES_USER_DATA) {
  app.setPath('userData', process.env.ARIES_USER_DATA)
} else if (process.env.ARIES_E2E) {
  app.setPath('userData', join(homedir(), 'Library', 'Application Support', 'dev.aries.desktop'))
} else {
  app.setPath('userData', join(app.getPath('appData'), app.isPackaged ? 'dev.aries.desktop' : 'dev.aries.desktop.dev'))
}

// Aries was Sophon before 0.2.110: the data kept under the old name moves
// (once; Sophon.app takes its name as it quits, see start()).
if (!process.env.ARIES_E2E) {
  // From HOME, as the service's folders are (Electron's appData is the
  // account's whatever HOME says): a run with a HOME of its own moves only
  // what is in it.
  const own = (name: string): boolean => !!process.env[name]
  try {
    const moved = moveEarlierData({
      home: homedir(),
      appData: own('ARIES_USER_DATA') ? null : join(homedir(), 'Library', 'Application Support'),
      data: !own('ARIES_SERVICE_HOME') && !own('ARIES_DATA_DIR'),
      packaged: app.isPackaged,
      stop: stopNow,
      git: gitRunner,
    })
    for (const line of moved) console.info(`Moved ${line}`)
  } catch (error) {
    console.error('Could not move what Sophon kept', error)
  }
}

// One Aries at a time: a second one hands its links to the first and quits.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    showMainWindow()
    urlsIn(argv).forEach(openUrl)
  })
  start()
}

function start(): void {
  // Sophon.app → Aries.app as it quits: not while it runs from there, not
  // when an update downloaded goes in as it quits (where the app is), and
  // only this instance (a second one quits at once).
  if (app.isPackaged && process.platform === 'darwin') {
    app.on('will-quit', () => {
      if (updateState().status !== 'ready') renameBundle(process.execPath)
    })
  }
  setUpFrame()
  setUpLid()
  setUpLinks()
  registerFileScheme()

  // Light, dark or the system's, from before the window opens.
  const appearance = readPrefs().appearance
  if (appearance) nativeTheme.themeSource = appearance

  // This Mac's service, another space's, or another computer's (`bridge/`).
  ipcMain.handle('service:endpoint', () => hostEndpoint())
  ipcMain.handle('shell:openExternal', (_event, url: string) => {
    if (typeof url === 'string' && /^(https?|mailto):/.test(url)) return shell.openExternal(url)
  })
  ipcMain.handle('shell:revealPath', (_event, path: string) => {
    // Windows' File Explorer takes only its own separators.
    if (typeof path === 'string' && isAbsolute(path)) shell.showItemInFolder(normalize(path))
  })
  let cachedEditors: Exclude<EditorId, 'finder'>[] | null = null
  ipcMain.handle('shell:detectedEditors', async () => {
    if (cachedEditors) return cachedEditors
    const apps: { id: Exclude<EditorId, 'finder'>; bundle: string }[] = [
      { id: 'cursor', bundle: 'Cursor.app' },
      { id: 'vscode', bundle: 'Visual Studio Code.app' },
      { id: 'zed', bundle: 'Zed.app' },
    ]
    const home = homedir()
    const has = (p: string) =>
      access(p).then(
        () => true,
        () => false,
      )
    const checks = await Promise.all(
      apps.map(async (a) =>
        (await has(join('/Applications', a.bundle))) || (await has(join(home, 'Applications', a.bundle))) ? a.id : null,
      ),
    )
    cachedEditors = checks.filter((id): id is Exclude<EditorId, 'finder'> => id !== null)
    return cachedEditors
  })
  ipcMain.handle('shell:openInEditor', async (_event, path: string, editor: EditorId) => {
    if (typeof path !== 'string' || !path.startsWith('/')) return false
    if (editor === 'finder') {
      const err = await shell.openPath(path)
      return !err
    }
    const appNames: Record<Exclude<EditorId, 'finder'>, [string, string]> = {
      cursor: ['Cursor', 'cursor'],
      vscode: ['Visual Studio Code', 'code'],
      zed: ['Zed', 'zed'],
    }
    const entry = appNames[editor]
    if (!entry) return false
    const [appName, cli] = entry
    if (process.platform === 'darwin') {
      return new Promise<boolean>((resolve) => {
        execFile('open', ['-a', appName, path], (err) => resolve(!err))
      })
    }
    // On Windows the editors' commands are `code.cmd` and the like, which
    // Node runs only through `cmd`.
    const [program, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', cli, path]] : [cli, [path]]
    return new Promise<boolean>((resolve) => {
      execFile(program, args, { windowsHide: true }, (err) => resolve(!err))
    })
  })
  ipcMain.handle('dialog:pickFolder', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] }
    const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
  registerFiles()
  registerGithub()
  registerUpgrade()
  registerSettings()
  registerComposer()
  setUpAppIcon()
  ipcMain.handle('app:info', () => ({ name: app.name, version: app.getVersion(), packaged: app.isPackaged }))
  ipcMain.on('app:appearance', (_event, value: Appearance) => {
    if (value !== 'system' && value !== 'light' && value !== 'dark') return
    nativeTheme.themeSource = value
    if (readPrefs().appearance !== value) writePrefs({ appearance: value })
  })
  ipcMain.on('window:zoom', (event, zoom: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window && typeof zoom === 'number') setPageZoom(window, zoom)
  })
  ipcMain.on('window:conversation', (event, agentId: unknown) => {
    if (typeof agentId === 'string' && agentId)
      createConversationWindow(agentId, BrowserWindow.fromWebContents(event.sender))
  })
  ipcMain.handle('window:state', (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return window ? windowState(window) : { fullScreen: false, focused: true }
  })

  setUpNotifications()
  setUpDiagnostics()
  setUpIsland()

  app.whenReady().then(() => {
    startHosts()
    setUpUpdates()
    registerLanguage()
    registerTimeline()
    setUpMenu()
    createMainWindow()
    // The Dock icon clicked with no window open, or with it put away
    // (closed, on macOS): it again. One still loading shows itself.
    app.on('activate', () => {
      const window = mainWindow()
      if (!window) createMainWindow()
      else if (!window.isVisible() && !window.webContents.isLoading()) showMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
