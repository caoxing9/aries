// A command an agent on another computer runs in a folder of this one, the
// user having allowed it: in macOS's sandbox, where it changes only the
// folder, reads nothing of the user's beside it, reaches no other app, and
// has the network only when it was allowed with it. It gets a home folder of
// its own, thrown away after, and none of the user's variables.
//
// Elsewhere there is no such sandbox, and no command is run.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROTECTED, Refused } from './folder'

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

/** `s` as it is in a sandbox's regular expression. */
const exactly = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The rules, the last that matches deciding. */
export function profile(root: string, home: string, user: string, network: boolean): string {
  const regex = (body: string) => `(regex #"^${exactly(root).replace(/"/g, '.')}/(.*/)?${body}")`
  const git = anyCase('.git')
  const kept = [
    // Git works as ever, but for what makes it run something: and the folders
    // themselves are not replaced by others made beside them.
    regex(`${git}$`),
    regex(`${git}/(.*/)?(hooks|config|config\\.worktree)(/|$)`),
    regex(`${git}/modules$`),
    ...PROTECTED.filter((name) => name !== '.git').map((name) => regex(`${anyCase(name)}(/|$)`)),
  ]
  const own = `(subpath ${quoted(root)}) (subpath ${quoted(home)})`
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${own} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/"))`,
    `(deny file-write* ${kept.join(' ')})`,
    '(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/private/var/folders") (subpath "/private/tmp"))',
    '(allow file-read-metadata)',
    `(allow file-read* ${own} ${TOOLCHAINS.map((dir) => `(subpath ${quoted(join(user, dir))})`).join(' ')})`,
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
  /** Seconds. */
  timeout: number
  /** Where programs are looked for. */
  path: string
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
      PATH: r.path,
      HOME: home,
      TMPDIR: `${join(home, 'tmp')}/`,
      LANG: 'en_US.UTF-8',
      TERM: 'dumb',
      CI: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...(existsSync(join(user, '.rustup')) ? { RUSTUP_HOME: join(user, '.rustup') } : {}),
    }
    const rules = profile(r.root, home, user, r.network)
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(SANDBOX, ['-p', rules, '/bin/bash', '--noprofile', '--norc', '-c', r.command], {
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
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
}
