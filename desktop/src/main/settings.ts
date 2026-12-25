import { execFile } from 'node:child_process'
import {
  existsSync,
  type FSWatcher,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
} from 'node:fs'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { app, ipcMain, net, shell } from 'electron'
import { type EndpointModels, modelIdsOf, modelListUrls } from '../shared/endpointModels'
import { dataDir, dataPath, readJson, writePrivate } from './bridge/files'
import { serviceHome } from './service'
import { sendToAll } from './window'

export const SETTINGS_KEYS = [
  'appearance',
  'colorTheme',
  'accentColor',
  'backgroundColor',
  'bubbleColor',
  'fontFamily',
  'monoFontFamily',
  'fontSize',
  'contentWidth',
  'contentWidthPercent',
  'compact',
  'tableLines',
  'sidebarTone',
  'linkColor',
  'codeTheme',
  'readFont',
  'messageSize',
  'codeSize',
  'lineHeight',
  'paragraph',
  'bubbleStyle',
  'bubbleSide',
  'bubbleRadius',
  'tableZebra',
  'timestamps',
  'turnDuration',
  'radius',
  'composerShape',
  'vibrancy',
  'motion',
] as const
const settingsFile = (): string => dataPath('settings.json')

let lastWritten: string | null = null
let settingsWatcher: FSWatcher | null = null
let settingsTimer: ReturnType<typeof setTimeout> | null = null
let watchingSettings = false
let settingsNeedsReattach = false

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function parseSettingsKeys(v: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (v && typeof v === 'object') for (const k of SETTINGS_KEYS) if (k in v) out[k] = (v as Record<string, unknown>)[k]
  return out
}

export function readSettingsFile(): Record<string, unknown> {
  return parseSettingsKeys(readJson(settingsFile()))
}

export function writeSettingsFile(patch: unknown): void {
  if (!patch || typeof patch !== 'object') return
  const now = readJson(settingsFile())
  const next: Record<string, unknown> = now && typeof now === 'object' ? { ...(now as Record<string, unknown>) } : {}
  for (const k of SETTINGS_KEYS) {
    if (!(k in patch)) continue
    const value = (patch as Record<string, unknown>)[k]
    if (value === null || value === undefined) delete next[k]
    else next[k] = value
  }
  const text = `${JSON.stringify(next, null, 2)}\n`
  if (text === readText(settingsFile())) return
  lastWritten = text
  writePrivate(settingsFile(), text)
  if (watchingSettings && !settingsWatcher) attachSettingsWatcher()
}

