// The Usage page's and the hosts page's questions to `usageScan.ts`: this
// computer's session-log report, the spaces' monthly caps, and a command run
// in Terminal.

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

// Measured now and every five minutes after, for as long as the app runs.
setTimeout(() => void measureSpaces().catch(() => {}), 5_000)
setInterval(() => void measureSpaces().catch(() => {}), 5 * 60_000)
