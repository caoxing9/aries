// What the Artifacts page asks of this Mac: a file a conversation made,
// read to show it (a picture, a page, a video), opened in its own app or
// shown in the Finder. The service lists them; their bytes are here, on
// this computer's disk, as the NSH app reads them.

import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { ipcMain, shell } from 'electron'

/** Larger files are not read to be shown: they open in their app. */
const READ_MAX = 64 * 1024 * 1024

type Result<T = unknown> = ({ ok: true } & T) | { ok: false; error: string }

const there = (path: unknown): path is string => typeof path === 'string' && isAbsolute(path) && existsSync(path)

async function read(path: unknown): Promise<Result<{ data: Uint8Array }>> {
  if (!there(path)) return { ok: false, error: 'That file is not there' }
  try {
    if (statSync(path).size > READ_MAX) return { ok: false, error: 'Too large to preview here' }
    return { ok: true, data: new Uint8Array(await readFile(path)) }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

async function open(path: unknown): Promise<Result> {
  if (!there(path)) return { ok: false, error: 'That file is not there' }
  const error = await shell.openPath(path)
  return error ? { ok: false, error } : { ok: true }
}

function reveal(path: unknown): Result {
  if (!there(path)) return { ok: false, error: 'That file is not there' }
  shell.showItemInFolder(path)
  return { ok: true }
}

export function registerArtifacts(): void {
  ipcMain.handle('artifacts:read', (_event, path: unknown) => read(path))
  ipcMain.handle('artifacts:open', (_event, path: unknown) => open(path))
  ipcMain.handle('artifacts:reveal', (_event, path: unknown) => reveal(path))
}
