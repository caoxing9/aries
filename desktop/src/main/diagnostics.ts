// "Copy diagnostics": what to paste into a bug report. The app's and the
// system's versions, which service program runs and from where, and the
// end of the service's log, with keys and tokens blanked.

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { arch, homedir, release } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app, clipboard, ipcMain } from 'electron'
import { appLogPath } from './frame'
import { redact, TAIL_LINES, tail } from './logtail'
import { serviceHome, serviceProgram } from './service'
import { updateState } from './updates'

const run = promisify(execFile)

async function serviceVersion(program: string | null): Promise<string> {
  if (!program) return 'not found'
  try {
    const { stdout } = await run(program, ['--version'], { timeout: 5000 })
    return stdout.trim() || 'unknown'
  } catch (error) {
    return `unknown (${(error as Error).message.split('\n')[0]})`
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return null
  }
}

export async function collectDiagnostics(): Promise<string> {
  const home = serviceHome()
  const program = serviceProgram()
  const pid = readText(join(home, 'sophon.pid'))
  const token = readText(join(home, 'local-credential'))
  const update = updateState()
  const log = join(home, 'service.log')
  const lines = [
    `Sophon ${app.getVersion()}${app.isPackaged ? '' : ' (development)'}`,
    `macOS ${process.getSystemVersion()} (Darwin ${release()}), ${arch()}`,
    `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node ${process.versions.node}`,
    `Locale ${app.getLocale()}`,
    `App ${app.getAppPath()}`,
    `Update ${update.status}${'version' in update ? ` ${update.version}` : ''}${'message' in update ? `: ${update.message}` : ''}`,
    '',
    `Service ${await serviceVersion(program)}`,
    `Program ${program ?? 'not found'}`,
    `Home ${home}`,
    `Running ${pid ?? 'no (no sophon.pid)'}`,
    '',
    `--- ${log} (last ${TAIL_LINES} lines) ---`,
    existsSync(log) ? (tail(log) ?? '(could not be read)') : '(no log yet)',
    '',
    `--- ${appLogPath()} (last ${TAIL_LINES} lines) ---`,
    existsSync(appLogPath()) ? (tail(appLogPath()) ?? '(could not be read)') : '(no log yet)',
  ]
  return redact(lines.join('\n'), token ? [token] : [], homedir())
}

export function setUpDiagnostics(): void {
  ipcMain.handle('diagnostics:collect', () => collectDiagnostics())
  ipcMain.handle('diagnostics:copy', async () => {
    const text = await collectDiagnostics()
    clipboard.writeText(text)
    return text
  })
}
