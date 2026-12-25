// The README's and the site's screenshots: the built app (`npm run build`
// first) against a service of its own, in a throwaway HOME seeded with
// believable projects, conversations and a real git repository with work in
// progress. Nothing of the real `~/.aries` is touched and no tokens are spent.
//
//   node e2e/readme-shots.mjs [--out <dir>] [--live] [--phone <simulator udid>]
//
// Each scene in light and dark, at twice the pixels: the page captured alone
// (`window-<scene>-<mode>.png`), then drawn as a window on its mode's
// wallpaper (`readme-stage.mjs`). The window itself stays unseen and never
// takes the keyboard, as in every e2e run. With `--phone`, the
// phone app in that Simulator (booted, a Release build installed, see
// mobile/README.md) pairs with the same computer and each scene is taken on
// it too (`phone-<scene>-<mode>.png`). Then `readme-island.mjs` and
// `readme-compose.mjs`, which puts the phone in front of the Mac and writes
// the WebPs into docs/screenshots.
// `--live` leaves the window open (visible) instead of capturing.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'
import { startMock } from './mock-anthropic.mjs'
import { dataUrl, drawSheet, drawWindow } from './readme-stage.mjs'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(desktop, 'package.json'))
const { _electron, chromium } = require('playwright-core')
const electronPath = require('electron')
const service = process.env.ARIES_SERVICE_BIN || join(desktop, '..', 'target', 'debug', 'aries-service')

const argv = process.argv.slice(2)
const live = argv.includes('--live')
const outAt = argv.indexOf('--out')
const out = outAt >= 0 ? argv[outAt + 1] : join(desktop, 'e2e', 'shots', 'readme')
const phoneAt = argv.indexOf('--phone')
const phone = phoneAt >= 0 ? argv[phoneAt + 1] : null
mkdirSync(out, { recursive: true })

const root = realpathSync(mkdtempSync(join(tmpdir(), 'aries-readme-')))
const home = join(root, 'home')
const serviceHome = join(home, '.aries', 'service')
const timelines = join(serviceHome, 'timelines')
const worktrees = join(serviceHome, 'worktrees')
mkdirSync(timelines, { recursive: true })
mkdirSync(worktrees, { recursive: true })

// ---------------------------------------------------------------------------
// Repositories on disk
// ---------------------------------------------------------------------------
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.email=dev@lumen.dev', '-c', 'user.name=Lumen', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

function files(dir, map) {
  for (const [path, text] of Object.entries(map)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
}

function repo(dir, map) {
  mkdirSync(dir, { recursive: true })
  files(dir, map)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'Initial commit')
}

const api = join(home, 'code', 'lumen-api')
const web = join(home, 'code', 'lumen-web')
const notes = join(home, 'notes')

const SERVER_BEFORE = `import express from 'express'
import { auth } from './middleware/auth'
import { logger } from './middleware/logger'
import { router } from './routes'

export interface ServerOptions {
  /** Log every request's body (development only). */
  verbose?: boolean
}

export function createServer({ verbose = false }: ServerOptions = {}) {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(logger({ verbose }))
  app.use(auth())
  app.use('/v1', router)
  app.use((_req, res) => res.status(404).json({ error: 'not_found' }))
  return app
}
`

const SERVER_AFTER = `import express from 'express'
import { auth } from './middleware/auth'
import { logger } from './middleware/logger'
import { rateLimit, type RateLimitOptions } from './middleware/rateLimit'
import { router } from './routes'

export interface ServerOptions {
  /** Log every request's body (development only). */
  verbose?: boolean
  /** Requests per API key; \`false\` turns limiting off (tests, internal tools). */
  rateLimit?: RateLimitOptions | false
}

export function createServer({
  verbose = false,
  rateLimit: limits = { limit: 120, windowMs: 60_000 },
}: ServerOptions = {}) {
  const app = express()
  // Behind the load balancer: req.ip is the client's, not the proxy's.
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '1mb' }))
  app.use(logger({ verbose }))
  app.use(auth())
  if (limits) app.use('/v1', rateLimit(limits))
  app.use('/v1', router)
  app.use((_req, res) => res.status(404).json({ error: 'not_found' }))
  return app
}
`

const RATE_LIMIT = `import type { NextFunction, Request, Response } from 'express'

export interface RateLimitOptions {
  /** Requests allowed per window, per API key. */
  limit: number
  windowMs: number
}

interface Bucket {
  tokens: number
  refilledAt: number
}

/** A token bucket per API key: \`limit\` requests per \`windowMs\`, refilled continuously. */
export function rateLimit({ limit, windowMs }: RateLimitOptions) {
  const buckets = new Map<string, Bucket>()
  const perMs = limit / windowMs

  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.apiKey ?? req.ip ?? 'anonymous'
    const now = Date.now()
    const bucket = buckets.get(key) ?? { tokens: limit, refilledAt: now }
    bucket.tokens = Math.min(limit, bucket.tokens + (now - bucket.refilledAt) * perMs)
    bucket.refilledAt = now
    buckets.set(key, bucket)

    res.setHeader('RateLimit-Limit', limit)
    res.setHeader('RateLimit-Remaining', Math.floor(Math.max(0, bucket.tokens - 1)))
    if (bucket.tokens < 1) {
      res.setHeader('Retry-After', Math.ceil((1 - bucket.tokens) / perMs / 1000))
      return res.status(429).json({ error: 'rate_limited' })
    }
    bucket.tokens -= 1
    next()
  }
}
`

