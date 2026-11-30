// What code review asks of the computer itself: the files a commit
// changed. The service lists commits and diffs one file of one, but not
// which files a commit touched; `git diff-tree` says, in the workspace's
// own checkout (the service runs on this computer).

import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { ipcMain } from 'electron'

const run = promisify(execFile)

async function commitFiles(cwd: unknown, sha: unknown): Promise<{ ok: true; numstat: string } | { ok: false; error: string }> {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return { ok: false, error: 'Invalid folder' }
  if (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(sha)) return { ok: false, error: 'Invalid commit ID' }
  try {
    const { stdout } = await run(
      'git',
      // A merge shows what it brought to its first parent.
      ['diff-tree', '-r', '--root', '--no-commit-id', '--no-renames', '--numstat', '-z', '-m', '--first-parent', sha],
      { cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
    )
    return { ok: true, numstat: stdout }
  } catch (error) {
    return { ok: false, error: ((error as { stderr?: string }).stderr || (error as Error).message).trim() }
  }
}

export function registerReview(): void {
  ipcMain.handle('review:commitFiles', (_event, cwd: unknown, sha: unknown) => commitFiles(cwd, sha))
}
