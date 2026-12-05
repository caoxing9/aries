// Finding and starting `aries-service`, and reading where it listens.
//
// `daemon start` spawns the service in the background (once per home) and
// returns when it is up; it then
// writes `aries.pid` (its address) and `local-credential` (the token a
// client says hello with) into its home.

import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'
import type { EndpointResult } from '../shared/bridge'

const run = promisify(execFile)

/** The service's home: `ARIES_SERVICE_HOME`, else `~/.aries/service`. */
export function serviceHome(): string {
  return process.env.ARIES_SERVICE_HOME || join(homedir(), '.aries', 'service')
}

/**
 * The service program: `ARIES_SERVICE_BIN`; inside a packaged app, the one
 * it carries; in development, the workspace's `target/` build; else the
 * first on `PATH`.
 */
export function serviceProgram(): string | null {
  const candidates = [
    process.env.ARIES_SERVICE_BIN,
    process.env.ARIES_SERVICE_DIR && join(process.env.ARIES_SERVICE_DIR, 'aries-service'),
    // `Resources/service/`, beside the plugins that come with it
    // (`scripts/stage-service.sh`).
    app.isPackaged ? join(process.resourcesPath, 'service', 'aries-service') : undefined,
    app.isPackaged ? join(process.resourcesPath, 'aries-service') : undefined,
    // `desktop/` sits in the Cargo workspace.
    join(app.getAppPath(), '..', 'target', 'debug', 'aries-service'),
    join(app.getAppPath(), '..', 'target', 'release', 'aries-service'),
    ...(process.env.PATH ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, 'aries-service')),
  ]
  return candidates.find((path): path is string => !!path && existsSync(path)) ?? null
}

/**
 * The peer to peer endpoint's program (`aries-p2p`, crates/aries-p2p):
 * beside the service, as `scripts/stage-service.sh` puts it, or the
 * workspace's build; `null` when there is none (no peer to peer).
 */
export function p2pProgram(): string | null {
  const candidates = [
    process.env.ARIES_SERVICE_DIR && join(process.env.ARIES_SERVICE_DIR, 'aries-p2p'),
    app.isPackaged ? join(process.resourcesPath, 'service', 'aries-p2p') : undefined,
    join(app.getAppPath(), '..', 'target', 'debug', 'aries-p2p'),
    join(app.getAppPath(), '..', 'target', 'release', 'aries-p2p'),
  ]
  const service = serviceProgram()
  if (service) candidates.push(join(dirname(service), 'aries-p2p'))
  return candidates.find((path): path is string => !!path && existsSync(path)) ?? null
}

/**
 * The `PATH` the service runs with. An app opened from the Finder has only
 * the system's, and the service looks for `claude`, `codex` and `node` on
 * what it is given: so the program's own folder, the login shell's `PATH`,
 * this process's, and the usual install folders.
 */
let shellPath: string[] | undefined
function servicePath(program: string): string {
  if (shellPath === undefined) {
    shellPath = []
    if (process.platform !== 'win32') {
      const shell = process.env.SHELL || '/bin/zsh'
      const out = spawnSync(shell, ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], {
        encoding: 'utf8',
        timeout: 4000,
        env: { ...process.env, TERM: 'dumb' },
      })
      const found = /__PATH__(.*)__PATH__/.exec(out.stdout ?? '')
      if (found) shellPath = found[1].split(delimiter).filter(Boolean)
    }
  }
  const home = homedir()
  const dirs = [
    dirname(program),
    dirname(realpathSafe(program)),
    ...shellPath,
    ...(process.env.PATH ?? '').split(delimiter),
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.cargo', 'bin'),
    join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
  return [...new Set(dirs.filter(Boolean))].join(delimiter)
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * The environment the service starts with, and so its agents: without what a
 * parent agent session leaves behind (its gateway and token would become
 * every new agent's).
 */
export function serviceEnv(program: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_AGENT_|CODEX_)/.test(key) && key !== 'CODEX_HOME') continue
    if (['CLAUDECODE', 'CLAUDE_EFFORT', 'CLAUDE_PID', 'ELECTRON_RUN_AS_NODE'].includes(key)) continue
    env[key] = value
  }
  env.PATH = servicePath(program)
  return env
}

function readEndpoint(home: string): { url: string; token: string } | null {
  try {
    const pid = JSON.parse(readFileSync(join(home, 'aries.pid'), 'utf8')) as { listen?: string }
    const token = readFileSync(join(home, 'local-credential'), 'utf8').trim()
    if (!pid.listen || !token) return null
    return { url: `ws://${pid.listen}/ws`, token }
  } catch {
    return null
  }
}

/** `daemon stop` for `home`, waited for (an old home, before it moves: `migrate.ts`). */
export function stopNow(home: string): void {
  const program = serviceProgram()
  if (program)
    spawnSync(program, ['daemon', 'stop', '--home', home], {
      env: serviceEnv(program),
      timeout: 20_000,
      stdio: 'ignore',
    })
}

/** The start under way, by home. */
const starting = new Map<string, Promise<void>>()

/** `daemon start` for the home: a no-op when its service already runs. */
async function start(home: string): Promise<void> {
  return daemon('start', home)
}

/** `daemon start` or `daemon stop` for the service of `home`. */
export async function daemon(command: 'start' | 'stop', home: string): Promise<void> {
  const program = serviceProgram()
  if (!program) throw new Error('aries-service was not found. Build it with `cargo build -p aries-service`.')
  try {
    await run(program, ['daemon', command, '--home', home], { env: serviceEnv(program), timeout: 20_000 })
  } catch (error) {
    const err = error as { stderr?: string; stdout?: string; message: string }
    const said = `${err.stderr ?? ''}\n${err.stdout ?? ''}`
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .pop()
    throw new Error(said || err.message)
  }
}

/**
 * Where the service listens, starting it first. Asked again on every
 * reconnect: a restarted service has a new port and a new token.
 */
export async function endpoint(): Promise<EndpointResult> {
  return endpointIn(serviceHome())
}

/** Where the service of `home` (a space's) listens, starting it first. */
export async function endpointIn(home: string): Promise<EndpointResult> {
  try {
    let pending = starting.get(home)
    if (!pending) {
      pending = start(home).finally(() => starting.delete(home))
      starting.set(home, pending)
    }
    await pending
    const found = readEndpoint(home)
    if (!found) return { ok: false, error: `The service did not say where it listens (${home})` }
    return { ok: true, endpoint: { ...found, home } }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}