const RATE_LIMIT_TEST = `import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createServer } from '../server'

describe('rate limiting', () => {
  it('answers 429 once a key spends its window', async () => {
    const app = createServer()
    for (let i = 0; i < 120; i++) await request(app).get('/v1/health').set('x-api-key', 'k1')
    const res = await request(app).get('/v1/health').set('x-api-key', 'k1')
    expect(res.status).toBe(429)
    expect(res.headers['retry-after']).toBeDefined()
  })

  it('keeps keys apart', async () => {
    const app = createServer()
    for (let i = 0; i < 120; i++) await request(app).get('/v1/health').set('x-api-key', 'k1')
    const res = await request(app).get('/v1/health').set('x-api-key', 'k2')
    expect(res.status).toBe(200)
  })
})
`

repo(api, {
  'README.md': '# lumen-api\n\nThe public API behind Lumen.\n',
  'package.json': JSON.stringify(
    { name: 'lumen-api', private: true, scripts: { test: 'vitest run', dev: 'tsx watch src/index.ts' } },
    null,
    2,
  ),
  'src/server.ts': SERVER_BEFORE,
  'src/index.ts': "import { createServer } from './server'\n\ncreateServer().listen(8080)\n",
  'src/middleware/auth.ts': 'export const auth = () => (_req, _res, next) => next()\n',
  'src/middleware/logger.ts': 'export const logger = () => (_req, _res, next) => next()\n',
  'src/routes/index.ts': "import { Router } from 'express'\n\nexport const router = Router()\n",
  'docs/api.md': '# API\n\n## Errors\n\n| Status | Meaning |\n| --- | --- |\n| 401 | Missing or bad key |\n',
})
repo(web, {
  'README.md': '# lumen-web\n',
  'package.json': JSON.stringify({ name: 'lumen-web', private: true }, null, 2),
  'app/layout.tsx': 'export default function Layout({ children }) {\n  return children\n}\n',
})
mkdirSync(notes, { recursive: true })
writeFileSync(join(notes, 'changelog.md'), '# Changelog\n')
git(api, 'remote', 'add', 'origin', 'git@github.com:lumen-dev/lumen-api.git')
git(web, 'remote', 'add', 'origin', 'git@github.com:lumen-dev/lumen-web.git')

// ---------------------------------------------------------------------------
// What every agent shares: memory, skills, MCP servers, 1Password secrets
// ---------------------------------------------------------------------------
const MEMORY = [
  { kind: 'preference', text: 'Keep replies short: what changed and why, no recap of the diff', pinned: true },
  { kind: 'rule', text: 'Never push to main: open a pull request and wait for review' },
  { kind: 'preference', text: 'Code, commits and pull requests in English' },
  {
    kind: 'fact',
    project: 'github.com/lumen-dev/lumen-api',
    text: 'Runs as three instances behind the load balancer; anything kept in memory is per instance',
  },
  {
    kind: 'procedure',
    project: 'github.com/lumen-dev/lumen-api',
    text: 'Before committing: npm test, then npm run lint; both must pass',
  },
  {
    kind: 'reference',
    project: 'github.com/lumen-dev/lumen-api',
    text: 'Staging logs: the Grafana dashboard "lumen-api / staging"',
  },
  {
    kind: 'fact',
    project: 'github.com/lumen-dev/lumen-web',
    text: 'The theme is set from an inline script in <head>, before the first paint',
    origin: 'agent',
    provider: 'claude',
    model: 'claude-sonnet-5-6',
    conversation: 'Dark mode flickers on first load',
  },
  {
    kind: 'fact',
    project: 'github.com/lumen-dev/lumen-api',
    text: 'Rate limits are per API key: 120 requests a minute, Retry-After on 429',
    origin: 'agent',
    status: 'candidate',
    provider: 'codex',
    model: 'gpt-6.2-astra',
    conversation: 'Review the rate limiter',
  },
]
mkdirSync(join(serviceHome, 'memory'), { recursive: true })
MEMORY.forEach((m, n) => {
  const id = `demo${String(n).padStart(4, '0')}`
  const at = Date.now() - (n + 1) * 86_400_000
  const front = { id, kind: m.kind, status: m.status ?? 'active', origin: m.origin ?? 'user', created: at, updated: at }
  for (const k of ['project', 'provider', 'model', 'conversation']) if (m[k]) front[k] = m[k]
  if (m.pinned) front.pinned = 'true'
  const head = Object.entries(front).map(([k, v]) => `${k}: ${v}`)
  writeFileSync(join(serviceHome, 'memory', `${id}.md`), `---\n${head.join('\n')}\n---\n${m.text}\n`)
})

