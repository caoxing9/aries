// The editors a workspace's folder opens in: which are installed, and
// opening a folder in one.

import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { EditorId } from '../shared/bridge'

type Editor = Exclude<EditorId, 'finder'>

const mac = process.platform === 'darwin'
const windows = process.platform === 'win32'

/** An editor's app on macOS; elsewhere, the command its installer puts on `PATH`. */
const EDITORS: Record<Editor, { app: string; command: string }> = {
  cursor: { app: 'Cursor', command: 'cursor' },
  vscode: { app: 'Visual Studio Code', command: 'code' },
  zed: { app: 'Zed', command: 'zed' },
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

/** The program `command` runs; only whole folders of `PATH` count, not whatever folder the app was started in. */
export async function onPath(command: string): Promise<string | null> {
  const names = windows ? [`${command}.exe`, `${command}.cmd`] : [command]
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    for (const name of names) if (await exists(join(dir, name))) return join(dir, name)
  }
  return null
}

/** The editors on this computer, the preferred first. */
export async function installedEditors(): Promise<Editor[]> {
  const found = await Promise.all(
    (Object.keys(EDITORS) as Editor[]).map(async (id) => {
      const { app, command } = EDITORS[id]
      const here = mac
        ? (await exists(join('/Applications', `${app}.app`))) ||
          (await exists(join(homedir(), 'Applications', `${app}.app`)))
        : !!(await onPath(command))
      return here ? id : null
    }),
  )
  return found.filter((id): id is Editor => id !== null)
}

/** Runs an editor's command on a folder; whether it went well. */
export function run(program: string, folder: string): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (error: Error | null) => resolve(!error)
    if (!/\.cmd$/i.test(program)) {
      execFile(program, [folder], { windowsHide: true }, done)
      return
    }
    // `code.cmd` and the like run only through `cmd`, which reads `&` and
    // `%` in a folder's name as its own: so the names are in its
    // environment, and in quotes, where it takes them as they are. (A `\`
    // before the closing quote would escape it: `C:\`.)
    const env = { ...process.env, ARIES_EDITOR: program, ARIES_FOLDER: folder.replace(/\\+$/, '$&$&') }
    const line = '""%ARIES_EDITOR%" "%ARIES_FOLDER%""'
    execFile(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/v:off', '/s', '/c', line],
      { env, windowsHide: true, windowsVerbatimArguments: true },
      done,
    )
  })
}

/** Opens `folder` (an absolute path) in an editor; false when it or the editor is not there. */
export async function openFolder(folder: string, editor: Editor): Promise<boolean> {
  if (!Object.hasOwn(EDITORS, editor) || !(await exists(folder))) return false
  const { app, command } = EDITORS[editor]
  if (mac)
    return new Promise((resolve) => {
      execFile('open', ['-a', app, folder], (error) => resolve(!error))
    })
  const program = await onPath(command)
  return program ? run(program, folder) : false
}
