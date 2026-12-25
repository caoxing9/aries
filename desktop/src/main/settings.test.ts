import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ExecCall = {
  program: string
  args: string[]
  env: NodeJS.ProcessEnv | undefined
}
const execCalls: ExecCall[] = []
let execReply: (program: string, args: string[]) => string = () => ''
const sentMessages: { channel: string; args: unknown[] }[] = []

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => tmpdir() },
  ipcMain: { handle: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}))

vi.mock('./window', () => ({
  sendToAll: (channel: string, ...args: unknown[]) => {
    sentMessages.push({ channel, args })
  },
}))

vi.mock('node:child_process', () => ({
  execFile: (
    program: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv } | undefined,
    cb: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    execCalls.push({ program, args, env: options?.env })
    cb(null, execReply(program, args), '')
  },
}))

import {
  ANTIGRAVITY_MANIFEST_BASE,
  antigravityManifestTarget,
  commandLine,
  findCli,
  installOf,
  latest,
  npmFor,
  readSettingsFile,
  resolveInstall,
  stopWatchingSettingsFile,
  updateAgent,
  versionOf,
  watchSettingsFile,
  writeSettingsFile,
} from './settings'

const roots: string[] = []
beforeEach(() => {
  execCalls.length = 0
  sentMessages.length = 0
  execReply = () => ''
})
afterEach(() => {
  stopWatchingSettingsFile()
  vi.unstubAllGlobals()
  roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
})

