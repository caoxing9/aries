import { ipcMain } from 'electron'
import { localUsage, measureSpaces, measuredSpends, runInTerminal, setSpaceCap, spaceCaps } from './usageScan'

ipcMain.handle('usage:local', () => localUsage())
ipcMain.handle('usage:spaceLimits', () => ({ caps: spaceCaps(), spends: measuredSpends() }))
ipcMain.handle('usage:setSpaceCap', async (_event, home: unknown, cap: unknown) => {
  if (typeof home !== 'string' || !home.startsWith('/')) return
  await setSpaceCap(home, typeof cap === 'number' ? cap : null)
})
ipcMain.handle('shell:runInTerminal', (_event, command: unknown) => {
  if (typeof command === 'string') runInTerminal(command)
})

setTimeout(() => void measureSpaces().catch(() => {}), 5_000)
setInterval(() => void measureSpaces().catch(() => {}), 5 * 60_000)