export function stopWatchingSettingsFile(): void {
  watchingSettings = false
  settingsNeedsReattach = false
  if (settingsTimer) clearTimeout(settingsTimer)
  settingsTimer = null
  settingsWatcher?.close()
  settingsWatcher = null
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function attachSettingsWatcher(): void {
  settingsWatcher?.close()
  settingsWatcher = null
  settingsNeedsReattach = false
  const file = settingsFile()
  const dir = dirname(file)
  const changed = async () => {
    settingsTimer = null
    const reattach = settingsNeedsReattach
    settingsNeedsReattach = false
    let text: string | null = null
    try {
      text = await readFile(file, 'utf8')
    } catch {}
    if (!watchingSettings) return
    if (reattach) attachSettingsWatcher()
    if (text === null) {
      lastWritten = null
      return
    }
    if (text === lastWritten) return
    lastWritten = text
    try {
      sendToAll('settings:fileChanged', parseSettingsKeys(JSON.parse(text)))
    } catch {}
  }
  const schedule = (reattach: boolean) => {
    if (reattach) settingsNeedsReattach = true
    if (settingsTimer) clearTimeout(settingsTimer)
    settingsTimer = setTimeout(() => void changed(), 150)
  }
  if (isSymlink(file)) {
    try {
      const watcher = watch(file, (event) => {
        schedule(event === 'rename')
      })
      watcher.on('error', () => {
        if (settingsWatcher === watcher) {
          watcher.close()
          settingsWatcher = null
        }
      })
      settingsWatcher = watcher
    } catch {}
    return
  }
  if (!existsSync(dir)) return
  try {
    const watcher = watch(dir, (_event, filename) => {
      if (filename && filename !== 'settings.json') return
      schedule(isSymlink(file))
    })
    watcher.on('error', () => {
      if (settingsWatcher === watcher) {
        watcher.close()
        settingsWatcher = null
      }
    })
    settingsWatcher = watcher
  } catch {}
}

export function watchSettingsFile(): void {
  lastWritten = readText(settingsFile())
  watchingSettings = true
  attachSettingsWatcher()
}

function openSettingsFile(): void {
  if (!existsSync(settingsFile())) {
    writePrivate(settingsFile(), {})
    if (watchingSettings && !settingsWatcher) attachSettingsWatcher()
  }
  if (process.platform === 'darwin') execFile('/usr/bin/open', ['-t', settingsFile()], () => {})
  else void shell.openPath(settingsFile())
}

function openServiceConfigFile(): void {
  const file = join(serviceHome(), 'config.json')
  if (!existsSync(file)) writePrivate(file, {})
  if (process.platform === 'darwin') execFile('/usr/bin/open', ['-t', file], () => {})
  else void shell.openPath(file)
}

async function sizeOf(path: string): Promise<{ count: number; bytes: number }> {
  let names: string[]
  try {
    names = await readdir(path)
  } catch {
    return { count: 0, bytes: 0 }
  }
  let count = 0
  let bytes = 0
  const batch = 32
  for (let i = 0; i < names.length; i += batch) {
    const stats = await Promise.all(names.slice(i, i + batch).map((name) => stat(join(path, name)).catch(() => null)))
    for (const s of stats) {
      if (s?.isFile()) {
        count++
        bytes += s.size
      }
    }
  }
  return { count, bytes }
}

export type Install =
  | { kind: 'claude-native' }
  | { kind: 'agy-native' }
  | { kind: 'brew-cask'; name: string }
  | { kind: 'brew-formula'; name: string }
  | { kind: 'npm'; name: string }

const BREW_TOKEN = /^[A-Za-z0-9][A-Za-z0-9@._+-]*$/

function caskFromWrapper(script: string): string | null {
  if (!script.startsWith('#!')) return null
  for (const raw of script.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const execMatch = /^exec\s+(?:--\s+)?(?:'([^']+)'|"([^"]+)"|([^\s'"]+))/.exec(line)
    if (!execMatch) continue
    const target = execMatch[1] ?? execMatch[2] ?? execMatch[3]
    const cask = /\/Caskroom\/([^/\s'"]+)\//.exec(target)?.[1]
    if (cask && BREW_TOKEN.test(cask)) return cask
  }
  return null
}

export function installOf(path: string): Install | null {
  const real = path.replace(/\\/g, '/')
  if (real.includes('/.local/share/claude/versions/')) return { kind: 'claude-native' }
  if (real.endsWith('/.local/bin/claude.exe')) return { kind: 'claude-native' }
  const after = (marker: string): string | null => {
    const i = real.indexOf(marker)
    if (i < 0) return null
    const first = real.slice(i + marker.length).split('/')[0]
    return first && BREW_TOKEN.test(first) ? first : null
  }
  const cask = after('/Caskroom/')
  if (cask) return { kind: 'brew-cask', name: cask }
  const formula = after('/Cellar/')
  if (formula) return { kind: 'brew-formula', name: formula }
  const at = real.lastIndexOf('/node_modules/')
  if (at >= 0) {
    const parts = real.slice(at + '/node_modules/'.length).split('/')
    if (!parts[0]) return null
    const name = parts[0].startsWith('@') ? (parts[1] ? `${parts[0]}/${parts[1]}` : null) : parts[0]
    return name ? { kind: 'npm', name } : null
  }
  if (
    real.endsWith('/.local/bin/agy') ||
    real.includes('/antigravity/bin/agy') ||
    real.includes('/.local/share/antigravity/') ||
    real.endsWith('/agy/bin/agy.exe')
  ) {
    return { kind: 'agy-native' }
  }
  return null
}

export function resolveInstall(path: string): Install | null {
  let real = path
  try {
    real = realpathSync(path)
  } catch {}
  const direct = installOf(real)
  if (direct) return direct
  try {
    const st = statSync(real)
    if (!st.isFile() || st.size > 4096) return null
    const text = readFileSync(real, 'utf8')
    const cask = caskFromWrapper(text)
    if (cask) return { kind: 'brew-cask', name: cask }
    if (/\.(cmd|ps1)$/i.test(real)) {
      const pkg = /[\\/]node_modules[\\/]((?:@[^\\/"\s]+[\\/])?[^\\/"\s]+)/.exec(text)?.[1]
      if (pkg) return installOf(`/node_modules/${pkg.replace(/\\/g, '/')}`)
    }
  } catch {}
  return null
}

export function commandLine(i: Install): string {
  switch (i.kind) {
    case 'claude-native':
      return 'claude update'
    case 'agy-native':
      return 'agy update'
    case 'brew-cask':
      return `brew upgrade --cask ${i.name}`
    case 'brew-formula':
      return `brew upgrade ${i.name}`
    case 'npm':
      return `npm install -g ${i.name}@latest`
  }
}

const brew = (): string => ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((p) => existsSync(p)) ?? 'brew'
export function npmFor(path: string, real: string, home = homedir()): { npm: string | null; prefix: string | null } {
  const at = real.replace(/\\/g, '/').indexOf('/lib/node_modules/')
  const prefix = at > 0 ? real.slice(0, at) : null
  const dirs = [
    ...(prefix ? [join(prefix, 'bin')] : []),
    dirname(path),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    ...installDirs(home),
  ]
  return { npm: dirs.map((d) => join(d, 'npm')).find(isFile) ?? null, prefix }
}

const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

function run(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeout = 600_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      { env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const text = `${stdout}${stderr}`
          const last = text
            .split('\n')
            .reverse()
            .find((l) => l.trim())
          reject(new Error(last?.trim() || error.message))
        } else resolve(String(stdout))
      },
    )
  })
}

