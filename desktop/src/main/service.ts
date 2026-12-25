import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'
import type { EndpointResult } from '../shared/bridge'

const run = promisify(execFile)

export function serviceHome(): string {
  return process.env.ARIES_SERVICE_HOME || join(homedir(), '.aries', 'service')
}

const exe = (name: string): string => (process.platform === 'win32' ? `${name}.exe` : name)

export function serviceProgram(): string | null {
  const candidates = [
    process.env.ARIES_SERVICE_BIN,
    process.env.ARIES_SERVICE_DIR && join(process.env.ARIES_SERVICE_DIR, exe('aries-service')),
    app.isPackaged ? join(process.resourcesPath, 'service', exe('aries-service')) : undefined,
    app.isPackaged ? join(process.resourcesPath, exe('aries-service')) : undefined,
    join(app.getAppPath(), '..', 'target', 'debug', exe('aries-service')),
    join(app.getAppPath(), '..', 'target', 'release', exe('aries-service')),
    ...(process.env.PATH ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, exe('aries-service'))),
  ]
  return candidates.find((path): path is string => !!path && existsSync(path)) ?? null
}

export function p2pProgram(): string | null {
  const candidates = [
    process.env.ARIES_SERVICE_DIR && join(process.env.ARIES_SERVICE_DIR, exe('aries-p2p')),
    app.isPackaged ? join(process.resourcesPath, 'service', exe('aries-p2p')) : undefined,
    join(app.getAppPath(), '..', 'target', 'debug', exe('aries-p2p')),
    join(app.getAppPath(), '..', 'target', 'release', exe('aries-p2p')),
  ]
  const service = serviceProgram()
  if (service) candidates.push(join(dirname(service), exe('aries-p2p')))
  return candidates.find((path): path is string => !!path && existsSync(path)) ?? null
}

let shellPath: string[] | null = null
let shellPathPromise: Promise<string[]> | null = null

export function resolveShellPath(): Promise<string[]> {
  if (shellPath !== null) return Promise.resolve(shellPath)
  if (shellPathPromise) return shellPathPromise
  if (process.platform === 'win32') {
    shellPath = []
    return Promise.resolve(shellPath)
  }
  const shell = process.env.SHELL || '/bin/zsh'
  shellPathPromise = new Promise<string[]>((resolve) => {
    execFile(
      shell,
      ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'],
      {
        encoding: 'utf8',
        timeout: 4000,
        env: { ...process.env, TERM: 'dumb' },
      },
      (_error, stdout) => {
        const found = /__PATH__(.*)__PATH__/.exec(String(stdout ?? ''))
        shellPath = found ? found[1].split(delimiter).filter(Boolean) : []
        resolve(shellPath)
      },
    )
  })
  return shellPathPromise
}

function servicePath(program: string): string {
  const home = homedir()
  const dirs = [
    dirname(program),
    dirname(realpathSafe(program)),
    ...(shellPath ?? []),
    ...pathOf(process.env).split(delimiter),
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.cargo', 'bin'),
    join(home, '.bun', 'bin'),
    ...(process.platform === 'win32' ? windowsDirs(home) : unixDirs),
  ]
  return [...new Set(dirs.filter(Boolean))].join(delimiter)
}

const unixDirs = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']

function windowsDirs(home: string): string[] {
  const { APPDATA, LOCALAPPDATA, ProgramFiles } = process.env
  return [
    APPDATA && join(APPDATA, 'npm'),
    LOCALAPPDATA && join(LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
    LOCALAPPDATA && join(LOCALAPPDATA, 'agy', 'bin'),
    join(home, '.grok', 'bin'),
    ProgramFiles && join(ProgramFiles, 'nodejs'),
    ProgramFiles && join(ProgramFiles, 'Git', 'cmd'),
  ].filter((dir): dir is string => !!dir)
}

function pathOf(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH')
  return (key && env[key]) || ''
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export function serviceEnv(program: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_AGENT_|CODEX_)/.test(key) && key !== 'CODEX_HOME') continue
    if (['CLAUDECODE', 'CLAUDE_EFFORT', 'CLAUDE_PID', 'ELECTRON_RUN_AS_NODE'].includes(key)) continue
    if (key.toUpperCase() === 'PATH') continue
    env[key] = value
  }
  env.PATH = servicePath(program)
  if (process.platform === 'win32' && !env.HOME) env.HOME = homedir()
  return env
}

export async function serviceEnvAsync(program: string): Promise<NodeJS.ProcessEnv> {
  await resolveShellPath()
  return serviceEnv(program)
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

export function stopNow(home: string): void {
  const program = serviceProgram()
  if (program)
    spawnSync(program, ['daemon', 'stop', '--home', home], {
      env: serviceEnv(program),
      timeout: 20_000,
      stdio: 'ignore',
      windowsHide: true,
    })
}

const starting = new Map<string, Promise<void>>()

async function start(home: string): Promise<void> {
  return daemon('start', home)
}

export async function daemon(command: 'start' | 'stop', home: string): Promise<void> {
  const program = serviceProgram()
  if (!program) throw new Error('aries-service was not found. Build it with `cargo build -p aries-service`.')
  try {
    const env = await serviceEnvAsync(program)
    await run(program, ['daemon', command, '--home', home], {
      env,
      timeout: 20_000,
      windowsHide: true,
    })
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

export async function endpoint(): Promise<EndpointResult> {
  return endpointIn(serviceHome())
}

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
