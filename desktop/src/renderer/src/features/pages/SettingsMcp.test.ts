// The MCP page's reckoning: a command line as words and back, what an agent cannot have, and
// which agents a server could still be given to.
import { describe, expect, it } from 'vitest'
import { joinCommand, type McpEntry, type McpServerDef, missing, splitCommand, whyNot } from './SettingsMcp'

const stdio = (env: Record<string, string> = {}): McpServerDef => ({
  transport: 'stdio',
  command: 'npx',
  args: [],
  env,
  url: '',
  headers: {},
})
const remote = (transport: 'http' | 'sse', headers: Record<string, string> = {}): McpServerDef => ({
  transport,
  command: '',
  args: [],
  env: {},
  url: 'https://x.example/mcp',
  headers,
})

describe('a command line', () => {
  it('is split into words, quotes keeping spaces', () => {
    expect(splitCommand(`npx -y "@scope/pkg" --root '/my folder' a\\ b ""`)).toEqual([
      'npx',
      '-y',
      '@scope/pkg',
      '--root',
      '/my folder',
      'a b',
      '',
    ])
  })
  it('comes back the same from its words', () => {
    const words = ['node', '/my folder/server.js', "it's", '$HOME', '']
    expect(splitCommand(joinCommand(words))).toEqual(words)
    expect(joinCommand(['npx', '-y', 'pkg'])).toBe('npx -y pkg')
  })
})

describe('what an agent cannot have', () => {
  it('SSE in Codex or Grok', () => {
    expect(whyNot('codex', remote('sse'))).toBeTruthy()
    expect(whyNot('grok', remote('sse'))).toBeTruthy()
    expect(whyNot('gemini', remote('sse'))).toBeNull()
  })
  it('a ${NAME} in Antigravity', () => {
    expect(whyNot('antigravity', stdio({ TOKEN: '${TOKEN}' }))).toBeTruthy()
    expect(whyNot('antigravity', stdio({ MODE: 'fast' }))).toBeNull()
  })
  it('in Codex, a variable by another name or inside a value', () => {
    expect(whyNot('codex', stdio({ TOKEN: '${TOKEN}' }))).toBeNull()
    expect(whyNot('codex', stdio({ TOKEN: '${OTHER}' }))).toBeTruthy()
    expect(whyNot('codex', stdio({ URL: 'https://${HOST}' }))).toBeTruthy()
    expect(whyNot('codex', remote('http', { Authorization: 'Bearer ${T}', 'X-Key': '${K}' }))).toBeNull()
    expect(whyNot('codex', remote('http', { 'X-Key': 'key=${K}' }))).toBeTruthy()
  })
})

it('a server could still be given to the agents here without it, but magpie’s and those it cannot be', () => {
  const entry: McpEntry = {
    name: 'events',
    server: remote('sse'),
    magpie: false,
    agents: {
      claude: { has: true, magpie: false },
      codex: { has: false, magpie: false, why: 'Codex has no SSE servers' },
      gemini: { has: false, magpie: false },
      grok: { has: false, magpie: true },
      antigravity: { has: false, magpie: false },
    },
  }
  const agents = ['claude', 'codex', 'gemini', 'grok', 'antigravity'].map((id) => ({
    id,
    present: id !== 'antigravity',
    files: [],
  }))
  expect(missing(entry, agents)).toEqual(['gemini'])
})