export function versionOf(text: string): string | null {
  return (
    text.split(/[\s()v,-]/).find((w) => w.split('.').length >= 2 && w.split('.').every((n) => /^\d+$/.test(n))) ?? null
  )
}

export const ANTIGRAVITY_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'

export function antigravityManifestTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  musl = platform === 'linux' &&
    existsSync(arch === 'arm64' ? '/lib/libc.musl-aarch64.so.1' : '/lib/libc.musl-x86_64.so.1'),
): string | null {
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') return null
  if (arch !== 'x64' && arch !== 'arm64') return null
  const os = platform === 'win32' ? 'windows' : platform
  const cpu = arch === 'x64' ? 'amd64' : 'arm64'
  return `${os}_${cpu}${platform === 'linux' && musl ? '_musl' : ''}`
}

export async function latest(i: Install): Promise<string> {
  if (i.kind === 'agy-native') {
    const target = antigravityManifestTarget()
    if (!target) throw new Error('unsupported platform for Antigravity CLI')
    const res = await fetch(`${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) throw new Error(`antigravity manifest: ${res.status}`)
    const body = (await res.json()) as { version?: unknown } | null
    const v = body?.version
    const version = typeof v === 'string' ? versionOf(v) : null
    if (!version) throw new Error('no version in Antigravity manifest')
    return version
  }
  if (i.kind === 'brew-cask' || i.kind === 'brew-formula') {
    const kind = i.kind === 'brew-formula' ? '--formula' : '--cask'
    const json = JSON.parse(await run(brew(), ['info', '--json=v2', kind, i.name], process.env, 30_000))
    const v = json?.casks?.[0]?.version ?? json?.formulae?.[0]?.versions?.stable
    const version = typeof v === 'string' ? versionOf(v) : null
    if (!version) throw new Error('no version in brew info')
    return version
  }
  const name = i.kind === 'npm' ? i.name : '@anthropic-ai/claude-code'
  const res = await fetch(`https://registry.npmjs.org/${name}/latest`, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`npm: ${res.status}`)
  const v = ((await res.json()) as { version?: unknown }).version
  if (typeof v !== 'string') throw new Error('no version from npm')
  return v
}

export interface AgentCli {
  install: Install | null
  command: string | null
  latest: string | null
}

async function agentCli(path: unknown): Promise<AgentCli> {
  if (typeof path !== 'string' || !isAbsolute(path)) return { install: null, command: null, latest: null }
  const install = resolveInstall(path)
  const newest = install && !process.env.ARIES_E2E ? await latest(install).catch(() => null) : null
  return { install, command: install ? commandLine(install) : null, latest: newest }
}

export async function updateAgent(path: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  if (typeof path !== 'string' || !isAbsolute(path)) return { ok: false, error: 'no such program' }
  const install = resolveInstall(path)
  if (!install) return { ok: false, error: 'Aries does not know how it was installed' }
  if (install.kind === 'npm' && !NPM_NAME.test(install.name)) return { ok: false, error: 'not an npm package' }
  let real = path
  try {
    real = realpathSync(path)
  } catch {}
  const found = install.kind === 'npm' && process.platform !== 'win32' ? npmFor(path, real) : null
  if (found && !found.npm) return { ok: false, error: 'npm was not found' }
  const [program, args]: [string, string[]] =
    install.kind === 'npm' && process.platform === 'win32'
      ? ['cmd.exe', ['/d', '/c', 'npm', 'install', '-g', `${install.name}@latest`]]
      : install.kind === 'claude-native' || install.kind === 'agy-native'
        ? [path, ['update']]
        : install.kind === 'brew-cask'
          ? [brew(), ['upgrade', '--cask', install.name]]
          : install.kind === 'brew-formula'
            ? [brew(), ['upgrade', install.name]]
            : [
                found?.npm ?? 'npm',
                ['install', '-g', ...(found?.prefix ? ['--prefix', found.prefix] : []), `${install.name}@latest`],
              ]
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1' }
    if (found?.npm) env.PATH = [dirname(found.npm), process.env.PATH].filter(Boolean).join(delimiter)
    if (install.kind === 'agy-native') {
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE') delete env[key]
      }
    }
    await run(program, args, env)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

const versionKey = (name: string): number[] => name.split('.').map((p) => Number.parseInt(p, 10) || 0)
const byVersion = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0)
  return 0
}
const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

