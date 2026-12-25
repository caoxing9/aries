import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { EditorId } from '../shared/bridge'

type Editor = Exclude<EditorId, 'finder'>

const mac = process.platform === 'darwin'
const windows = process.platform === 'win32'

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

export async function onPath(command: string): Promise<string | null> {
  const names = windows ? [`${command}.exe`, `${command}.cmd`] : [command]
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    for (const name of names) if (await exists(join(dir, name))) return join(dir, name)
  }
  return null
}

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

export function run(program: string, folder: string): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (error: Error | null) => resolve(!error)
    if (!/\.cmd$/i.test(program)) {
      execFile(program, [folder], { windowsHide: true }, done)
      return
    }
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