describe('settings CLI install detection', () => {
  it('recognizes native agy, native claude, brew, and npm installs', () => {
    expect(installOf('/Users/me/.local/bin/agy')).toEqual({ kind: 'agy-native' })
    expect(installOf('/Users/me/.local/share/antigravity/bin/agy')).toEqual({ kind: 'agy-native' })
    expect(installOf('/opt/homebrew/Caskroom/antigravity-cli/1.5.21/agy')).toEqual({
      kind: 'brew-cask',
      name: 'antigravity-cli',
    })
    expect(installOf('/opt/homebrew/Caskroom/--force/1.0/agy')).toBeNull()
    expect(installOf('/Users/me/.local/share/claude/versions/2.1.321')).toEqual({ kind: 'claude-native' })
    expect(installOf('/opt/homebrew/Cellar/codex/0.1.0/bin/codex')).toEqual({ kind: 'brew-formula', name: 'codex' })
    expect(installOf('/opt/homebrew/Cellar/-bad/0.1.0/bin/codex')).toBeNull()
    expect(installOf('/usr/local/lib/node_modules/@openai/codex/bin/codex')).toEqual({
      kind: 'npm',
      name: '@openai/codex',
    })
  })

  it("recognizes the Windows installs: native claude and agy, npm, and npm's .cmd shims", () => {
    expect(installOf('C:\\Users\\me\\.local\\bin\\claude.exe')).toEqual({ kind: 'claude-native' })
    expect(installOf('C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe')).toEqual({ kind: 'agy-native' })
    expect(installOf('C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js')).toEqual({
      kind: 'npm',
      name: '@openai/codex',
    })
    const dir = mkdtempSync(join(tmpdir(), 'aries-npm-shim-'))
    roots.push(dir)
    const shim = join(dir, 'gemini.cmd')
    writeFileSync(
      shim,
      ['@ECHO off', 'SET dp0=%~dp0', '"%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*'].join(
        '\r\n',
      ),
    )
    expect(resolveInstall(shim)).toEqual({ kind: 'npm', name: '@google/gemini-cli' })
  })

  it('recognizes Homebrew cask command_wrapper scripts on disk and ignores comments or option-like tokens', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-cask-wrapper-'))
    roots.push(dir)
    const wrapper = join(dir, 'agy')
    writeFileSync(
      wrapper,
      [
        '#!/bin/sh',
        '# Migrated from /opt/homebrew/Caskroom/old-cask/1.0/agy',
        'export AGY_CLI_DISABLE_AUTO_UPDATE="true"',
        'exec \'/opt/homebrew/Caskroom/antigravity-cli/1.5.25,4542227695927296/antigravity\' "$@"',
      ].join('\n'),
    )
    expect(resolveInstall(wrapper)).toEqual({ kind: 'brew-cask', name: 'antigravity-cli' })

    const commentOnly = join(dir, 'comment-only')
    writeFileSync(
      commentOnly,
      [
        '#!/bin/sh',
        '# /opt/homebrew/Caskroom/antigravity-cli/1.5.25/antigravity',
        'exec /usr/local/bin/other "$@"',
      ].join('\n'),
    )
    expect(resolveInstall(commentOnly)).toBeNull()

    const optionToken = join(dir, 'option-token')
    writeFileSync(optionToken, ['#!/bin/sh', 'exec \'/opt/homebrew/Caskroom/--force/1.0/antigravity\' "$@"'].join('\n'))
    expect(resolveInstall(optionToken)).toBeNull()

    const plain = join(dir, 'not-a-script')
    writeFileSync(plain, "exec '/opt/homebrew/Caskroom/antigravity-cli/1.5.25/antigravity'")
    expect(resolveInstall(plain)).toBeNull()
  })

  it('produces the right manual update command line', () => {
    expect(commandLine({ kind: 'agy-native' })).toBe('agy update')
    expect(commandLine({ kind: 'claude-native' })).toBe('claude update')
    expect(commandLine({ kind: 'brew-cask', name: 'antigravity-cli' })).toBe('brew upgrade --cask antigravity-cli')
  })

  it('extracts semantic versions including Homebrew cask version,build strings and finds native agy on macOS', () => {
    expect(versionOf('agy 1.5.21')).toBe('1.5.21')
    expect(versionOf('1.5.25,4542227695927296')).toBe('1.5.25')
    expect(versionOf('2.1.321 (Claude Code)')).toBe('2.1.321')
    if (process.platform === 'darwin') {
      const home = mkdtempSync(join(tmpdir(), 'aries-find-cli-'))
      roots.push(home)
      const bin = join(home, '.local/bin/agy')
      mkdirSync(join(home, '.local/bin'), { recursive: true })
      writeFileSync(bin, '#!/bin/sh\n')
      expect(findCli('antigravity', home)).toBe(bin)
    }
  })

  it('maps platforms to Antigravity manifest targets', () => {
    expect(antigravityManifestTarget('darwin', 'arm64', false)).toBe('darwin_arm64')
    expect(antigravityManifestTarget('darwin', 'x64', false)).toBe('darwin_amd64')
    expect(antigravityManifestTarget('linux', 'x64', false)).toBe('linux_amd64')
    expect(antigravityManifestTarget('linux', 'arm64', true)).toBe('linux_arm64_musl')
    expect(antigravityManifestTarget('win32', 'x64', false)).toBe('windows_amd64')
    expect(antigravityManifestTarget('freebsd', 'x64', false)).toBeNull()
    expect(antigravityManifestTarget('darwin', 'ia32', false)).toBeNull()
  })

  it('fetches the latest native agy version from the official Antigravity manifest', async () => {
    const target = antigravityManifestTarget()
    expect(target).not.toBeNull()
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        version: '1.5.27',
        url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.27-123/darwin-arm/cli_mac_arm64.tar.gz',
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(latest({ kind: 'agy-native' })).resolves.toBe('1.5.27')
    expect(fetchMock).toHaveBeenCalledWith(
      `${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(execCalls).toHaveLength(0)
  })

  it('parses Homebrew cask version,build strings when checking brew-cask latest', async () => {
    execReply = () => JSON.stringify({ casks: [{ version: '1.5.25,4542227695927296' }] })
    await expect(latest({ kind: 'brew-cask', name: 'antigravity-cli' })).resolves.toBe('1.5.25')
    expect(execCalls[0]?.args).toEqual(['info', '--json=v2', '--cask', 'antigravity-cli'])
  })

  it('rejects when the Antigravity manifest returns an error or missing version', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    await expect(latest({ kind: 'agy-native' })).rejects.toThrow('antigravity manifest: 503')

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ version: 'invalid' }) }))
    await expect(latest({ kind: 'agy-native' })).rejects.toThrow('no version in Antigravity manifest')
  })

  it('strips AGY_CLI_DISABLE_AUTO_UPDATE variants for native agy update without mutating process.env', async () => {
    const prevUpper = process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    const prevMixed = process.env.Agy_Cli_Disable_Auto_Update
    process.env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
    process.env.Agy_Cli_Disable_Auto_Update = '1'
    try {
      const result = await updateAgent('/Users/me/.local/bin/agy')
      expect(result).toEqual({ ok: true })
      expect(execCalls).toHaveLength(1)
      expect(execCalls[0].program).toBe('/Users/me/.local/bin/agy')
      expect(execCalls[0].args).toEqual(['update'])
      expect(execCalls[0].env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined()
      expect(execCalls[0].env?.Agy_Cli_Disable_Auto_Update).toBeUndefined()
      expect(process.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
      expect(process.env.Agy_Cli_Disable_Auto_Update).toBe('1')
    } finally {
      if (prevUpper === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
      else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = prevUpper
      if (prevMixed === undefined) delete process.env.Agy_Cli_Disable_Auto_Update
      else process.env.Agy_Cli_Disable_Auto_Update = prevMixed
    }
  })

  it.skipIf(process.platform === 'win32')(
    "updates an npm CLI with the npm beside it, which the app's PATH lacks, into the copy Aries runs",
    async () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'aries-npm-')))
      roots.push(home)
      const prefix = join(home, '.nvm/versions/node/v22.1.0')
      const pkg = join(prefix, 'lib/node_modules/@deepseek-ai/dsh/lib')
      mkdirSync(pkg, { recursive: true })
      mkdirSync(join(prefix, 'bin'), { recursive: true })
      writeFileSync(join(pkg, 'bin.js'), '')
      writeFileSync(join(prefix, 'bin/npm'), '')
      symlinkSync(join(pkg, 'bin.js'), join(prefix, 'bin/dsh'))
      const prev = process.env.PATH
      process.env.PATH = '/usr/bin'
      try {
        expect(await updateAgent(join(prefix, 'bin/dsh'))).toEqual({ ok: true })
        expect(execCalls).toHaveLength(1)
        expect(execCalls[0].program).toBe(join(prefix, 'bin/npm'))
        expect(execCalls[0].args).toEqual(['install', '-g', '--prefix', prefix, '@deepseek-ai/dsh@latest'])
        expect(execCalls[0].env?.PATH).toBe([join(prefix, 'bin'), '/usr/bin'].join(delimiter))
        expect(process.env.PATH).toBe('/usr/bin')
      } finally {
        process.env.PATH = prev
      }
    },
  )

  it.skipIf(process.platform === 'win32')('finds npm for a copy whose own folder has none', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aries-npm-')))
    roots.push(home)
    const node = join(home, '.volta/bin')
    mkdirSync(node, { recursive: true })
    writeFileSync(join(node, 'npm'), '')
    const prev = process.env.PATH
    process.env.PATH = join(home, 'nothing')
    try {
      const real = join(home, '.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js')
      expect(npmFor(join(home, '.local/bin/dsh'), real, home)).toEqual({
        npm: join(node, 'npm'),
        prefix: join(home, '.local'),
      })
    } finally {
      process.env.PATH = prev
    }
  })

  it('persists turnDuration in settings.json across unrelated edits and resets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-settings-file-'))
    roots.push(dir)
    const prev = process.env.ARIES_DATA_DIR
    process.env.ARIES_DATA_DIR = dir
    try {
      writeSettingsFile({ turnDuration: 'top-right' })
      expect(readSettingsFile()).toEqual({ turnDuration: 'top-right' })

      writeSettingsFile({ compact: true })
      expect(readSettingsFile()).toEqual({ turnDuration: 'top-right', compact: true })

      writeSettingsFile({ turnDuration: null })
      expect(readSettingsFile()).toEqual({ compact: true })
    } finally {
      if (prev === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prev
    }
  })

  it('keeps watching settings.json across rename+change atomic saves and delete/recreate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-settings-watch-'))
    roots.push(dir)
    const prev = process.env.ARIES_DATA_DIR
    process.env.ARIES_DATA_DIR = dir
    const file = join(dir, 'settings.json')
    try {
      writeFileSync(file, JSON.stringify({ compact: false }))
      watchSettingsFile()

      const tmp = join(dir, 'settings.tmp.json')
      writeFileSync(tmp, JSON.stringify({ compact: true }))
      renameSync(tmp, file)
      await new Promise((r) => setTimeout(r, 20))
      writeFileSync(file, JSON.stringify({ compact: true, fontSize: 15 }))

      await vi.waitFor(
        () => {
          expect(sentMessages.at(-1)).toEqual({
            channel: 'settings:fileChanged',
            args: [{ compact: true, fontSize: 15 }],
          })
        },
        { timeout: 3000 },
      )

      writeFileSync(file, JSON.stringify({ compact: true, fontSize: 16 }))
      await vi.waitFor(
        () => {
          expect(sentMessages.at(-1)).toEqual({
            channel: 'settings:fileChanged',
            args: [{ compact: true, fontSize: 16 }],
          })
        },
        { timeout: 3000 },
      )

      unlinkSync(file)
      await new Promise((r) => setTimeout(r, 250))

      writeFileSync(file, JSON.stringify({ compact: false, fontSize: 18 }))
      await vi.waitFor(
        () => {
          expect(sentMessages.at(-1)).toEqual({
            channel: 'settings:fileChanged',
            args: [{ compact: false, fontSize: 18 }],
          })
        },
        { timeout: 3000 },
      )

      writeFileSync(file, JSON.stringify({ compact: false, fontSize: 19 }))
      await vi.waitFor(
        () => {
          expect(sentMessages.at(-1)).toEqual({
            channel: 'settings:fileChanged',
            args: [{ compact: false, fontSize: 19 }],
          })
        },
        { timeout: 3000 },
      )
    } finally {
      stopWatchingSettingsFile()
      if (prev === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prev
    }
  })
})
