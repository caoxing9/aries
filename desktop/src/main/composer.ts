// What the composer asks of the system:
//
// - The models each agent keeps on this computer (`shared/models.ts`).
// - Dictation: macOS's own, started in the focused field (`startDictation:`
//   to the first responder, as Edit › Start Dictation does); the Web
//   Speech API has no recognizer in Electron.
// - A Terminal window running a command (`claude /hooks`…): a `.command`
//   file opened.
// - `/mcp`: Claude Code's MCP servers for a project, asked of it as a
//   conversation there runs it, and signing in to one: through the Agent
//   SDK when it is at hand (a global install), else with Claude Code's own
//   `/mcp` in a Terminal window.

import { spawn } from 'node:child_process'
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { app, ipcMain, Menu, shell } from 'electron'
import {
  claudeConfigured,
  codexCatalogClient,
  codexCatalogPath,
  codexConfigured,
  type LocalModel,
  parseClaude,
  parseCodex,
  withConfigured,
} from '../shared/models'
import { mcpServers, type McpServer } from '../shared/mcp'
import { serviceEnv } from './service'

const read = (path: string): string => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

function codexDir(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex')
}

export function localModels(provider: string): LocalModel[] | null {
  if (provider === 'claude') {
    const dir = claudeDir()
    const [configured, another] = claudeConfigured(read(join(dir, 'settings.json')))
    let newest: [number, string] | null = null
    try {
      const catalogDir = join(dir, 'cache', 'model-catalog')
      for (const name of readdirSync(catalogDir)) {
        if (!name.endsWith('-cc.json')) continue
        const text = read(join(catalogDir, name))
        let at = 0
        try {
          at = Number((JSON.parse(text) as { fetchedAt?: number }).fetchedAt ?? 0)
        } catch {
          continue
        }
        if (!newest || at > newest[0]) newest = [at, text]
      }
    } catch {
      // No catalog yet.
    }
    return withConfigured(configured, newest ? parseClaude(newest[1]) : null, another)
  }
  if (provider === 'codex') {
    const dir = codexDir()
    const config = read(join(dir, 'config.toml'))
    const catalog = parseCodex(read(codexCatalogPath(config, dir, homedir())))
    const own = codexConfigured(config)
    return withConfigured(own ? [own] : [], catalog, false)
  }
  return null
}

function claudeProgram(): string | null {
  const home = homedir()
  const dirs = [
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.claude', 'local'),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
  ]
  return dirs.map((d) => join(d, 'claude')).find((p) => existsSync(p)) ?? null
}

/** The Agent SDK installed globally, if anywhere. */
function agentSdk(): string | null {
  const home = homedir()
  const roots = [
    '/opt/homebrew/lib/node_modules',
    '/usr/local/lib/node_modules',
    join(home, '.npm-global', 'lib', 'node_modules'),
    join(home, '.bun', 'install', 'global', 'node_modules'),
  ]
  return roots.map((r) => join(r, '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs')).find((p) => existsSync(p)) ?? null
}

/** Opens a Terminal window running `command`. */
export function runInTerminal(command: string): void {
  const path = join(tmpdir(), 'aries-sign-in.command')
  const script = `#!/bin/bash\nclear\necho '${command.replace(/'/g, '')}'\necho\n${command}\necho\necho 'Done: you can close this window and go back to Aries.'\n`
  writeFileSync(path, script)
  chmodSync(path, 0o700)
  void shell.openPath(path)
}

/** The command a Terminal window runs for `claude /<command>` in the project `dir`. */
export const terminalCommand = (dir: string, command: string): string =>
  `cd '${dir.replace(/'/g, "'\\''")}' && claude /${command}`

const SCRIPT = `
const [sdkPath, claude, cwd, server] = process.argv.slice(2);
const sdk = await import(sdkPath);
let release; const hold = new Promise(r => release = r);
async function* prompt() { await hold; }
const q = sdk.query({ prompt: prompt(), options: { cwd, pathToClaudeCodeExecutable: claude } });
const say = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const quit = (code) => { try { release(); } catch {} setTimeout(() => process.exit(code), 50); };
try {
  const http = await import("node:http");
  const port = await new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/callback") { res.writeHead(404); res.end(); return; }
      try {
        await q.mcpSubmitOAuthCallbackUrl(server, "http://127.0.0.1:" + srv.address().port + req.url);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body style='font-family:-apple-system;padding:48px'><h2>Signed in</h2><p>" + server + " is ready. You can close this tab and go back to Aries.</p></body></html>");
        say({ done: true });
      } catch (e) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("Sign-in failed: " + (e && e.message || e));
        say({ error: String(e && e.message || e) });
      }
      srv.close(); quit(0);
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv.address().port));
  });
  const r = await q.mcpAuthenticate(server, "http://127.0.0.1:" + port + "/callback");
  if (!r || !r.authUrl) { say({ error: (r && r.error) || "The server offers no sign-in" }); quit(1); }
  else { say({ authUrl: r.authUrl }); setTimeout(() => { say({ error: "No answer from the browser in 5 minutes" }); quit(1); }, 300000); }
} catch (e) { say({ error: String(e && e.message || e) }); quit(1); }
`

