// What Settings asks of the main process: Aries's folder and the
// service's log, the settings file (`settings.json`: the look's keys, see
// `SETTINGS_KEYS`; watched, so an edit there shows at once), the pictures of sent messages kept for phones,
// the agents' CLIs (how each was installed, its newest version, updating it),
// and the CLIs the service does not find.

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { BrowserWindow, ipcMain, net, shell } from 'electron'
import { type EndpointModels, modelIdsOf, modelListUrls } from '../shared/endpointModels'
import { dataDir, dataPath, readJson, writePrivate } from './bridge/files'
import { serviceHome } from './service'

// ---------------------------------------------------------------------------
// The settings file: `~/.aries/settings.json`, whose other keys stay as they are.
// It is the look's source: Settings writes what it changes there, and an
// edit made there by hand is sent to the page as soon as it is saved.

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

/** The file as Aries last wrote it: its own writes are not news to the page. */
let lastWritten: string | null = null

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

export function readSettingsFile(): Record<string, unknown> {
  const v = readJson(settingsFile())
  const out: Record<string, unknown> = {}
  if (v && typeof v === 'object') for (const k of SETTINGS_KEYS) if (k in v) out[k] = (v as Record<string, unknown>)[k]
  return out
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
}

/**
 * Watches the file's folder (editors save by replacing the file) and sends
 * the page the file's keys when it changes, a moment after the last write.
 */
function watchSettingsFile(): void {
  let timer: ReturnType<typeof setTimeout> | null = null
  const changed = () => {
    timer = null
    const text = readText(settingsFile())
    if (text === null || text === lastWritten) return
    lastWritten = text
    const keys = readSettingsFile()
    for (const w of BrowserWindow.getAllWindows())
      if (!w.isDestroyed()) w.webContents.send('settings:fileChanged', keys)
  }
  try {
    watch(dataDir(), (_event, name) => {
      if (name && name.toString() !== 'settings.json') return
      if (timer) clearTimeout(timer)
      timer = setTimeout(changed, 150)
    }).on('error', () => {})
  } catch {
    // No folder yet: Settings still writes it, and reads it at each start.
  }
}

function openSettingsFile(): void {
  if (!existsSync(settingsFile())) writePrivate(settingsFile(), {})
  if (process.platform === 'darwin') execFile('/usr/bin/open', ['-t', settingsFile()], () => {})
  else void shell.openPath(settingsFile())
}

function openServiceConfigFile(): void {
  const file = join(serviceHome(), 'config.json')
  if (!existsSync(file)) writePrivate(file, {})
  if (process.platform === 'darwin') execFile('/usr/bin/open', ['-t', file], () => {})
  else void shell.openPath(file)
}

// ---------------------------------------------------------------------------
// Storage: the pictures of sent messages (`bridge/pictures.ts`)

function sizeOf(path: string): { count: number; bytes: number } {
  let count = 0
  let bytes = 0
  try {
    for (const name of readdirSync(path)) {
      try {
        const s = statSync(join(path, name))
        if (s.isFile()) {
          count++
          bytes += s.size
        }
      } catch {
        // gone meanwhile
      }
    }
  } catch {
    // none yet
  }
  return { count, bytes }
}

// ---------------------------------------------------------------------------
// The agents' CLIs: how each was installed, by where its binary really is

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
  // Windows' `\` as `/`, so one set of markers reads both.
  const real = path.replace(/\\/g, '/')
  if (real.includes('/.local/share/claude/versions/')) return { kind: 'claude-native' }
  // Windows: Claude Code's native installer copies itself to `~\.local\bin`.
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
    // Windows: `%LOCALAPPDATA%\agy\bin\agy.exe`.
    real.endsWith('/agy/bin/agy.exe')
  ) {
    return { kind: 'agy-native' }
  }
  return null
}

/** Resolves `path` to how it was installed, following symlinks and small Homebrew cask wrapper scripts. */
export function resolveInstall(path: string): Install | null {
  let real = path
  try {
    real = realpathSync(path)
  } catch {
    // as given
  }
  const direct = installOf(real)
  if (direct) return direct
  // Homebrew casks using `command_wrapper` (e.g. antigravity-cli) place a small shell shim in `bin/` instead of symlinking into `Caskroom/`;
  // npm on Windows a small `.cmd` shim, not a link, that names its package's folder.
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
  } catch {
    // unreadable or gone
  }
  return null
}

