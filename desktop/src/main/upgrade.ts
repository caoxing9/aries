import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ipcMain } from 'electron'
import { currentLocalHome } from './bridge'
import { daemon, serviceProgram } from './service'

const run = promisify(execFile)

let carried: Promise<string | null> | null = null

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
  ipcMain.handle('service:carriedVersion', () => (currentLocalHome() ? carriedVersion() : null))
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