/** Runs the SDK script with Electron's own Node: each line it prints, as JSON, to `line`. */
function runScript(
  sdk: string,
  claude: string,
  args: string[],
  line: (v: Record<string, unknown>) => void,
): Promise<void> {
  const path = join(app.getPath('userData'), 'aries-mcp.mjs')
  writeFileSync(path, SCRIPT)
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path, sdk, claude, ...args], {
      env: { ...serviceEnv(claude), ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString()
      let at = buffer.indexOf('\n')
      while (at >= 0) {
        const text = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        try {
          line(JSON.parse(text) as Record<string, unknown>)
        } catch {
          // Not a line of ours.
        }
        at = buffer.indexOf('\n')
      }
    })
    child.on('close', () => resolve())
    child.on('error', () => resolve())
  })
}

export const validServer = (name: string): boolean =>
  !!name && name.length <= 120 && /^[\p{L}\p{N} ._:\-@/]+$/u.test(name)

/**
 * The servers a conversation in `cwd` has: Claude Code run as the service
 * runs it, asked before any message (nothing goes to a model, no session is
 * kept). Not `claude mcp list`, which answers for a terminal: there a
 * `.mcp.json`'s servers wait to be approved, which a conversation's do not.
 */
function askServers(claude: string, cwd: string): Promise<McpServer[]> {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    // The agents' own environment: with the Finder's `PATH`, a server run by `npx` would fail here only.
    const child = spawn(claude, args, {
      cwd,
      env: serviceEnv(claude),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let latest: McpServer[] | null = null
    let stderr = ''
    let again: NodeJS.Timeout | undefined
    const ask = (id: string, subtype: string) =>
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype } })}\n`)
    const end = (error?: string) => {
      clearTimeout(limit)
      clearTimeout(again)
      child.kill()
      // Some still connecting when the time is up: said as they are.
      if (latest) resolve(latest)
      else reject(new Error(error || 'Claude Code did not say which MCP servers it has'))
    }
    const limit = setTimeout(() => end('Claude Code did not answer in time'), 30_000)
    child.on('error', (e) => end(e.message))
    child.on('close', () => end(stderr.trim()))
    // It may stop before it has read what it is asked: `close` says so.
    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    createInterface({ input: child.stdout }).on('line', (line) => {
      let said: { type?: string; response?: { request_id?: string; response?: unknown; error?: string } }
      try {
        said = JSON.parse(line)
      } catch {
        return
      }
      if (said.type !== 'control_response') return
      if (said.response?.request_id === 'initialize') {
        ask('mcp', 'mcp_status')
        return
      }
      latest = mcpServers(said.response?.response)
      if (latest?.some((s) => s.status === 'pending')) again = setTimeout(() => ask('mcp', 'mcp_status'), 500)
      else end(said.response?.error)
    })
    ask('initialize', 'initialize')
  })
}

async function mcpStatus(
  cwd: string,
): Promise<{ servers: McpServer[]; signIn: 'browser' | 'terminal' } | { error: string }> {
  const claude = claudeProgram()
  if (!claude) return { error: 'Claude Code is not installed on the computer' }
  try {
    return { servers: await askServers(claude, cwd), signIn: agentSdk() ? 'browser' : 'terminal' }
  } catch (error) {
    return { error: (error as Error).message }
  }
}

async function mcpSignIn(
  cwd: string,
  server: string,
): Promise<{ done: true } | { error: string } | { terminal: true }> {
  if (!validServer(server)) return { error: 'Not a server name' }
  const claude = claudeProgram()
  if (!claude) return { error: 'Claude Code is not installed on the computer' }
  const sdk = agentSdk()
  if (!sdk) {
    runInTerminal(terminalCommand(cwd, 'mcp'))
    return { terminal: true }
  }
  let outcome: { done: true } | { error: string } = { error: 'The sign-in ended without an answer' }
  await runScript(sdk, claude, [cwd, server], (v) => {
    if (typeof v.authUrl === 'string') void shell.openExternal(v.authUrl)
    else if (v.done === true) outcome = { done: true }
    else if (typeof v.error === 'string') outcome = { error: v.error }
  })
  return outcome
}

export function registerComposer(): void {
  ipcMain.handle('composer:localModels', (_e, provider: unknown) =>
    typeof provider === 'string' ? localModels(provider) : null,
  )
  ipcMain.handle('composer:codexCatalogClient', () => {
    const dir = codexDir()
    return codexCatalogClient(read(codexCatalogPath(read(join(dir, 'config.toml')), dir, homedir())))
  })
  ipcMain.handle('composer:dictate', (_e, stop: unknown) => {
    // macOS's dictation, into the field that has the keys (Edit › Start Dictation).
    if (process.platform !== 'darwin') return false
    Menu.sendActionToFirstResponder(stop === true ? 'stopDictation:' : 'startDictation:')
    return true
  })
  ipcMain.handle('composer:runInTerminal', (_e, dir: unknown, command: unknown) => {
    if (typeof dir !== 'string' || typeof command !== 'string' || !/^[a-z][a-z0-9-]*$/.test(command)) return false
    if (process.env.ARIES_E2E) return true
    runInTerminal(terminalCommand(dir, command))
    return true
  })
  ipcMain.handle('composer:mcpStatus', (_e, cwd: unknown) =>
    typeof cwd === 'string' ? mcpStatus(cwd) : { error: 'No folder' },
  )
  ipcMain.handle('composer:mcpSignIn', (_e, cwd: unknown, server: unknown) =>
    typeof cwd === 'string' && typeof server === 'string' ? mcpSignIn(cwd, server) : { error: 'No server' },
  )
}
