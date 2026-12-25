import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const OLD = 'sophon'
const NEW = 'aries'
const MOVING = 'moving'

export interface Places {
  home: string
  appData: string | null
  data: boolean
  packaged: boolean
  stop: (serviceHome: string) => void
  git: (args: string[]) => void
}

export function moveEarlierData(p: Places): string[] {
  const done: string[] = []
  if (p.appData) {
    const suffix = p.packaged ? '' : '.dev'
    const oldPage = join(p.appData, `dev.${OLD}.desktop${suffix}`)
    const newPage = join(p.appData, `dev.${NEW}.desktop${suffix}`)
    if (existsSync(oldPage) && !existsSync(newPage)) {
      renameSync(oldPage, newPage)
      done.push(`${oldPage} → ${newPage}`)
    }
    rmSync(join(newPage, `${OLD}-mcp.mjs`), { force: true })
  }
  if (!p.data) return done

  const oldData = join(p.home, `.${OLD}`)
  const newData = join(p.home, `.${NEW}`)
  if (existsSync(oldData) && !existsSync(newData)) {
    serviceHomes(oldData).forEach(p.stop)
    writeFileSync(join(oldData, MOVING), '')
    renameSync(oldData, newData)
    done.push(`${oldData} → ${newData}`)
  }
  if (!existsSync(join(newData, MOVING))) return done

  const homes = serviceHomes(newData)
  const from = `${oldData}/`
  const to = `${newData}/`
  let files = 0
  for (const file of jsonFiles(newData)) {
    const text = readFileSync(file, 'utf8')
    let next = text.split(from).join(to)
    if (basename(file) === 'state.json') next = next.replace(/"sophon\.([a-z-]+)"(\s*):/g, '"aries.$1"$2:')
    if (basename(file) === 'config.json') next = next.split('"Added by Sophon"').join('"Added by Aries"')
    if (next !== text) {
      writeFileSync(file, next)
      files++
    }
  }
  if (files) done.push(`paths and labels in ${files} files`)

  for (const home of homes) {
    for (const worktree of children(join(home, 'worktrees'))) {
      if (!isFile(join(worktree, '.git'))) continue
      p.git(['-C', worktree, 'worktree', 'repair'])
    }
    for (const plugin of children(join(home, 'plugins'))) {
      const manifest = join(plugin, `.${OLD}-plugin`)
      if (existsSync(manifest) && !existsSync(join(plugin, `.${NEW}-plugin`)))
        renameSync(manifest, join(plugin, `.${NEW}-plugin`))
    }
    for (const stale of [`${OLD}.pid`]) rmSync(join(home, stale), { force: true })
  }

  const encode = (path: string): string => path.replace(/[^a-zA-Z0-9]/g, '-')
  const prefixes = homes.map(
    (home) => [encode(join(home.replace(to, from), 'worktrees')) + '-', encode(join(home, 'worktrees')) + '-'] as const,
  )
  for (const config of claudeDirs(p.home, homes)) {
    const projects = join(config, 'projects')
    for (const name of names(projects)) {
      const found = prefixes.find(([old]) => name.startsWith(old))
      if (!found) continue
      const target = join(projects, found[1] + name.slice(found[0].length))
      if (!existsSync(target)) renameSync(join(projects, name), target)
      else
        for (const entry of names(join(projects, name)))
          if (!existsSync(join(target, entry))) renameSync(join(projects, name, entry), join(target, entry))
    }
  }

  const builtIn = join(newData, 'providers', 'antigravity', 'default')
  const earliest = join(p.home, `.${OLD}-antigravity`)
  if (existsSync(earliest) && !existsSync(builtIn)) {
    mkdirSync(dirname(builtIn), { recursive: true })
    renameSync(earliest, builtIn)
    done.push(`${earliest} → ${builtIn}`)
  }
  for (const dir of [...children(join(newData, 'providers', 'antigravity')), ...providerDirs(homes, 'GEMINI_HOME')]) {
    for (const mark of ['auth', 'models']) {
      const old = join(dir, 'antigravity-acp', `${OLD}-${mark}.json`)
      const now = join(dir, 'antigravity-acp', `${NEW}-${mark}.json`)
      if (isFile(old) && !existsSync(now)) renameSync(old, now)
    }
  }

  for (const log of [`${OLD}.log`, `${OLD}.log.1`]) {
    const old = join(newData, log)
    if (isFile(old)) renameSync(old, join(newData, log.replace(OLD, NEW)))
  }
  rmSync(join(newData, `${OLD}-mcp.mjs`), { force: true })
  rmSync(join(newData, MOVING), { force: true })
  return done
}

export function renameBundle(executable: string): string | null {
  const bundle = dirname(dirname(dirname(executable)))
  if (basename(bundle) !== 'Sophon.app') return null
  const target = join(dirname(bundle), 'Aries.app')
  if (existsSync(target)) return null
  try {
    renameSync(bundle, target)
    return target
  } catch {
    return null
  }
}

function serviceHomes(data: string): string[] {
  return [join(data, 'service'), ...children(join(data, 'spaces'))].filter((home) => existsSync(home))
}

function jsonFiles(dir: string): string[] {
  const skip = new Set([
    'worktrees',
    'plugins',
    'providers',
    'sent-pictures',
    'uploads',
    'cache',
    'bin',
    'node_modules',
    '.git',
  ])
  const out: string[] = []
  for (const name of names(dir)) {
    const path = join(dir, name)
    if (isDir(path)) {
      if (!skip.has(name)) out.push(...jsonFiles(path))
    } else if (/\.jsonl?$/.test(name)) out.push(path)
  }
  return out
}

function claudeDirs(home: string, homes: string[]): string[] {
  return [...new Set([join(home, '.claude'), ...providerDirs(homes, 'CLAUDE_CONFIG_DIR')])]
}

function providerDirs(homes: string[], variable: string): string[] {
  const dirs: string[] = []
  for (const home of homes) {
    try {
      const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as {
        providers?: Record<string, { env?: Record<string, unknown> }>
      }
      for (const provider of Object.values(config.providers ?? {})) {
        const dir = provider?.env?.[variable]
        if (typeof dir === 'string' && dir) dirs.push(dir)
      }
    } catch {}
  }
  return dirs
}

function names(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

const children = (dir: string): string[] =>
  names(dir)
    .map((name) => join(dir, name))
    .filter(isDir)

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function gitRunner(args: string[]): void {
  spawnSync('git', args, { stdio: 'ignore', timeout: 20_000 })
}