const skill = (name, about) => `---\nname: ${name}\ndescription: ${about}\n---\n\n${about}.\n`
files(home, {
  '.agents/skills/frontend-design/SKILL.md': skill('frontend-design', 'Distinctive, production-grade interfaces'),
  '.agents/skills/release-notes/SKILL.md': skill('release-notes', 'Release notes from the merged pull requests'),
  '.agents/skills/postgres-readonly/SKILL.md': skill('postgres-readonly', 'Query the staging database, read only'),
  '.agents/skills/postgres-readonly/query.sh': 'psql "$DATABASE_URL" -c "$1"\n',
  '.codex/skills/pdf/SKILL.md': skill('pdf', 'Read, fill and merge PDF files'),
  '.agents/skills/incident-triage/SKILL.md': skill(
    'incident-triage',
    'Logs, traces and recent deploys around an alert',
  ),
  '.gemini/skills/diagram/SKILL.md': skill('diagram', 'Architecture and sequence diagrams as Mermaid'),
  '.claude.json': JSON.stringify(
    {
      numStartups: 42,
      mcpServers: {
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
        sentry: { type: 'http', url: 'https://mcp.sentry.dev/mcp' },
        figma: { type: 'http', url: 'http://127.0.0.1:3845/mcp' },
        postgres: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-postgres'],
          env: { DATABASE_URL: '${DATABASE_URL}' },
        },
      },
    },
    null,
    2,
  ),
  '.codex/config.toml':
    'model = "gpt-6.2-astra"\n\n[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n\n[mcp_servers.sentry]\nurl = "https://mcp.sentry.dev/mcp"\n',
  '.gemini/settings.json': '{}',
  '.grok/config.toml': '',
})
writeFileSync(
  join(serviceHome, 'env.json'),
  JSON.stringify(
    {
      vars: [
        { name: 'GITHUB_TOKEN', value: 'op://Private/GitHub/token', secret: true },
        { name: 'SENTRY_AUTH_TOKEN', value: 'op://Lumen/Sentry/auth token', secret: true },
        { name: 'STRIPE_SECRET_KEY', value: 'op://Lumen/Stripe (test)/secret key', secret: true },
        { name: 'DATABASE_URL', value: 'op://Lumen/Staging database/url', secret: true },
        { name: 'NODE_ENV', value: 'development' },
        { name: 'API_BASE_URL', value: 'https://staging.lumen.dev/v1' },
      ],
    },
    null,
    2,
  ),
)
// A stand-in `op` (the 1Password CLI) ahead of any real one on the service's
// PATH: the service's own folder leads it. Nothing real is ever asked.
const bin = join(root, 'bin')
mkdirSync(bin, { recursive: true })
writeFileSync(join(bin, 'aries-service'), `#!/bin/sh\nexec '${service}' "$@"\n`, { mode: 0o755 })
writeFileSync(
  join(bin, 'op'),
  `#!/bin/sh
case "$*" in
*--version*) echo 2.43.0 ;;
*"account list"*) echo '[{"url":"lumen.1password.com","email":"dev@lumen.dev","user_uuid":"U1","account_uuid":"A1"}]' ;;
*"environment list"*) echo '[]' ;;
*) echo '[]' ;;
esac
`,
  { mode: 0o755 },
)

// The rate-limit worktree, with the agent's work not yet committed.
const rateDir = join(worktrees, 'rate-limit')
git(api, 'worktree', 'add', '-q', '-b', 'feat/rate-limit', rateDir)
files(rateDir, {
  'src/server.ts': SERVER_AFTER,
  'src/middleware/rateLimit.ts': RATE_LIMIT,
  'src/__tests__/rateLimit.test.ts': RATE_LIMIT_TEST,
  'docs/api.md':
    '# API\n\n## Errors\n\n| Status | Meaning |\n| --- | --- |\n| 401 | Missing or bad key |\n| 429 | Too many requests: wait `Retry-After` seconds |\n\n## Rate limits\n\nEach API key may make 120 requests a minute. Every response carries\n`RateLimit-Limit` and `RateLimit-Remaining`.\n',
})
git(rateDir, 'add', '-N', '.')
const webBase = git(web, 'rev-parse', 'HEAD')
const SEARCH = [
  {
    id: 'o-index',
    branch: 'search/index',
    file: 'lib/search/index.ts',
    text: 'export const index = new Map<string, string[]>()\n',
  },
  {
    id: 'o-ui',
    branch: 'search/ui',
    file: 'app/search/page.tsx',
    text: 'export default function Search() {\n  return <SearchBox autoFocus />\n}\n',
  },
]
const searchDirs = {}
for (const w of SEARCH) {
  const dir = join(worktrees, w.id)
  git(web, 'worktree', 'add', '-q', '-b', w.branch, dir, webBase)
  files(dir, { [w.file]: w.text })
  files(web, { [w.file]: w.text })
  searchDirs[w.id] = dir
}
git(web, 'add', '.')
git(web, 'commit', '-qm', 'Search v2 (#88)')
const onboardDir = join(worktrees, 'onboarding')
git(web, 'worktree', 'add', '-q', '-b', 'feat/onboarding', onboardDir)

// ---------------------------------------------------------------------------
// The service's state and timelines
// ---------------------------------------------------------------------------
const now = Date.now()
const ago = (min) => new Date(now - min * 60_000).toISOString()

const projects = {
  'p-api': { projectId: 'p-api', projectRootPath: api, projectDisplayName: 'lumen-api', projectKind: 'git' },
  'p-web': { projectId: 'p-web', projectRootPath: web, projectDisplayName: 'lumen-web', projectKind: 'git' },
  'p-notes': { projectId: 'p-notes', projectRootPath: notes, projectDisplayName: 'notes', projectKind: 'directory' },
}
const workspace = (id, projectId, dir, name, kind, branch, activity, extra = {}) => ({
  id,
  ...projects[projectId],
  projectId,
  workspaceDirectory: dir,
  name,
  workspaceKind: kind,
  status: 'ready',
  ...(branch ? { gitRuntime: { currentBranch: branch, baseBranch: 'main' } } : {}),
  activityAt: ago(activity),
  archivedAt: null,
  ...extra,
})
const workspaces = {
  'w-rate': workspace('w-rate', 'p-api', rateDir, 'feat/rate-limit', 'worktree', 'feat/rate-limit', 1),
  'w-api': workspace('w-api', 'p-api', api, 'main', 'local_checkout', 'main', 44),
  'w-web': workspace('w-web', 'p-web', web, 'main', 'local_checkout', 'main', 6),
  'w-onboard': workspace('w-onboard', 'p-web', onboardDir, 'feat/onboarding', 'worktree', 'feat/onboarding', 18),
  'w-notes': workspace('w-notes', 'p-notes', notes, 'notes', 'directory', null, 180),
}

