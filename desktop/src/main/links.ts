// `aries://` links (pairing a phone, …): macOS hands them to `open-url`,
// Windows and Linux to a second instance's command line. Each goes to the
// renderer (`window.aries.onOpenUrl`); those that come before the page
// has loaded wait here until its preload asks for them.

import { app, ipcMain } from 'electron'
import { mainWindow, sendToRenderer, showMainWindow } from './window'

export const SCHEME = 'aries'

const pending: string[] = []
let listening = false

function isOurs(url: string): boolean {
  return url.toLowerCase().startsWith(`${SCHEME}://`)
}

export function openUrl(url: string): void {
  if (!isOurs(url)) return
  if (!app.isReady()) {
    pending.push(url)
    return
  }
  showMainWindow()
  if (listening) sendToRenderer('app:open-url', url)
  else pending.push(url)
}

/** The links in a command line (a second instance's, or this one's first). */
export function urlsIn(argv: string[]): string[] {
  return argv.filter(isOurs)
}

/**
 * Listens for links; called before `ready`, as macOS sends the one that
 * opened the app right away.
 */
export function setUpLinks(): void {
  app.on('open-url', (event, url) => {
    event.preventDefault()
    openUrl(url)
  })
  pending.push(...urlsIn(process.argv))

  // Each page's preload asks as it loads: what came before is the main window's now.
  ipcMain.handle('app:pending-urls', (event) => {
    if (event.sender !== mainWindow()?.webContents) return []
    listening = true
    return pending.splice(0)
  })

  // Only a packaged app becomes the handler: the development build would
  // take the links from the installed Aries. (The scheme itself is in the
  // app's Info.plist, from `electron-builder.yml`.)
  if (app.isPackaged && !process.env.ARIES_E2E) {
    if (!app.isDefaultProtocolClient(SCHEME)) app.setAsDefaultProtocolClient(SCHEME)
  }
}