function places(provider: string, home: string): string[] {
  if (provider === 'claude') return [join(home, 'Library/Application Support/Claude/claude-code')]
  if (provider === 'codex')
    return ['/Applications', join(home, 'Applications')].flatMap((apps) =>
      ['ChatGPT.app', 'Codex.app'].map((app) => join(apps, app, 'Contents/Resources')),
    )
  return []
}

function installDirs(home: string): string[] {
  const dirs = [
    '.local/bin',
    '.claude/local',
    '.npm-global/bin',
    '.bun/bin',
    '.volta/bin',
    'Library/pnpm',
    '.local/share/pnpm',
    '.yarn/bin',
  ].map((d) => join(home, d))
  dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  for (const versions of [
    join(home, '.nvm/versions/node'),
    join(home, '.local/share/fnm/node-versions'),
    join(home, 'Library/Application Support/fnm/node-versions'),
  ]) {
    let nodes: string[] = []
    try {
      nodes = readdirSync(versions)
    } catch {
      continue
    }
    nodes
      .sort((a, b) => byVersion(versionKey(b.replace(/^v/, '')), versionKey(a.replace(/^v/, ''))))
      .forEach((n) => dirs.push(join(versions, n, 'bin'), join(versions, n, 'installation/bin')))
  }
  return dirs
}