const agents = {}
function agent(id, workspaceId, title, provider, model, minutes, extra = {}) {
  agents[id] = {
    id,
    workspaceId,
    title,
    provider,
    model,
    cwd: workspaces[workspaceId].workspaceDirectory,
    status: 'idle',
    createdAt: ago(minutes + 6),
    updatedAt: ago(minutes),
    lastUserMessageAt: ago(minutes + 6),
    archivedAt: null,
    pinnedAt: null,
    requiresAttention: false,
    attentionReason: null,
    pendingPermissions: [],
    labels: { 'aries.named': '1' },
    ...extra,
  }
}
const timeline = (id, items) =>
  writeFileSync(
    join(timelines, `${id}.jsonl`),
    `${items.map((i, n) => JSON.stringify({ s: n + 1, e: n + 1, i })).join('\n')}\n`,
  )

// The hero: rate limiting, done, with its diff waiting in the worktree.
agent('a-rate', 'w-rate', 'Add rate limiting to the public API', 'claude', 'claude-opus-5-6', 1)
const r = (p) => join(rateDir, p)
timeline('a-rate', [
  {
    type: 'user_message',
    messageId: 'u-rate',
    text: 'Add per-key rate limiting to the public API (120 requests a minute), with the standard headers, tests, and a line in the docs.',
    at: ago(7),
  },
  {
    type: 'reasoning',
    text: 'The middleware chain lives in src/server.ts. A token bucket per API key keeps bursts smooth; it should sit after auth so the key is known.',
  },
  {
    type: 'tool_call',
    callId: 't1',
    name: 'Read',
    status: 'completed',
    detail: { type: 'read', filePath: r('src/server.ts') },
    at: ago(7),
  },
  {
    type: 'tool_call',
    callId: 't2',
    name: 'Grep',
    status: 'completed',
    detail: { type: 'search', query: 'req.apiKey', output: 'src/middleware/auth.ts:4' },
    at: ago(7),
  },
  {
    type: 'todo',
    tasks: true,
    items: [
      { text: 'Token-bucket middleware keyed by API key', status: 'completed' },
      { text: 'Mount it on /v1 after auth', status: 'completed' },
      { text: 'Tests for 429 and per-key isolation', status: 'completed' },
      { text: 'Document the limits in docs/api.md', status: 'completed' },
    ],
  },
  {
    type: 'tool_call',
    callId: 't3',
    name: 'Write',
    status: 'completed',
    detail: { type: 'write', filePath: r('src/middleware/rateLimit.ts'), content: RATE_LIMIT },
    at: ago(6),
  },
  {
    type: 'tool_call',
    callId: 't4',
    name: 'Edit',
    status: 'completed',
    detail: { type: 'edit', filePath: r('src/server.ts'), oldString: SERVER_BEFORE, newString: SERVER_AFTER },
    at: ago(5),
  },
  {
    type: 'tool_call',
    callId: 't5',
    name: 'Write',
    status: 'completed',
    detail: { type: 'write', filePath: r('src/__tests__/rateLimit.test.ts'), content: RATE_LIMIT_TEST },
    at: ago(4),
  },
  {
    type: 'tool_call',
    callId: 't6',
    name: 'Bash',
    status: 'completed',
    detail: {
      type: 'shell',
      command: 'npm test -- rateLimit',
      output:
        ' ✓ src/__tests__/rateLimit.test.ts (2 tests) 184ms\n   ✓ rate limiting > answers 429 once a key spends its window\n   ✓ rate limiting > keeps keys apart\n\n Test Files  1 passed (1)\n      Tests  2 passed (2)\n   Duration  1.12s',
      exitCode: 0,
    },
    at: ago(3),
  },
  {
    type: 'assistant_message',
    text: `Rate limiting is in, on the \`feat/rate-limit\` worktree.

- **\`src/middleware/rateLimit.ts\`**: a token bucket per API key (falls back to the client IP), refilled continuously so bursts are smooth
- **\`src/server.ts\`**: mounted on \`/v1\` right after \`auth()\`, so the key is known
- **Tests**: a key that spends its window gets \`429\` with \`Retry-After\`; other keys are untouched

| Header | Meaning |
| --- | --- |
| \`RateLimit-Limit\` | Requests allowed per minute |
| \`RateLimit-Remaining\` | What is left in this window |
| \`Retry-After\` | Seconds to wait, on a \`429\` only |

Both tests pass. The buckets live in memory, so each instance counts on its own; if the API runs on more than one machine, I can move them to Redis next.`,
    at: ago(1),
  },
])

agent('a-rate-docs', 'w-rate', 'Review the rate limiter', 'codex', 'gpt-6.2-astra', 2)
timeline('a-rate-docs', [
  { type: 'user_message', messageId: 'u-rd', text: 'Review the rate limiter for edge cases.', at: ago(3) },
  {
    type: 'assistant_message',
    text: 'Looks right. One note: `Retry-After` should round up, which it does. No other issues.',
    at: ago(2),
  },
])

agent('a-node', 'w-api', 'Upgrade to Node 22', 'codex', 'gpt-6.2-astra', 44)
timeline('a-node', [
  {
    type: 'user_message',
    messageId: 'u-node',
    text: 'Upgrade the project to Node 22 and fix whatever breaks.',
    at: ago(50),
  },
  {
    type: 'assistant_message',
    text: 'Done: `engines` set to `>=22`, CI image bumped, and `node:test` imports fixed. All 214 tests pass.',
    at: ago(44),
  },
])

