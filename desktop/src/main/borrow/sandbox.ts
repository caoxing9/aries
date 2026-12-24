// A command an agent on another computer runs in a folder of this one: in
// macOS's sandbox, where it changes only the folder, reads nothing of the
// user's beside it, reaches no other app, and has the network, or the
// folder's files with secrets, only when the user allowed it. It gets a home
// folder of its own, thrown away after, and none of the user's variables.
// What needs neither is run without asking, so these rules alone hold it.
//
// Elsewhere there is no such sandbox, and no command is run.
//
// One of a computer the user trusts fully may run as they would run it
// themselves (`runFree`), out of all this.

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

/** Where the tools a project is built with are kept under the home folder: read, never written. */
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

/** Where what is the user's may be, beside the system. */
const PRIVATE = [
  '/Users',
  '/Volumes',
  '/private/var/folders',
  '/private/tmp',
  '/private/var/tmp',
  '/private/var/log',
  '/Library/Logs',
  // Where Homebrew's databases and servers keep theirs.
  '/opt/homebrew/var',
  '/usr/local/var',
]

/** The system's own services a command line tool needs: names, certificates, the user's name, file events. */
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

/** `s` in a sandbox's regular expression, whatever the case of its letters. */
const anyCase = (s: string) =>
  [...s].map((c) => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : `\\${c}`)).join('')

/** The expression `s` with its letters in either case. */
const eitherCase = (s: string) =>
  s.replace(/\\.|\[[^\]]*\]|[a-z]/gi, (c) => (c.length === 1 ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c))

/** `s` as it is in a sandbox's regular expression. */
const exactly = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface Rules {
  root: string
  /** The command's own home folder. */
  home: string
  /** The user's. */
  user: string
  network: boolean
  secrets: boolean
  worktree: Worktree | null
}

const DEVICES = '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/")'

/** What git runs, or is led elsewhere by, in its folder. */
const GIT_KEPT = ['(.*/)?(hooks|config|config\\.worktree|commondir|gitdir)(/|$)', 'modules$', 'worktrees(/[^/]+)?$']

/** The folders `path` is in, up to the top. */
const above = (path: string): string[] => (dirname(path) === path ? [] : [dirname(path), ...above(dirname(path))])

/** What `body` matches under the folder `at`. */
const under = (at: string, body: string) => `(regex #"^${exactly(at).replace(/"/g, '.')}/${body}")`

/**
 * For git with the user's sign-in: it reads what the user does, and writes
 * only the repository's data, `git`. A link the agent left there leads it
 * nowhere else, nor into what git runs; its settings it replaces, as
 * `push -u` does, but does not write through a link.
 */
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

