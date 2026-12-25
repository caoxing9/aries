import { app, ipcMain } from 'electron'
import { localUsage, measureSpaces, measuredSpends, runInTerminal, setSpaceCap, spaceCaps } from './usageScan'

export function setUpUsage(): void {
  ipcMain.handle('usage:local', () => localUsage())
  ipcMain.handle('usage:spaceLimits', () => ({ caps: spaceCaps(), spends: measuredSpends() }))
  ipcMain.handle('usage:setSpaceCap', async (_event, home: unknown, cap: unknown) => {
    if (typeof home !== 'string' || !home.startsWith('/')) return
    await setSpaceCap(home, typeof cap === 'number' ? cap : null)
  })
  ipcMain.handle('shell:runInTerminal', (_event, command: unknown) => {
    if (typeof command === 'string') runInTerminal(command)
  })

  const first = setTimeout(() => void measureSpaces().catch(() => {}), 5_000)
  const repeat = setInterval(() => void measureSpaces().catch(() => {}), 5 * 60_000)
  app.on('before-quit', () => {
    clearTimeout(first)
    clearInterval(repeat)
  })
}
