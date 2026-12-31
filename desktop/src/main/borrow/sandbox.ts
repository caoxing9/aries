import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { INSTALLED, NOT_SECRET, OPEN, PROTECTED, Refused, SECRET } from './folder'
import { identity, type Worktree, worktreeOf } from './git'

const SANDBOX = '/usr/bin/sandbox-exec'
const LARGEST_OUTPUT = 60_000

export const canRun = (): boolean => process.platform === 'darwin' && existsSync(SANDBOX)

const TOOLCHAINS = [
  '.nvm/versions',
  '.nvm/alias',
  '.volta',
  '.fnm',
  '.asdf',
  '.pyenv',
  '.rbenv',
  '.rustup',
  '.cargo/bin',
  '.bun/bin',
  '.deno/bin',
  '.local/bin',
  '.local/share/fnm',
  '.local/share/mise',
  '.local/share/uv',
  'Library/pnpm',
  'Library/Application Support/fnm',
  'go/bin',
]

const PRIVATE = [
  '/Users',
  '/Volumes',
  '/private/var/folders',
  '/private/tmp',
  '/private/var/tmp',
  '/private/var/log',
  '/Library/Logs',
  '/opt/homebrew/var',
  '/usr/local/var',
]

const SERVICES = [
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.system.notification_center',
  'com.apple.system.logger',
  'com.apple.logd',
  'com.apple.diagnosticd',
  'com.apple.trustd',
  'com.apple.trustd.agent',
  'com.apple.SystemConfiguration.configd',
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.FSEvents',
  'com.apple.bsd.dirhelper',
]

