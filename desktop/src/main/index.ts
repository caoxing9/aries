import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron'
import type { Appearance, EditorId } from '../shared/bridge'
import { setUpAppIcon } from './appIcon'
import { hostEndpoint, startHosts } from './bridge'
import { resolveDeviceName } from './bridge/net'
import { setUpClaude } from './claude'
import { registerComposer } from './composer'
import { setUpComputer } from './computer'
import { setUpDiagnostics } from './diagnostics'
import { installedEditors, openFolder } from './editors'
import { registerFiles } from './files'
import { setUpFrame } from './frame'
import { registerGithub } from './github'
import { registerLanguage } from './i18n'
import { setUpIsland } from './island'
import { setUpLid } from './lid'
import { openUrl, setUpLinks, urlsIn } from './links'
import { setUpMenu } from './menu'
import { gitRunner, moveEarlierData, renameBundle } from './migrate'
import { setUpNotifications } from './notifications'
import { readPrefs, writePrefs } from './prefs'
import { resolveShellPath, stopNow } from './service'
import { registerSettings } from './settings'
import { registerFileScheme, registerTimeline } from './timeline'
import { setUpUpdates, updateState } from './updates'
import { registerUpgrade } from './upgrade'
import { setUpUsage } from './usage'
import {
  createConversationWindow,
  createMainWindow,
  mainWindow,
  setPageZoom,
  showMainWindow,
  windowState,
} from './window'

app.setName('Aries')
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

if (!process.env.ARIES_E2E) {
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
  void resolveShellPath()
  void resolveDeviceName()

  if (app.isPackaged && process.platform === 'darwin') {
    app.on('will-quit', () => {
      if (updateState().status !== 'ready') renameBundle(process.execPath)
    })
  }
  setUpFrame()
  setUpLid()
  setUpLinks()
  registerFileScheme()

  const appearance = readPrefs().appearance
  if (appearance) nativeTheme.themeSource = appearance

  ipcMain.handle('service:endpoint', () => hostEndpoint())
  ipcMain.handle('shell:openExternal', (_event, url: string) => {
    if (typeof url === 'string' && /^(https?|mailto):/.test(url)) return shell.openExternal(url)
  })
  ipcMain.handle('shell:revealPath', (_event, path: string) => {
    if (typeof path === 'string' && isAbsolute(path)) shell.showItemInFolder(normalize(path))
  })
  let editors: ReturnType<typeof installedEditors> | null = null
  ipcMain.handle('shell:detectedEditors', () => (editors ??= installedEditors()))
  ipcMain.handle('shell:openInEditor', async (_event, path: string, editor: EditorId) => {
    if (typeof path !== 'string' || !isAbsolute(path)) return false
    if (editor === 'finder') return !(await shell.openPath(normalize(path)))
    return openFolder(normalize(path), editor)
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
  setUpClaude()
  setUpComputer()
  setUpUsage()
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
    registerLanguage()
    registerTimeline()
    createMainWindow()
    startHosts()
    setUpUpdates()
    setUpMenu()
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
