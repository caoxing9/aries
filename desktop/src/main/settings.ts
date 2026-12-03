// What Settings asks of the main process: Aries's folder and the
// service's log, the settings file (`settings.json`: the look's keys, see
// `SETTINGS_KEYS`; watched, so an edit there shows at once), the pictures of sent messages kept for phones,
// the agents' CLIs (how each was installed, its newest version, updating
// and installing it), and the CLIs the service does not find.

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BrowserWindow, ipcMain, shell } from 'electron'
import { dataDir, dataPath, readJson, writePrivate } from './bridge/files'
import { serviceHome } from './service'

// ---------------------------------------------------------------------------
// The settings file: `~/.aries/settings.json`, whose other keys stay as they are.
// It is the look's source: Settings writes what it changes there, and an
// edit made there by hand is sent to the page as soon as it is saved.

const SETTINGS_KEYS = [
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

function readSettingsFile(): Record<string, unknown> {
  const v = readJson(settingsFile())
  const out: Record<string, unknown> = {}
  if (v && typeof v === 'object') for (const k of SETTINGS_KEYS) if (k in v) out[k] = (v as Record<string, unknown>)[k]
  return out
}

function writeSettingsFile(patch: unknown): void {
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
  execFile('/usr/bin/open', ['-t', settingsFile()], () => {})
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

export function installOf(real: string): Install | null {
  if (real.includes('/.local/share/claude/versions/')) return { kind: 'claude-native' }
  const after = (marker: string): string | null => {
    const i = real.indexOf(marker)
    if (i < 0) return null
    const first = real.slice(i + marker.length).split('/')[0]
    return first || null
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
    real.includes('/.local/share/antigravity/')
  ) {
    return { kind: 'agy-native' }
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
function tool(name: string): string {
  const dirs = [...(process.env.PATH ?? '').split(':').filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin']
  return dirs.map((d) => join(d, name)).find((p) => existsSync(p)) ?? name
}

function run(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeout = 600_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { env, timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const text = `${stdout}${stderr}`
        const last = text
          .split('\n')
          .reverse()
          .find((l) => l.trim())
        reject(new Error(last?.trim() || error.message))
      } else resolve(String(stdout))
    })
  })
}

/** `2.1.321 (Claude Code)`, `codex-cli 0.171.0-alpha.13.2`, `v1.2.3`: the version alone. */
export function versionOf(text: string): string | null {
  return (
    text.split(/[\s()v-]/).find((w) => w.split('.').length >= 2 && w.split('.').every((n) => /^\d+$/.test(n))) ?? null
  )
}

async function latest(i: Install): Promise<string> {
  if (i.kind === 'brew-cask' || i.kind === 'brew-formula' || i.kind === 'agy-native') {
    const kind = i.kind === 'brew-formula' ? '--formula' : '--cask'
    const name = i.kind === 'agy-native' ? 'antigravity-cli' : i.name
    const json = JSON.parse(await run(brew(), ['info', '--json=v2', kind, name], process.env, 30_000))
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
  if (typeof path !== 'string' || !path.startsWith('/')) return { install: null, command: null, latest: null }
  let real = path
  try {
    real = realpathSync(path)
  } catch {
    // as given
  }
  const install = installOf(real)
  // No network under the e2e harness: what it says it is, nothing newer.
  const newest = install && !process.env.ARIES_E2E ? await latest(install).catch(() => null) : null
  return { install, command: install ? commandLine(install) : null, latest: newest }
}

async function updateAgent(path: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  if (typeof path !== 'string' || !path.startsWith('/')) return { ok: false, error: 'no such program' }
  let real = path
  try {
    real = realpathSync(path)
  } catch {
    // as given
  }
  const install = installOf(real)
  if (!install) return { ok: false, error: 'Aries does not know how it was installed' }
  const [program, args] =
    install.kind === 'claude-native' || install.kind === 'agy-native'
      ? [path, ['update']]
      : install.kind === 'brew-cask'
        ? [brew(), ['upgrade', '--cask', install.name]]
        : install.kind === 'brew-formula'
          ? [brew(), ['upgrade', install.name]]
          : [tool('npm'), ['install', '-g', `${install.name}@latest`]]
  try {
    await run(program, args, { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1' })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

/** The agents' own installers, each into `~/.local/bin`. */
async function installAgent(provider: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const home = homedir()
  const bin = join(home, '.local/bin')
  let script: string
  let program = provider
  if (provider === 'claude') script = 'curl -fsSL --retry 3 https://claude.ai/install.sh | bash'
  else if (provider === 'grok') script = 'curl -fsSL --retry 3 https://x.ai/cli/unified/install.sh | bash'
  else if (provider === 'antigravity') {
    script = 'curl -fsSL --retry 3 https://antigravity.google/cli/install.sh | bash'
    program = 'agy'
  } else if (provider === 'codex') {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    script =
      `set -e; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; ` +
      `curl -fsSL --retry 3 -o "$T/codex.tar.gz" https://github.com/openai/codex/releases/latest/download/codex-${arch}-apple-darwin.tar.gz; ` +
      `tar -xzf "$T/codex.tar.gz" -C "$T"; ` +
      `F=$(find "$T" -type f -name 'codex*' ! -name '*.tar.gz' | head -n 1); [ -n "$F" ]; ` +
      `mkdir -p "${bin}"; install -m 755 "$F" "${bin}/codex"`
  } else return { ok: false, error: 'Aries does not install this agent' }
  try {
    // Its own shell, for an installer that puts `~/.local/bin` on its `PATH`.
    const shell = process.env.SHELL ?? '/bin/zsh'
    await run('/bin/bash', ['-c', script], { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, SHELL: shell })
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
  if (!existsSync(join(bin, String(program)))) return { ok: false, error: `the installer left no ${program} in ${bin}` }
  return { ok: true }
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

// ---------------------------------------------------------------------------

export function registerSettings(): void {
  lastWritten = readText(settingsFile())
  watchSettingsFile()
  ipcMain.handle('settings:fonts', () => fontFamilies())
  ipcMain.handle('settings:file', () => readSettingsFile())
  ipcMain.handle('settings:writeFile', (_event, patch: unknown) => writeSettingsFile(patch))
  ipcMain.handle('settings:openFile', () => openSettingsFile())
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
  ipcMain.handle('settings:installAgent', (_event, provider: unknown) => installAgent(provider))
  ipcMain.handle('settings:cliPatch', (_event, provider: unknown, unavailable: unknown, command: unknown) =>
    typeof provider === 'string' ? cliPatch(provider, unavailable === true, command) : null,
  )
}