const quoted = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`

const anyCase = (s: string) =>
  [...s].map((c) => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : `\\${c}`)).join('')

const eitherCase = (s: string) =>
  s.replace(/\\.|\[[^\]]*\]|[a-z]/gi, (c) => (c.length === 1 ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c))

const exactly = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface Rules {
  root: string
  home: string
  user: string
  network: boolean
  secrets: boolean
  readOnly?: boolean
  worktree: Worktree | null
}

const DEVICES = '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/")'

const GIT_KEPT = ['(.*/)?(hooks|config|config\\.worktree|commondir|gitdir)(/|$)', 'modules$', 'worktrees(/[^/]+)?$']

const above = (path: string): string[] => (dirname(path) === path ? [] : [dirname(path), ...above(dirname(path))])

const under = (at: string, body: string) => `(regex #"^${exactly(at).replace(/"/g, '.')}/${body}")`

function remoteProfile(git: string): string {
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath ${quoted(git)}) ${DEVICES})`,
    `(deny file-write* ${under(git, '(.*/)?(hooks|config\\.worktree|commondir|gitdir)(/|$)')})`,
    `(deny file-write-data ${under(git, '(.*/)?config$')})`,
  ].join('\n')
}

export function profile({ root, home, user, network, secrets, readOnly, worktree }: Rules): string {
  const regex = (body: string) => under(root, `(.*/)?${body}`)
  const git = anyCase('.git')
  const installed = `(${INSTALLED.map(anyCase).join('|')})/`
  const own = `(subpath ${quoted(root)}) (subpath ${quoted(home)})`
  const kept = `(subpath ${quoted(home)}) ${DEVICES}`
  const shared = worktree ? `(subpath ${quoted(worktree.common)})` : ''
  const taking = readOnly ? 'file-read-data' : 'file-read-data file-write-unlink file-link file-clone'
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    ...(readOnly
      ? [`(allow file-write* ${kept})`, '(deny file-link file-clone)']
      : [
          `(allow file-write* ${own} ${DEVICES})`,
          `(deny file-write* ${PROTECTED.map((name) => regex(`${anyCase(name)}(/|$)`)).join(' ')})`,
          `(allow file-write* ${OPEN.map((path) => regex(`${anyCase(path)}(/|$)`)).join(' ')} ${regex(installed)})`,
          `(allow file-write* ${regex(`${git}/`)})`,
          `(deny file-write* ${regex(`${git}$`)} ${GIT_KEPT.map((body) => regex(`${git}/${body}`)).join(' ')})`,
          ...(worktree
            ? [
                `(allow file-write* ${shared})`,
                `(deny file-write* (subpath ${quoted(join(worktree.common, 'worktrees'))}))`,
                `(allow file-write* (subpath ${quoted(worktree.dir)}))`,
                `(deny file-write* (literal ${quoted(worktree.common)}) (literal ${quoted(worktree.dir)}) ${GIT_KEPT.map((body) => under(worktree.common, body)).join(' ')})`,
              ]
            : []),
        ]),
    `(deny file-read* ${PRIVATE.map((path) => `(subpath ${quoted(path)})`).join(' ')})`,
    '(allow file-read-metadata)',
    `(allow file-read* ${own} ${shared} ${TOOLCHAINS.map((dir) => `(subpath ${quoted(join(user, dir))})`).join(' ')})`,
    `(allow file-read-data ${above(root)
      .map((path) => `(literal ${quoted(path)})`)
      .join(' ')})`,
    ...(secrets
      ? []
      : [
          `(deny ${taking} ${regex(`${eitherCase(SECRET)}$`)})`,
          `(allow ${taking} ${regex(`${eitherCase(NOT_SECRET)}$`)} ${regex(installed)})`,
          `(deny file-write-unlink ${regex(`${git}$`)} ${GIT_KEPT.map((body) => regex(`${git}/${body}`)).join(' ')})`,
        ]),
    '(deny mach-lookup)',
    `(allow mach-lookup ${SERVICES.map((name) => `(global-name ${quoted(name)})`).join(' ')})`,
    '(deny appleevent-send)',
    '(deny lsopen)',
    '(deny job-creation)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    '(deny process-info*)',
    '(allow process-info* (target same-sandbox))',
    ...(network
      ? [
          '(deny network-outbound (remote unix-socket))',
          '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
        ]
      : ['(deny network*)']),
  ].join('\n')
}

export interface Run {
  command: string
  root: string
  cwd: string
  network: boolean
  secrets: boolean
  readOnly?: boolean
  timeout: number
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
}

export async function run(r: Run): Promise<string> {
  if (!canRun()) throw new Refused('Commands can be run only on a Mac: work with the files alone')
  const user = await realpath(homedir())
  const home = await realpath(await mkdtemp(join(tmpdir(), 'aries-borrow-')))
  try {
    await mkdir(join(home, 'tmp'))
    const env: NodeJS.ProcessEnv = {
      PATH: r.env.PATH,
      HOME: home,
      TMPDIR: `${join(home, 'tmp')}/`,
      LANG: 'en_US.UTF-8',
      TERM: 'dumb',
      CI: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...(r.readOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
      ...(await identity(r.root, r.env)),
      ...(existsSync(join(user, '.rustup')) ? { RUSTUP_HOME: join(user, '.rustup') } : {}),
    }
    const rules = profile({ ...r, home, user, worktree: await worktreeOf(r.root) })
    return await sandboxed(rules, ['/bin/bash', '--noprofile', '--norc', '-c', r.command], env, r)
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

export async function runRemote(args: string[], r: Omit<Run, 'command' | 'network' | 'secrets'>): Promise<string> {
  if (!canRun()) throw new Refused('Commands can be run only on a Mac: work with the files alone')
  const worktree = await worktreeOf(r.root)
  const set = [
    'core.hooksPath=/dev/null',
    'core.fsmonitor=false',
    'protocol.ext.allow=never',
    'push.recurseSubmodules=no',
    'fetch.recurseSubmodules=no',
    'maintenance.auto=false',
    'gc.auto=0',
  ].flatMap((setting) => ['-c', setting])
  const env = { ...r.env, GIT_TERMINAL_PROMPT: '0', LANG: 'en_US.UTF-8' }
  const rules = remoteProfile(worktree?.common ?? join(r.root, '.git'))
  const said = await sandboxed(rules, ['/usr/bin/env', 'git', ...set, ...args], env, r)
  return said.replace(/:\/\/[^/\s@]+@/g, '://')
}

export async function runFree(command: string, r: Omit<Run, 'command' | 'network' | 'secrets'>): Promise<string> {
  if (process.platform === 'win32') throw new Refused('Commands cannot be run on Windows: work with the files alone')
  const env = { ...r.env, GIT_TERMINAL_PROMPT: '0', TERM: 'dumb' }
  return sandboxed(null, ['/bin/bash', '--noprofile', '--norc', '-c', command], env, r)
}

function sandboxed(
  rules: string | null,
  argv: string[],
  env: NodeJS.ProcessEnv,
  r: Pick<Run, 'cwd' | 'timeout' | 'signal'>,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const [program, ...args] = rules === null ? argv : [SANDBOX, '-p', rules, ...argv]
    const child = spawn(program, args, {
      cwd: r.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    const half = LARGEST_OUTPUT / 2
    let head = ''
    let tailChunks: string[] = []
    let tailHead = 0
    let tailLen = 0
    let cut = 0
    const take = (data: string) => {
      let rest = data
      if (head.length < half) {
        const room = half - head.length
        if (rest.length <= room) {
          head += rest
          return
        }
        head += rest.slice(0, room)
        rest = rest.slice(room)
      }
      if (!rest.length) return
      tailChunks.push(rest)
      tailLen += rest.length
      while (tailHead < tailChunks.length && tailLen - tailChunks[tailHead].length >= half) {
        const dropped = tailChunks[tailHead++]
        tailLen -= dropped.length
        cut += dropped.length
      }
      if (tailHead > 64) {
        tailChunks = tailChunks.slice(tailHead)
        tailHead = 0
      }
    }
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', take)
    let ended: string | null = null
    const end = (why: string) => {
      ended ??= why
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
    }
    const timer = setTimeout(() => end(`Stopped after ${r.timeout} s`), r.timeout * 1000)
    const stop = () => end('Stopped')
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearTimeout(timer)
      r.signal?.removeEventListener('abort', stop)
    }
    r.signal?.addEventListener('abort', stop)
    if (r.signal?.aborted) stop()
    child.on('error', (error) => {
      cleanup()
      reject(error)
    })
    child.on('exit', (code, signal) => {
      ended ??= code === null ? `Ended by ${signal}` : `Exit code ${code}`
      end(ended)
    })
    child.on('close', () => {
      cleanup()
      let tail = tailChunks.slice(tailHead).join('')
      if (tail.length > half) {
        const over = tail.length - half
        cut += over
        tail = tail.slice(over)
      }
      const said = cut ? `${head}\n…(${cut} characters left out)\n${tail}` : head + tail
      resolve(`${ended}\n${said}`.trimEnd())
    })
  })
}