agent('a-dark', 'w-web', 'Dark mode flickers on first load', 'claude', 'claude-sonnet-5-6', 6, {
  requiresAttention: true,
  attentionReason: 'permission',
})
timeline('a-dark', [
  {
    type: 'user_message',
    messageId: 'u-dark',
    text: 'The page flashes white before dark mode kicks in. Fix it.',
    at: ago(9),
  },
  {
    type: 'assistant_message',
    text: 'The theme is read in an effect, after the first paint. I will set it from an inline script in `<head>` instead.',
    at: ago(7),
  },
])

agent('a-onboard', 'w-onboard', 'New onboarding flow', 'grok', 'grok-build', 18)
timeline('a-onboard', [
  {
    type: 'user_message',
    messageId: 'u-on',
    text: 'Build the three-step onboarding from the Figma file.',
    at: ago(30),
  },
  {
    type: 'assistant_message',
    text: 'The three steps are in `app/onboarding/`, with progress saved between them.',
    at: ago(18),
  },
])

agent('a-notes', 'w-notes', 'Weekly changelog', 'claude', 'claude-haiku-5-5', 180)
timeline('a-notes', [
  {
    type: 'user_message',
    messageId: 'u-n',
    text: 'Write this week’s changelog from the merged pull requests.',
    at: ago(190),
  },
  { type: 'assistant_message', text: 'Added to `changelog.md`: 12 pull requests, grouped by area.', at: ago(180) },
])

// Archived conversations that used the skills: Settings says how much each is used.
for (const [provider, model, uses] of [
  [
    'claude',
    'claude-opus-5-6',
    { 'frontend-design': [95, 1500, 4400], 'release-notes': [1440], 'incident-triage': [7300] },
  ],
  ['codex', 'gpt-6.2-astra', { 'postgres-readonly': [310, 2900], pdf: [5800], 'release-notes': [11_500] }],
]) {
  const id = `a-skills-${provider}`
  agent(id, 'w-api', 'Skills at work', provider, model, 95, { archivedAt: ago(90) })
  timeline(
    id,
    Object.entries(uses).flatMap(([skill, times]) =>
      times.map((min) => ({
        type: 'tool_call',
        callId: `${skill}-${min}`,
        name: 'Skill',
        status: 'completed',
        detail: { type: 'unknown', input: { skill } },
        at: ago(min),
      })),
    ),
  )
}

// A conversation that split its work among agents of other providers.
agent('a-search', 'w-web', 'Ship search v2', 'claude', 'claude-opus-5-6', 12, {
  segments: [],
})
const worker = (id, title, provider, model, role, minutes, extra = {}) =>
  agent(id, 'w-web', title, provider, model, minutes, {
    cwd: extra.worktreeDir ?? web,
    parentAgentId: 'a-search',
    lineage: {
      parentAgentId: 'a-search',
      rootAgentId: 'a-search',
      role,
      visibility: 'supervised',
      isolation: extra.worktreeDir ? 'worktree' : 'shared-readonly',
      managedBy: 'agent',
      depth: 1,
      label: title,
      wakeGroupId: role === 'worker' ? 'build' : 'review',
      notifyParent: true,
      outcome: 'completed',
      ...(extra.worktreeDir ? { worktreeBranch: extra.branch, baseSha: webBase } : {}),
      ...extra,
    },
  })
worker('o-index', 'Build the search index', 'codex', 'gpt-6.2-astra', 'worker', 24, {
  worktreeDir: searchDirs['o-index'],
  branch: 'search/index',
  diffStat: { additions: 312, deletions: 48, files: ['lib/search/index.ts'] },
})
worker('o-ui', 'Search box and results page', 'grok', 'grok-build', 'worker', 22, {
  worktreeDir: searchDirs['o-ui'],
  branch: 'search/ui',
  diffStat: { additions: 186, deletions: 21, files: ['app/search/page.tsx'] },
})
worker('o-review-a', 'Review: ranking and edge cases', 'codex', 'gpt-6.2-astra', 'reviewer', 15)
worker('o-review-b', 'Review: accessibility', 'claude', 'claude-sonnet-5-6', 'reviewer', 14)
const INDEX = `export interface Doc {
  id: string
  title: string
  body: string
}

const tokenize = (text: string) => text.toLowerCase().match(/[\\p{L}\\p{N}]+/gu) ?? []

/** An inverted index: each term, the documents it appears in and how often. */
export class SearchIndex {
  private readonly postings = new Map<string, Map<string, number>>()

  add(doc: Doc) {
    for (const term of tokenize(\`\${doc.title} \${doc.title} \${doc.body}\`)) {
      const docs = this.postings.get(term) ?? new Map()
      docs.set(doc.id, (docs.get(doc.id) ?? 0) + 1)
      this.postings.set(term, docs)
    }
  }
}
`
const deferred = new Set(['o-index'])
timeline('o-index', [
  {
    type: 'user_message',
    messageId: 'u-o-index',
    text: 'Build the search index: an inverted index over titles and bodies, rebuilt incrementally when a document is saved.',
    at: agents['o-index'].createdAt,
  },
  {
    type: 'tool_call',
    callId: 'i1',
    name: 'read',
    status: 'completed',
    detail: { type: 'read', filePath: join(searchDirs['o-index'], 'lib/search/index.ts') },
  },
  {
    type: 'tool_call',
    callId: 'i2',
    name: 'edit',
    status: 'completed',
    detail: { type: 'write', filePath: join(searchDirs['o-index'], 'lib/search/index.ts'), content: INDEX },
  },
  {
    type: 'tool_call',
    callId: 'i3',
    name: 'shell',
    status: 'completed',
    detail: {
      type: 'shell',
      command: 'pnpm vitest run lib/search',
      output: ' ✓ lib/search/index.test.ts (41 tests) 212ms\n\n Test Files  1 passed (1)\n      Tests  41 passed (41)',
      exitCode: 0,
    },
  },
  {
    type: 'assistant_message',
    text: 'Built an inverted index over titles and bodies (titles count twice), rebuilt incrementally on save. **41 tests pass**; a query over 10,000 documents takes 14 ms.',
    at: agents['o-index'].updatedAt,
  },
])
for (const [id, text] of [
  ['o-index', 'Built an inverted index over titles and bodies, rebuilt incrementally on save. 41 tests pass.'],
  ['o-ui', 'The search page shows results as you type, with highlighted matches and keyboard navigation.'],
  ['o-review-a', 'Ranking is sound. Fixed: an empty query returned every document.'],
  ['o-review-b', 'Results are announced to screen readers; focus returns to the box on Escape.'],
])
  if (!deferred.has(id))
    timeline(id, [
      { type: 'user_message', messageId: `u-${id}`, text: agents[id].title, at: agents[id].createdAt },
      { type: 'assistant_message', text, at: agents[id].updatedAt },
    ])