export function findCli(provider: string, home = homedir()): string | null {
  if (process.platform !== 'darwin' || (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity'))
    return null
  const binName = provider === 'antigravity' ? 'agy' : provider
  const installed = installDirs(home)
    .map((d) => join(d, binName))
    .find(isFile)
  if (installed) return installed
  if (provider === 'antigravity') return null
  const at = places(provider, home)
  if (provider === 'claude') {
    let names: string[] = []
    try {
      names = readdirSync(at[0])
    } catch {
      return null
    }
    const found = names
      .map((n) => ({
        key: versionKey(n),
        bin: [join(at[0], n, 'claude.app/Contents/MacOS/claude'), join(at[0], n, 'claude')].find(isFile),
      }))
      .filter((v): v is { key: number[]; bin: string } => !!v.bin)
      .sort((a, b) => byVersion(a.key, b.key))
    return found.pop()?.bin ?? null
  }
  return at.flatMap((r) => [join(r, 'codex-cli/bin/codex'), join(r, 'codex')]).find(isFile) ?? null
}

const inAnApp = (provider: string, bin: string, home = homedir()): boolean =>
  places(provider, home).some((p) => bin.startsWith(`${p}/`))

export function cliPatch(
  provider: string,
  unavailable: boolean,
  command: unknown,
): { patch: Record<string, unknown>; bin: string | null; inApp: boolean } | null {
  const home = homedir()
  const binName = provider === 'antigravity' ? 'agy' : provider
  const first =
    Array.isArray(command) && typeof command[0] === 'string' && command[0].startsWith('/')
      ? (command[0] as string)
      : null
  const use = (bin: string) => ({
    patch: { providers: { [provider]: { command: [bin] } } },
    bin,
    inApp: inAnApp(provider, bin, home),
  })
  if (first) {
    const ours =
      places(provider, home).some((p) => first.startsWith(`${p}/`)) ||
      installDirs(home).some((d) => join(d, binName) === first)
    if (!ours || isFile(first)) return null
    const bin = findCli(provider, home)
    return bin ? use(bin) : { patch: { providers: { [provider]: { command: [binName] } } }, bin: null, inApp: false }
  }
  if (!unavailable) return null
  const bin = findCli(provider, home)
  return bin ? use(bin) : null
}

const FONTS_SCRIPT =
  'ObjC.import("AppKit");' +
  'const fams = $.NSFontManager.sharedFontManager.availableFontFamilies.js.map((x) => x.js).filter((f) => !f.startsWith("."));' +
  'JSON.stringify(fams.map((f) => { const font = $.NSFont.fontWithNameSize(f, 12); return { name: f, fixed: !!(font && font.js && font.isFixedPitch) } }))'

let fonts: Promise<{ name: string; fixed: boolean }[]> | null = null

function fontFamilies(): Promise<{ name: string; fixed: boolean }[]> {
  if (process.platform !== 'darwin') return Promise.resolve([])
  fonts ??= run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', FONTS_SCRIPT], process.env, 20_000)
    .then((out) => JSON.parse(out) as { name: string; fixed: boolean }[])
    .catch(() => {
      fonts = null
      return []
    })
  return fonts
}

async function endpointModels(base: unknown, endpoint: unknown, key: unknown): Promise<EndpointModels> {
  if ((base !== 'claude' && base !== 'codex') || typeof endpoint !== 'string' || typeof key !== 'string')
    return { ok: false, error: 'bad request' }
  const urls = modelListUrls(base, endpoint)
  if (!urls.length) return { ok: false, error: 'not a URL' }
  const token = key.trim()
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (token) {
    headers.Authorization = `Bearer ${token}`
    if (base === 'claude') {
      headers['x-api-key'] = token
      headers['anthropic-version'] = '2023-06-01'
    }
  }
  let error = ''
  for (const url of urls) {
    try {
      const res = await net.fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) })
      if (!res.ok) {
        error ||= `HTTP ${res.status}`
        if (res.status === 401 || res.status === 403) break
        continue
      }
      const ids = modelIdsOf(await res.json().catch(() => null))
      if (ids?.length) return { ok: true, ids }
      error ||= 'no model list'
    } catch (e) {
      error ||= e instanceof Error ? e.message : String(e)
    }
  }
  return { ok: false, error: error || 'no model list' }
}

export function registerSettings(): void {
  watchSettingsFile()
  app.on('before-quit', stopWatchingSettingsFile)
  ipcMain.handle('settings:fonts', () => fontFamilies())
  ipcMain.handle('settings:file', () => readSettingsFile())
  ipcMain.handle('settings:writeFile', (_event, patch: unknown) => writeSettingsFile(patch))
  ipcMain.handle('settings:openFile', () => openSettingsFile())
  ipcMain.handle('settings:openServiceConfig', () => openServiceConfigFile())
  ipcMain.handle('settings:openLogs', () => {
    const log = join(serviceHome(), 'service.log')
    if (existsSync(log)) shell.showItemInFolder(log)
    else void shell.openPath(dataDir())
  })
  ipcMain.handle('settings:home', () => homedir())
  ipcMain.handle('settings:storage', () => sizeOf(dataPath('sent-pictures')))
  ipcMain.handle('settings:clearPictures', () => rm(dataPath('sent-pictures'), { recursive: true, force: true }))
  ipcMain.handle('settings:agentCli', (_event, path: unknown) => agentCli(path))
  ipcMain.handle('settings:updateAgent', (_event, path: unknown) => updateAgent(path))
  ipcMain.handle('settings:endpointModels', (_event, base: unknown, endpoint: unknown, key: unknown) =>
    endpointModels(base, endpoint, key),
  )
  ipcMain.handle('settings:cliPatch', (_event, provider: unknown, unavailable: unknown, command: unknown) =>
    typeof provider === 'string' ? cliPatch(provider, unavailable === true, command) : null,
  )
}
