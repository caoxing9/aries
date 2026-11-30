// The service this app carries, and putting it in place of an older one
// still running. The service outlives the app: after an update that carries
// a newer one, the old one goes on answering until it is replaced (the NSH
// app's `update_running_service`). The page decides when (nothing running,
// nothing changed for a while); this does the stop, and the page's
// reconnect starts the carried one.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ipcMain } from 'electron'
import { currentLocalHome } from './bridge'
import { daemon, serviceProgram } from './service'

const run = promisify(execFile)

let carried: Promise<string | null> | null = null

/** `sophon-service --version` of the program this app starts. */
function carriedVersion(): Promise<string | null> {
  carried ??= (async () => {
    const program = serviceProgram()
    if (!program) return null
    try {
      const { stdout } = await run(program, ['--version'], { timeout: 5000 })
      return stdout.trim().split(/\s+/).pop() || null
    } catch {
      return null
    }
  })()
  return carried
}

export function registerUpgrade(): void {
  // Only against this Mac's service: another computer's is not this app's to replace.
  ipcMain.handle('service:carriedVersion', () => (currentLocalHome() ? carriedVersion() : null))
  // Stops this Mac's service the page is connected to; another computer's
  // is never touched. The page connects again, which starts the carried one.
  ipcMain.handle('service:stopForUpgrade', async () => {
    const home = currentLocalHome()
    if (!home) return { ok: false, error: 'Connected to another computer' }
    try {
      await daemon('stop', home)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: (error as Error).message }
    }
  })
}