const delivered = (ids, at) => ({
  type: 'user_message',
  messageId: `d-${ids.join('-')}`,
  source: 'orchestration',
  text: `Coalesced results from ${ids.length} workers`,
  orchestration: {
    workers: ids.map((id) => ({
      workerId: id,
      label: agents[id].title,
      provider: agents[id].provider,
      model: agents[id].model,
      role: agents[id].lineage.role,
      status: 'completed',
      isolation: agents[id].lineage.isolation,
      group: agents[id].lineage.wakeGroupId,
    })),
  },
  at,
})
timeline('a-search', [
  {
    type: 'user_message',
    messageId: 'u-search',
    text: 'Ship search v2: a real index instead of filtering in the browser, and a proper results page. Split it up, and have someone else review it.',
    at: ago(30),
  },
  {
    type: 'assistant_message',
    text: 'Two workers, each on a worktree of its own: **Codex** builds the index, **Grok** the results page. Reviews follow once both are in.',
    at: ago(29),
  },
  delivered(['o-index', 'o-ui'], ago(22)),
  {
    type: 'assistant_message',
    text: 'Both are merged into `main`. Asking **Codex** to review ranking and **Claude Sonnet** to review accessibility.',
    at: ago(21),
  },
  delivered(['o-review-a', 'o-review-b'], ago(14)),
  {
    type: 'assistant_message',
    text: `### Search v2 is on \`main\`

| | Who | Result |
| --- | --- | --- |
| Index | Codex · GPT-6.2 | +312 −48, 41 tests |
| Results page | Grok Build | +186 −21 |
| Ranking review | Codex · GPT-6.2 | 1 fix: empty queries |
| Accessibility review | Claude · Sonnet 5.6 | Passed |

Search answers in under 20 ms on 10,000 documents, against 900 ms before.`,
    at: ago(12),
  },
])

writeFileSync(
  join(serviceHome, 'state.json'),
  JSON.stringify(
    {
      projects,
      workspaces,
      agents,
      creations: {},
      schedules: {},
      runs: {},
      seen: {},
      labels: {},
      subagents: {},
      inbox: {},
      boards: {},
    },
    null,
    2,
  ),
)

const mock = await startMock()
writeFileSync(
  join(serviceHome, 'config.json'),
  JSON.stringify({
    providers: {
      claude: { env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: 'sk-ant-mock' } },
    },
  }),
)

// ---------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------
const env = {
  ...process.env,
  ARIES_LANG: 'en',
  HOME: home,
  ARIES_SERVICE_HOME: serviceHome,
  ARIES_SERVICE_BIN: join(bin, 'aries-service'),
  ARIES_E2E: '1',
  ...(live ? { ARIES_E2E_VISIBLE: '1' } : {}),
}
delete env.ELECTRON_RUN_AS_NODE

// The window's size, in points.
const W = 1520
const H = 930

const app = await _electron.launch({
  executablePath: electronPath,
  // Muted: a fresh profile's alert sound is the 8-bit one, heard on the machine running the tests.
  args: [desktop, `--user-data-dir=${join(root, 'user-data')}`, '--mute-audio'],
  cwd: desktop,
  env,
})
const page = await app.firstWindow()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
await page.emulateMedia({ reducedMotion: 'reduce' })
await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })

const resize = (width, height) =>
  app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setBounds(size), { width, height })
await resize(W, H)
// Draws the windows on their wallpapers.
const studio = await chromium.launch({ channel: 'chrome' })

/** Another computer (an Aries with a home of its own), paired only for its Claude: `borrow`'s. */
let studioMac = null
async function pairLender() {
  studioMac = await launch()
  let link = null
  for (let i = 0; !link && i < 50; i++) {
    link = (await studioMac.page.evaluate(() => window.aries.hosts.pairing(null, 'agents'))).link
    if (!link) await page.waitForTimeout(200)
  }
  await page.evaluate((l) => window.aries.hosts.add('Studio Mac', l, ''), link)
  const { lenders } = await page.evaluate(() => window.aries.hosts.state())
  await page.evaluate((id) => window.aries.hosts.rename(id, 'Studio Mac'), lenders[0].id)
}

const cleanup = async () => {
  await studioMac?.close().catch(() => {})
  await app.close().catch(() => {})
  await studio.close().catch(() => {})
  try {
    execFileSync(service, ['daemon', 'stop', '--home', serviceHome], { env, stdio: 'ignore' })
  } catch {}
  mock.server.close()
  rmSync(root, { recursive: true, force: true })
}

