import { constants } from 'node:fs'
import { type FileHandle, lstat, mkdir, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export class Refused extends Error {}

const LARGEST_READ = 5_000_000
const LARGEST_WRITE = 2_000_000
const LARGEST_ANSWER = 200_000

const SKIPPED = new Set(['.git', 'node_modules', 'target', 'dist', 'build', 'out', '.next', '.venv', '__pycache__'])

export const PROTECTED = [
  '.git',
  '.husky',
  '.claude',
  '.codex',
  '.gemini',
  '.cursor',
  '.vscode',
  '.idea',
  '.zed',
  '.mcp.json',
  '.envrc',
]

export const OPEN = [
  '.claude/skills',
  '.claude/commands',
  '.claude/agents',
  '.claude/rules',
  '.codex/skills',
  '.codex/prompts',
  '.gemini/commands',
  '.cursor/rules',
]

export const INSTALLED = ['node_modules', '.venv', 'venv']

function isProtected(parts: string[]): boolean {
  const names = parts.map((part) => part.toLowerCase())
  if (names.includes('.git')) return true
  if (names.some((name) => INSTALLED.includes(name))) return false
  return names.some((name, i) => PROTECTED.includes(name) && !OPEN.includes(`${name}/${names[i + 1]}`))
}

export function lendable(root: string, home = homedir()): boolean {
  const inHome = relative(root, home)
  return dirname(root) !== root && (inHome.startsWith('..') || isAbsolute(inHome))
}

const SECRET_ENDINGS = ['pem', 'key', 'p12', 'pfx', 'p8', 'keystore', 'jks', 'mobileprovision']
const SECRET_NAMES = ['.npmrc', '.netrc', '.pypirc', 'credentials.json', 'secrets.json']

export const SECRET = `(\\.env(\\.[^/]+)?|[^/]+\\.(${SECRET_ENDINGS.join('|')})|id_(rsa|dsa|ecdsa|ed25519)[^/]*|${SECRET_NAMES.map(
  (name) => name.replace('.', '\\.'),
).join('|')})`
export const NOT_SECRET = '\\.env(\\.[^/]+)?\\.(example|sample|template)'

const SECRET_RE = new RegExp(`^${SECRET}$`, 'i')
const NOT_SECRET_RE = new RegExp(`^${NOT_SECRET}$`, 'i')

export function isSecret(path: string): boolean {
  const name = basename(path)
  return SECRET_RE.test(name) && !NOT_SECRET_RE.test(name)
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

export class Folder {
  private constructor(readonly root: string) {}

  static async at(path: string): Promise<Folder> {
    const root = await realpath(path).catch(() => null)
    if (!root || !(await stat(root)).isDirectory()) throw new Refused('The folder is no longer there')
    if (!lendable(root)) throw new Refused('This folder holds the whole home folder')
    return new Folder(root)
  }

  private holds(path: string): boolean {
    const rest = relative(this.root, path)
    return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
  }

  show(path: string): string {
    return relative(this.root, path).split(sep).join('/') || '.'
  }

  async resolve(path: unknown): Promise<string> {
    const said = typeof path === 'string' && path.trim() ? path : '.'
    const refuse = () => new Refused(`Only the project's own files can be used: ${said}`)
    if (said.includes('\0')) throw refuse()
    const wanted = resolve(this.root, said)
    if (!this.holds(wanted)) throw refuse()
    let at = this.root
    const parts = relative(this.root, wanted).split(sep).filter(Boolean)
    for (const [i, part] of parts.entries()) {
      const next = join(at, part)
      try {
        await lstat(next)
      } catch (error) {
        if (missing(error)) return join(at, ...parts.slice(i))
        throw refuse()
      }
      const real = await realpath(next).catch(() => null)
      if (!real || !this.holds(real)) throw refuse()
      at = real
    }
    return at
  }

  async directory(path: unknown): Promise<string> {
    const at = await this.resolve(path)
    const is = await stat(at).catch(() => null)
    if (!is?.isDirectory()) throw new Refused(`Not a folder: ${this.show(at)}`)
    return at
  }

  private async check(file: FileHandle, path: string): Promise<void> {
    const [real, held] = [await realpath(path).catch(() => null), await file.stat()]
    const there = real ? await stat(real).catch(() => null) : null
    if (!real || !this.holds(real) || !there || there.ino !== held.ino || there.dev !== held.dev)
      throw new Refused(`Only the project's own files can be used: ${this.show(path)}`)
    if (!held.isFile()) throw new Refused(`Not a file: ${this.show(path)}`)
  }

  private async text(path: string): Promise<string> {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    const file = await open(path, flags).catch((error: unknown) => {
      throw new Refused(missing(error) ? `No such file: ${this.show(path)}` : `Cannot read ${this.show(path)}`)
    })
    try {
      await this.check(file, path)
      if ((await file.stat()).size > LARGEST_READ) throw new Refused(`Too large to read: ${this.show(path)}`)
      const bytes = await file.readFile()
      if (bytes.includes(0)) throw new Refused(`Not a text file: ${this.show(path)}`)
      return bytes.toString('utf8')
    } finally {
      await file.close()
    }
  }

  async read(args: Record<string, unknown>): Promise<string> {
    const path = await this.resolve(args.path)
    const lines = (await this.text(path)).split('\n')
    if (lines.at(-1) === '') lines.pop()
    const from = Math.max(1, whole(args.offset) ?? 1)
    const count = Math.min(5000, Math.max(1, whole(args.limit) ?? 2000))
    let out = ''
    let at = from
    for (; at < from + count && at <= lines.length; at++) {
      const line = lines[at - 1]
      const shown = `${at}\t${line.length > 2000 ? `${line.slice(0, 2000)}…` : line}\n`
      if (out.length + shown.length > LARGEST_ANSWER) break
      out += shown
    }
    if (!lines.length) return '(empty file)'
    if (at === from) return `(the file has ${lines.length} lines)`
    return at <= lines.length ? `${out}(${lines.length} lines in all; go on with offset ${at})` : out
  }

  async write(args: Record<string, unknown>): Promise<string> {
    if (typeof args.content !== 'string') throw new Refused('content is missing')
    const path = await this.resolve(args.path)
    const made = await this.put(path, args.content)
    return `${made ? 'Made' : 'Wrote'} ${this.show(path)}`
  }

  async edit(args: Record<string, unknown>): Promise<string> {
    const { old, new: next } = args
    if (typeof old !== 'string' || !old || typeof next !== 'string') throw new Refused('old and new are needed')
    const path = await this.resolve(args.path)
    const pieces = (await this.text(path)).split(old)
    const found = pieces.length - 1
    if (!found) throw new Refused(`That text is not in ${this.show(path)}`)
    if (found > 1 && args.all !== true)
      throw new Refused(`That text is ${found} times in ${this.show(path)}: give more of it, or set all`)
    await this.put(path, pieces.join(next))
    return `Edited ${this.show(path)}${found > 1 ? ` in ${found} places` : ''}`
  }

  private async put(path: string, content: string): Promise<boolean> {
    if (Buffer.byteLength(content) > LARGEST_WRITE) throw new Refused('Too large to write')
    const parts = relative(this.root, path).split(sep)
    if (!parts[0]) throw new Refused('Not a file: .')
    if (isProtected(parts))
      throw new Refused(`${this.show(path)} is not written from another computer: tell the user what to change in it`)
    const nofollow = constants.O_NOFOLLOW ?? 0
    let file: FileHandle
    let made = false
    try {
      file = await open(path, constants.O_WRONLY | nofollow | (constants.O_NONBLOCK ?? 0))
    } catch (error) {
      if (!missing(error)) throw new Refused(`Cannot write ${this.show(path)}`)
      await mkdir(dirname(path), { recursive: true })
      const parent = await realpath(dirname(path))
      if (!this.holds(parent)) throw new Refused(`Only the project's own files can be used: ${this.show(path)}`)
      file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | nofollow, 0o644)
      made = true
    }
    try {
      await this.check(file, path)
      await file.truncate(0)
      await file.writeFile(content)
    } finally {
      await file.close()
    }
    return made
  }

  async list(args: Record<string, unknown>): Promise<string> {
    const top = await this.directory(args.path)
    const depth = Math.min(6, Math.max(1, whole(args.depth) ?? 2))
    const out: string[] = []
    const into = async (folder: string, level: number): Promise<void> => {
      for (const entry of await entries(folder)) {
        if (out.length >= 1000) return
        const skipped = entry.isDirectory() && SKIPPED.has(entry.name)
        out.push(`${'  '.repeat(level)}${entry.name}${entry.isDirectory() ? '/' : ''}${skipped ? ' …' : ''}`)
        if (entry.isDirectory() && !skipped && level + 1 < depth) await into(join(folder, entry.name), level + 1)
      }
    }
    await into(top, 0)
    if (out.length >= 1000) out.push('(more: list a folder of it)')
    return out.join('\n') || '(empty folder)'
  }

  async search(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    if (typeof args.text !== 'string' || !args.text) throw new Refused('text is missing')
    const fold = (s: string) => (args.ignoreCase === true ? s.toLowerCase() : s)
    const wanted = fold(args.text)
    const top = await this.resolve(args.path)
    const until = Date.now() + 15_000
    const out: string[] = []
    let more = false
    const within = async (path: string): Promise<void> => {
      const is = await lstat(path).catch(() => null)
      if (!is?.isFile() || is.size > 1_000_000 || isSecret(path)) return
      const text = await this.text(path).catch(() => '')
      if (!fold(text).includes(wanted)) return
      for (const [i, line] of text.split('\n').entries()) {
        if (!fold(line).includes(wanted)) continue
        if (out.length >= 200) return void (more = true)
        out.push(`${this.show(path)}:${i + 1}: ${line.trim().slice(0, 300)}`)
      }
    }
    const into = async (folder: string): Promise<void> => {
      for (const entry of await entries(folder)) {
        if (more || signal?.aborted) return
        if (Date.now() > until) return void (more = true)
        const path = join(folder, entry.name)
        if (entry.isFile()) await within(path)
        else if (entry.isDirectory() && !SKIPPED.has(entry.name)) await into(path)
      }
    }
    if ((await stat(top).catch(() => null))?.isDirectory()) await into(top)
    else await within(top)
    if (more) out.push('(more: search a folder of it, or for something longer)')
    return out.join('\n') || 'Nothing found'
  }
}

const whole = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined

async function entries(folder: string) {
  const all = await readdir(folder, { withFileTypes: true }).catch(() => [])
  return all.sort(
    (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  )
}
