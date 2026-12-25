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

export function urlsIn(argv: string[]): string[] {
  return argv.filter(isOurs)
}

export function setUpLinks(): void {
  app.on('open-url', (event, url) => {
    event.preventDefault()
    openUrl(url)
  })
  pending.push(...urlsIn(process.argv))

  ipcMain.handle('app:pending-urls', (event) => {
    if (event.sender !== mainWindow()?.webContents) return []
    listening = true
    return pending.splice(0)
  })

  if (app.isPackaged && !process.env.ARIES_E2E) {
    if (!app.isDefaultProtocolClient(SCHEME)) app.setAsDefaultProtocolClient(SCHEME)
  }
}