async function appearance(mode) {
  await page.evaluate((mode) => {
    const saved = JSON.parse(localStorage.getItem('aries.settings') ?? '{}')
    localStorage.setItem('aries.settings', JSON.stringify({ ...saved, appearance: mode, vibrancy: true }))
    const layout = JSON.parse(localStorage.getItem('aries.layout') ?? '{}')
    localStorage.setItem('aries.layout', JSON.stringify({ ...layout, rightWidth: 560 }))
  }, mode)
  // The app's own appearance too, not the page's only.
  await app.evaluate(({ nativeTheme }, mode) => {
    nativeTheme.themeSource = mode
  }, mode)
  // Playwright emulates a light page unless told: the page's colours follow the mode too.
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: mode })
  await page.reload()
  await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })
  // Again once loaded: the page sends its own appearance as it starts.
  await app.evaluate(({ nativeTheme }, mode) => {
    nativeTheme.themeSource = mode
  }, mode)
  await page.waitForTimeout(500)
}

/**
 * The window's page alone, transparent where the sidebar's material would show
 * (`window-<name>.png`), and drawn as a window on its wallpaper (`<name>.png`).
 */
const shot = async (scene, mode, size = { width: W, height: H }) => {
  const name = `${scene}-${mode}`
  await page.waitForTimeout(900)
  const path = join(out, `${name}.png`)
  const alone = join(out, `window-${name}.png`)
  await page.screenshot({ path: alone, omitBackground: true })
  await drawWindow(studio, dataUrl(alone), size, mode, path)
  console.log('captured', path)
}

const open = async (title) => {
  await page.getByText(title, { exact: true }).first().click()
  await page.waitForTimeout(600)
}

// ---------------------------------------------------------------------------
// The phone (the Simulator `--phone` names)
// ---------------------------------------------------------------------------
const BUNDLE = 'dev.aries.app'
const simctl = (...args) =>
  execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
/** The app started afresh, in English whatever the Simulator's language. */
async function launchPhone() {
  try {
    simctl('terminate', phone, BUNDLE)
  } catch {}
  simctl('launch', phone, BUNDLE, '-AppleLanguages', '(en-US)', '-AppleLocale', 'en_US')
  await pause(3500)
}

/**
 * The phone paired with this computer: the clock at 9:41, `aries://` links
 * opened without asking (the Simulator asks once per scheme, and has no
 * screen here to answer on), the library and the camera allowed. The
 * notifications prompt cannot be answered from here: allow it once by hand
 * on a new Simulator (it is kept while the app stays installed).
 */
async function pairPhone() {
  // Its keychain emptied: no computer paired from an earlier run (the app keeps them there).
  try {
    simctl('terminate', phone, BUNDLE)
  } catch {}
  simctl('keychain', phone, 'reset')
  simctl(
    'spawn',
    phone,
    'defaults',
    'write',
    'com.apple.launchservices.schemeapproval',
    'com.apple.CoreSimulator.CoreSimulatorBridge-->aries',
    '-string',
    BUNDLE,
  )
  for (const service of ['photos', 'photos-add', 'camera', 'microphone'])
    simctl('privacy', phone, 'grant', service, BUNDLE)
  simctl(
    'status_bar',
    phone,
    'override',
    '--time',
    '9:41',
    '--dataNetwork',
    'wifi',
    '--wifiMode',
    'active',
    '--wifiBars',
    '3',
    '--cellularMode',
    'active',
    '--cellularBars',
    '4',
    '--batteryState',
    'charged',
    '--batteryLevel',
    '100',
  )
  const { link } = await page.evaluate(() => window.aries.hosts.pairing(null))
  await launchPhone()
  simctl('openurl', phone, link)
  await pause(5000)
}

/** The phone in `mode`, on `url` (a link the app opens: `aries://chat/<agent>`, a route), captured. */
async function phoneShot(name, mode, url) {
  simctl('ui', phone, 'appearance', mode)
  await launchPhone()
  if (url) {
    simctl('openurl', phone, url)
    await pause(3500)
  }
  capturePhone(name)
}

function capturePhone(name) {
  const path = join(out, `phone-${name}.png`)
  rmSync(path, { force: true })
  simctl('io', phone, 'screenshot', '--type=png', '--mask=alpha', path)
  console.log('captured', path)
}

/** The Home Screen with an approval coming in, as the computer sends it. */
async function phoneApproval(name, mode) {
  simctl('ui', phone, 'appearance', mode)
  await launchPhone()
  simctl('terminate', phone, BUNDLE)
  await pause(2000)
  const payload = join(root, 'push.json')
  writeFileSync(
    payload,
    JSON.stringify({
      aps: {
        alert: {
          title: 'Dark mode flickers on first load',
          subtitle: 'lumen-web · Claude needs approval',
          body: 'Run npm run build && npx playwright test theme',
        },
        sound: 'default',
        category: 'PERMISSION',
        'thread-id': 'a-dark',
      },
    }),
  )
  simctl('push', phone, BUNDLE, payload)
  await pause(1500)
  capturePhone(name)
}

const NEARBY = [
  { name: "Mia's MacBook Pro", key: 'k-mia', addr: '192.168.1.23:6767', hostId: null },
  { name: "Leo's Mac Studio", key: 'k-leo', addr: '192.168.1.31:6767', hostId: null },
  { name: 'Studio Mac', key: 'k-studio', addr: '192.168.1.12:6767', hostId: 'host_studio' },
  { name: "Sam's MacBook Air", key: 'k-sam', addr: '192.168.1.47:6767', hostId: null },
]

if (phone) await pairPhone()

if (live) {
  console.log(`Live: ${root}`)
  await new Promise(() => {})
}