/** What one runs by hand to update it. */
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
/**
 * The npm to update the package the CLI at `path` (in truth `real`) came in, and the folder that copy is under.
 * An app opened from the Dock has no shell's `PATH`, so a version manager's npm (nvm, fnm, volta) is not on it:
 * the one beside the package comes first, then the CLI's own folder, `PATH`, and where such tools are installed.
 */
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

/** An npm package's name, as `npm install` takes it and nothing more. */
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

/** `2.1.321 (Claude Code)`, `codex-cli 0.171.0-alpha.13.2`, `1.5.25,4542227695927296`, `v1.2.3`: the version alone. */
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
  /** Its command line, to run by hand. */
  command: string | null
  latest: string | null
}

async function agentCli(path: unknown): Promise<AgentCli> {
  if (typeof path !== 'string' || !isAbsolute(path)) return { install: null, command: null, latest: null }
  const install = resolveInstall(path)
  // No network under the e2e harness: what it says it is, nothing newer.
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
  } catch {
    // as given
  }
  // Windows keeps npm on the `PATH` every app has; elsewhere it is looked for.
  const found = install.kind === 'npm' && process.platform !== 'win32' ? npmFor(path, real) : null
  if (found && !found.npm) return { ok: false, error: 'npm was not found' }
  const [program, args]: [string, string[]] =
    // npm is `npm.cmd` on Windows, which Node runs only through `cmd`.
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
                // The copy Aries runs, not whichever one this npm installs to by default.
                ['install', '-g', ...(found?.prefix ? ['--prefix', found.prefix] : []), `${install.name}@latest`],
              ]
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1' }
    // npm is a script that asks `env` for `node`, which lives beside it.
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

// ---------------------------------------------------------------------------
// The CLIs the service does not find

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

/** Where the desktop apps keep the CLIs they run. */
function places(provider: string, home: string): string[] {
  if (provider === 'claude') return [join(home, 'Library/Application Support/Claude/claude-code')]
  if (provider === 'codex')
    return ['/Applications', join(home, 'Applications')].flatMap((apps) =>
      ['ChatGPT.app', 'Codex.app'].map((app) => join(apps, app, 'Contents/Resources')),
    )
  return []
}

/** The folders a CLI installed on its own goes to that a login shell's `PATH` may lack. */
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

/** Whether `bin` is the CLI a desktop app carries, not one installed on its own. */
const inAnApp = (provider: string, bin: string, home = homedir()): boolean =>
  places(provider, home).some((p) => bin.startsWith(`${p}/`))

/**
 * The patch that points the service at a CLI it does not find, or follows
 * the app's CLI to its new version; `null` when nothing is to change.
 * `command`: the provider's `command` in the config now.
 */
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

// ---------------------------------------------------------------------------
// The fonts installed (AppKit's families)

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

/**
 * The models an API endpoint lists, asked from this computer with the key
 * about to be saved: both ways of sending it, since a gateway reads either.
 */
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
        // The key was refused: the other addresses would refuse it too.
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

// ---------------------------------------------------------------------------

export function registerSettings(): void {
  lastWritten = readText(settingsFile())
  watchSettingsFile()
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
  ipcMain.handle('settings:clearPictures', () => rmSync(dataPath('sent-pictures'), { recursive: true, force: true }))
  ipcMain.handle('settings:agentCli', (_event, path: unknown) => agentCli(path))
  ipcMain.handle('settings:updateAgent', (_event, path: unknown) => updateAgent(path))
  ipcMain.handle('settings:endpointModels', (_event, base: unknown, endpoint: unknown, key: unknown) =>
    endpointModels(base, endpoint, key),
  )
  ipcMain.handle('settings:cliPatch', (_event, provider: unknown, unavailable: unknown, command: unknown) =>
    typeof provider === 'string' ? cliPatch(provider, unavailable === true, command) : null,
  )
}
