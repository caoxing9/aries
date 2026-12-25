import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { ipcMain } from 'electron'

const MISS_TTL_MS = 60_000

let cachedPath: string | null | undefined
let cachedAt = 0
let cachedEnvPath: string | undefined

function claude(): string | null {
  const envPath = process.env.PATH
  if (
    cachedPath !== undefined &&
    cachedEnvPath === envPath &&
    (cachedPath !== null || Date.now() - cachedAt < MISS_TTL_MS)
  ) {
    return cachedPath
  }
  const home = homedir()
  const dirs = [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(envPath ?? '').split(delimiter).filter(Boolean),
  ]
  cachedPath = dirs.map((dir) => join(dir, 'claude')).find((path) => existsSync(path)) ?? null
  cachedAt = Date.now()
  cachedEnvPath = envPath
  return cachedPath
}

function run(args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const program = claude()
  if (!program) return Promise.resolve({ ok: false, out: '', err: 'Claude Code was not found' })
  return new Promise((resolve) => {
    execFile(program, args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') cachedPath = undefined
      resolve({ ok: !error, out: String(stdout), err: String(stderr) || (error?.message ?? '') })
    })
  })
}

let listing: Promise<string[]> | null = null

async function listBackgroundSessions(): Promise<string[]> {
  if (process.env.ARIES_E2E) return []
  if (listing) return listing
  listing = (async () => {
    const { ok, out } = await run(['agents', '--json'])
    if (!ok) return []
    try {
      const list = JSON.parse(out) as { kind?: string; sessionId?: string }[]
      return Array.isArray(list)
        ? list
            .filter((s) => s.kind === 'background' && typeof s.sessionId === 'string')
            .map((s) => s.sessionId as string)
        : []
    } catch {
      return []
    }
  })().finally(() => {
    listing = null
  })
  return listing
}

export function setUpClaude(): void {
  ipcMain.handle('claude:backgroundSessions', () => listBackgroundSessions())
  ipcMain.handle('claude:stop', async (_event, session: string) => {
    if (typeof session !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(session))
      return { ok: false, error: 'Not a session' }
    if (process.env.ARIES_E2E) return { ok: false, error: 'Not in tests' }
    const { ok, err } = await run(['stop', session.slice(0, 8)])
    if (ok) return { ok: true }
    const said = err
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .pop()
    return { ok: false, error: said || 'claude stop failed' }
  })
}