try {
  // The computers nearby are made up: the real network's are colleagues'.
  await app.evaluate(({ ipcMain }, list) => {
    ipcMain.removeHandler('hosts:nearby')
    ipcMain.handle('hosts:nearby', async () => {
      await new Promise((r) => setTimeout(r, 200))
      return list
    })
  }, NEARBY)
  await pairLender()
  for (const mode of ['light', 'dark']) {
    await appearance(mode)
    await open('Add rate limiting to the public API')
    await page
      .getByText(/^Ran 1 command, edited 3 files/)
      .first()
      .click()
    await page.getByText('Changes', { exact: true }).first().click()
    const changes = page.getByTestId('explorer')
    for (const f of ['docs/api.md', 'src/__tests__/rateLimit.test.ts']) {
      await changes.getByText(f, { exact: true }).first().click()
    }
    await shot('conversation', mode)

    await page.keyboard.press('Meta+k')
    await page.waitForTimeout(400)
    await shot('palette', mode)
    await page.keyboard.press('Escape')

    await changes.getByRole('button', { name: 'Open in a tab' }).first().click()
    await page.getByRole('button', { name: 'Toggle explorer' }).first().click()
    await page.waitForTimeout(600)
    const tab = page.locator('main')
    for (const f of ['docs/api.md', 'src/__tests__/rateLimit.test.ts', 'src/middleware/rateLimit.ts']) {
      await tab.getByText(f, { exact: true }).first().click()
    }
    await shot('review', mode)
    await page.getByRole('button', { name: 'Toggle explorer' }).first().click()

    await open('Ship search v2')
    await page.getByTestId('orchestration-run-row').first().locator('button').first().click()
    await page
      .getByTestId('orchestration-delivery')
      .getByRole('button', { name: /Build the search index/ })
      .first()
      .click()
    await page.getByTestId('workers-panel').waitFor({ timeout: 10_000 })
    await shot('orchestration', mode)

    // What every agent shares, in Settings.
    await page.keyboard.press('Meta+Comma')
    const nav = page.getByRole('navigation', { name: 'Settings' })
    await nav.waitFor()
    for (const [tab, scene, ready] of [
      ['Memory', 'memory', 'Keep replies short'],
      ['Skills', 'skills', 'frontend-design'],
      ['MCP', 'mcp', 'linear'],
      ['Environment', 'secrets', 'GITHUB_TOKEN'],
    ]) {
      await nav.getByRole('button', { name: tab }).click()
      await page.getByText(ready).first().waitFor({ timeout: 15_000 })
      await page.waitForTimeout(800)
      await page.mouse.move(0, 0)
      await shot(scene, mode)
    }
    await nav.getByRole('button', { name: 'General' }).click()
    await page.getByText('Recognition').first().scrollIntoViewIfNeeded()
    await page.waitForTimeout(600)
    await shot('voice', mode)
    await page.keyboard.press('Escape')

    // Another computer's Claude on a project here: whose agent the new conversation gets.
    // A smaller window, so that the choice is read at the site's size.
    const small = { width: 1000, height: 640 }
    await resize(small.width, small.height)
    await open('Dark mode flickers on first load')
    await page.keyboard.press('Meta+t')
    const fresh = page.getByTestId('new-workspace')
    await fresh.waitFor()
    await page.getByTestId('agents-of').click()
    await page.getByRole('menuitem', { name: 'Studio Mac' }).click()
    await fresh.locator('.cm-content').click()
    await page.keyboard.type('Speed up the search page')
    await page.getByTestId('agents-of').click()
    await page.getByRole('menuitem', { name: 'Studio Mac' }).hover()
    await shot('borrow', mode, small)
    await page.keyboard.press('Escape')
    await resize(W, H)
    await fresh.locator('.cm-content').click()
    await page.keyboard.press('Meta+a')
    await page.keyboard.press('Backspace')

    // Same Wi-Fi: the Add host sheet listing the computers nearby, with room on its right for the phone.
    await open('Add rate limiting to the public API')
    await page.locator('aside, nav').getByText('Aries', { exact: true }).first().click()
    await page.waitForTimeout(300)
    await page.getByText('Add host…', { exact: true }).first().click()
    await page.getByText("Mia's MacBook Pro").first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(400)
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.activeElement?.blur())
    const sheet = page.getByRole('dialog').first()
    const box = await sheet.boundingBox()
    const radius = await sheet.evaluate((el) => Number.parseFloat(getComputedStyle(el).borderTopLeftRadius))
    const alone = join(out, `sheet-nearby-${mode}.png`)
    await page.waitForTimeout(900)
    await page.screenshot({ path: alone, clip: box })
    await drawSheet(studio, dataUrl(alone), box, radius, 400, mode, join(out, `nearby-${mode}.png`))
    await page.keyboard.press('Escape')
  }

  if (phone)
    for (const mode of ['light', 'dark']) {
      await phoneShot(`conversation-${mode}`, mode, 'aries://chat/a-rate')
      await phoneShot(`orchestration-${mode}`, mode, 'aries://chat/a-search')
      await phoneShot(`review-${mode}`, mode, 'aries://diff?workspaceId=w-rate&path=src%2Fserver.ts')
      await phoneShot(`palette-${mode}`, mode, null)
      await phoneShot(`nearby-${mode}`, mode, 'aries://hosts')
      await phoneApproval(`island-${mode}`, mode)
    }
  if (errors.length) console.error('page errors:\n' + errors.join('\n'))
} catch (e) {
  await page.screenshot({ path: join(out, 'failure.png') }).catch(() => {})
  throw e
} finally {
  await cleanup()
}
