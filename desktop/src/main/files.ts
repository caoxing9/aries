// Saving a workspace file's copy on this Mac: the renderer has its bytes
// (from the service), the main process asks where and writes them.

import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'

export function registerFiles(): void {
  ipcMain.handle('files:saveDownload', async (event, name: unknown, data: unknown) => {
    if (typeof name !== 'string' || !(data instanceof Uint8Array)) throw new Error('Nothing to save')
    const owner = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.SaveDialogOptions = {
      defaultPath: join(app.getPath('downloads'), basename(name) || 'download'),
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    }
    const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return null
    await writeFile(result.filePath, data)
    return result.filePath
  })
}
