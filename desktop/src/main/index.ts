import { homedir } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron'
import type { Appearance } from '../shared/bridge'
import { setUpDiagnostics } from './diagnostics'
import { setUpFrame } from './frame'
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
import { setUpUpdates } from './updates'
import { createMainWindow, mainWindow, setPageZoom, showMainWindow, windowState } from './window'
import './claude'
import './usage'
import { registerSettings } from './settings'

// The app's own data (window place, the page's storage) in a folder of its
// own: `~/Library/Application Support/Sophon` belongs to earlier versions.
// Under the
// e2e harness, in its throwaway home.
// The name in its menus and dialogs (the data folder is set by path below, not by it).
app.setName('Aries')
// `SOPHON_LANG=en|zh`: the page's language whatever the system's (tests,
// screenshots); the page reads it as the system's.
if (process.env.SOPHON_LANG) {
  app.commandLine.appendSwitch('lang', process.env.SOPHON_LANG.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US')
}
if (process.env.SOPHON_USER_DATA) {
  app.setPath('userData', process.env.SOPHON_USER_DATA)
} else if (process.env.SOPHON_E2E) {
  app.setPath('userData', join(homedir(), 'Library', 'Application Support', 'dev.sophon.desktop'))
} else {
  app.setPath('userData', join(app.getPath('appData'), app.isPackaged ? 'dev.sophon.desktop' : 'dev.sophon.desktop.dev'))
}

// One Sophon at a time: a second one hands its links to the first and quits.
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
  setUpFrame()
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
    if (typeof path === 'string' && path.startsWith('/')) shell.showItemInFolder(path)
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
  ipcMain.handle('window:state', (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return window ? windowState(window) : { fullScreen: false, focused: true }
  })

  setUpNotifications()
  setUpDiagnostics()

  app.whenReady().then(() => {
    startHosts()
    setUpUpdates()
    registerLanguage()
    registerTimeline()
    setUpMenu()
    createMainWindow()
    // The Dock icon clicked with no window open: open it again.
    app.on('activate', () => {
      if (!mainWindow()) createMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