/** The rules, the last that matches deciding. */
export function profile({ root, home, user, network, secrets, worktree }: Rules): string {
  const regex = (body: string) => under(root, `(.*/)?${body}`)
  const git = anyCase('.git')
  const installed = `(${INSTALLED.map(anyCase).join('|')})/`
  const own = `(subpath ${quoted(root)}) (subpath ${quoted(home)})`
  const shared = worktree ? `(subpath ${quoted(worktree.common)})` : ''
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${own} ${DEVICES})`,
    // What runs by itself later; the folders themselves are not replaced by others made beside them.
    `(deny file-write* ${PROTECTED.map((name) => regex(`${anyCase(name)}(/|$)`)).join(' ')})`,
    `(allow file-write* ${OPEN.map((path) => regex(`${anyCase(path)}(/|$)`)).join(' ')} ${regex(installed)})`,
    // Git works as ever, but for what makes it run something.
    `(allow file-write* ${regex(`${git}/`)})`,
    `(deny file-write* ${regex(`${git}$`)} ${GIT_KEPT.map((body) => regex(`${git}/${body}`)).join(' ')})`,
    ...(worktree
      ? [
          // Its repository's, beside the folder; the other worktrees' are theirs.
          `(allow file-write* ${shared})`,
          `(deny file-write* (subpath ${quoted(join(worktree.common, 'worktrees'))}))`,
          `(allow file-write* (subpath ${quoted(worktree.dir)}))`,
          `(deny file-write* (literal ${quoted(worktree.common)}) (literal ${quoted(worktree.dir)}) ${GIT_KEPT.map((body) => under(worktree.common, body)).join(' ')})`,
        ]
      : []),
    `(deny file-read* ${PRIVATE.map((path) => `(subpath ${quoted(path)})`).join(' ')})`,
    '(allow file-read-metadata)',
    `(allow file-read* ${own} ${shared} ${TOOLCHAINS.map((dir) => `(subpath ${quoted(join(user, dir))})`).join(' ')})`,
    // Bun opens each folder above the one it starts in: what they hold is named by that, not read.
    `(allow file-read-data ${above(root)
      .map((path) => `(literal ${quoted(path)})`)
      .join(' ')})`,
    ...(secrets
      ? []
      : [
          // Nor are they moved or linked to where they would be read.
          `(deny file-read-data file-write-unlink file-link file-clone ${regex(`${eitherCase(SECRET)}$`)})`,
          `(allow file-read-data file-write-unlink file-link file-clone ${regex(`${eitherCase(NOT_SECRET)}$`)} ${regex(installed)})`,
          // Which git's own rules still hold for.
          `(deny file-write-unlink ${regex(`${git}$`)} ${GIT_KEPT.map((body) => regex(`${git}/${body}`)).join(' ')})`,
        ]),
    // Other apps, the keychain, the clipboard and launchd are reached through these.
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
          // The network, not the sockets of the programs here (an SSH agent's, Docker's).
          '(deny network-outbound (remote unix-socket))',
          '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
        ]
      : ['(deny network*)']),
  ].join('\n')
}

export interface Run {
  command: string
  /** The project's folder, and the one in it the command runs in, their links resolved. */
  root: string
  cwd: string
  network: boolean
  /** Whether it may read the folder's files that hold secrets. */
  secrets: boolean
  /** Seconds. */
  timeout: number
  /** The user's variables: where programs are looked for, and git's settings. */
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
}

/** Runs it, and says how it ended with what it wrote. */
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
      ...(await identity(r.root, r.env)),
      ...(existsSync(join(user, '.rustup')) ? { RUSTUP_HOME: join(user, '.rustup') } : {}),
    }
    const rules = profile({ ...r, home, user, worktree: await worktreeOf(r.root) })
    return await sandboxed(rules, ['/bin/bash', '--noprofile', '--norc', '-c', r.command], env, r)
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

/** `git push` or `git fetch` (`args`, from `remoteCommand`) with the user's sign-in; it runs no hook. */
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
  // A sign-in kept in the remote's address.
  return said.replace(/:\/\/[^/\s@]+@/g, '://')
}

/** A command as the user would run it: with all that is theirs, kept to nothing. */
export async function runFree(command: string, r: Omit<Run, 'command' | 'network' | 'secrets'>): Promise<string> {
  if (process.platform === 'win32') throw new Refused('Commands cannot be run on Windows: work with the files alone')
  const env = { ...r.env, GIT_TERMINAL_PROMPT: '0', TERM: 'dumb' }
  return sandboxed(null, ['/bin/bash', '--noprofile', '--norc', '-c', command], env, r)
}

/** `rules`: the sandbox's; `null`, in none. */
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
      // A group of its own, so all it started ends with it.
      detached: true,
    })
    let head = ''
    let tail = ''
    let cut = 0
    const take = (data: string) => {
      const room = LARGEST_OUTPUT / 2 - head.length
      head += data.slice(0, Math.max(0, room))
      tail += data.slice(Math.max(0, room))
      const over = tail.length - LARGEST_OUTPUT / 2
      if (over > 0) {
        cut += over
        tail = tail.slice(over)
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
    r.signal?.addEventListener('abort', stop)
    if (r.signal?.aborted) stop()
    child.on('error', reject)
    // Its own end is the command's: what it left running goes with it.
    child.on('exit', (code, signal) => {
      ended ??= code === null ? `Ended by ${signal}` : `Exit code ${code}`
      end(ended)
    })
    child.on('close', () => {
      clearTimeout(timer)
      r.signal?.removeEventListener('abort', stop)
      const said = cut ? `${head}\n…(${cut} characters left out)\n${tail}` : head + tail
      resolve(`${ended}\n${said}`.trimEnd())
    })
  })
}
