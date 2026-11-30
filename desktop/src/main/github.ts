// Pull requests on GitHub, through this Mac's `gh` (its own sign-in:
// Sophon keeps no token), as the NSH app's `src/github.rs` does them: the
// inbox (the pull requests that involve the signed-in user), one pull
// request, its diff, its checks, an action (merge, squash, rebase, draft,
// ready, close, reopen) or a comment. What `gh` prints is turned into the
// JSON the pages read. A request is checked before `gh` sees it.
//
// Also kept here, in `~/.sophon` as the NSH app keeps them: the inbox's
// last answers (`github-inbox.json`, shown at once the next time) and the
// pull requests seen (`github-seen.json`, the unread dots).

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { ipcMain } from 'electron'
import { dataDir, dataPath } from './bridge/files'
import type { GithubOp, GithubResult } from '../shared/bridge'

type Json = Record<string, unknown>

/** A diff past this is cut, at a file's start (GitHub has it all). */
export const MAX_DIFF_BYTES = 2 * 1024 * 1024
export const INBOX_PAGE = 80
export const INBOX_MAX = 500
export const STATES = ['open', 'merged', 'closed'] as const
export const ACTIONS = ['merge', 'squash', 'rebase', 'draft', 'ready', 'close', 'reopen'] as const

/** `owner/name`, as GitHub writes them. */
export function validRepo(repo: unknown): repo is string {
  if (typeof repo !== 'string') return false
  const ok = (s: string) => s.length > 0 && s.length <= 100 && /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..'
  const parts = repo.split('/')
  return parts.length === 2 && ok(parts[0]) && ok(parts[1])
}

/** `owner/name` of a GitHub remote (`git@github.com:o/n.git`, `https://github.com/o/n`). */
export function repoOfRemote(remote: string): string | undefined {
  const prefixes = ['git@github.com:', 'ssh://git@github.com/', 'https://github.com/']
  const prefix = prefixes.find((p) => remote.startsWith(p))
  if (!prefix) return undefined
  const repo = remote.slice(prefix.length).replace(/\/+$/, '').replace(/\.git$/, '')
  return validRepo(repo) ? repo : undefined
}

/** The op a request asks for, checked; an error says why not. */
export function checkOp(v: unknown): GithubOp | string {
  const o = (v ?? {}) as Json
  const s = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '')
  const number = typeof o.number === 'number' && Number.isInteger(o.number) && o.number > 0 ? o.number : 0
  const pr = () => (validRepo(o.repo) && number > 0 ? { repo: o.repo as string, number } : null)
  const folder = (cwd: string) => cwd.startsWith('/') && !cwd.split('/').includes('..')
  switch (s('op')) {
    case 'inbox': {
      const state = s('state') || 'open'
      if (!(STATES as readonly string[]).includes(state)) return 'Unknown state'
      const limit = typeof o.limit === 'number' && o.limit > 0 ? Math.min(Math.max(1, Math.floor(o.limit)), INBOX_MAX) : INBOX_PAGE
      const roots = (Array.isArray(o.roots) ? o.roots : []).filter((r): r is string => typeof r === 'string').slice(0, 200)
      return { op: 'inbox', roots, state: state as (typeof STATES)[number], limit }
    }
    case 'view':
    case 'diff':
    case 'checks': {
      const p = pr()
      return p ? { op: s('op') as 'view' | 'diff' | 'checks', ...p } : 'Not a pull request'
    }
    case 'act': {
      const p = pr()
      if (!p) return 'Not a pull request'
      const action = s('action')
      if (!(ACTIONS as readonly string[]).includes(action)) return 'Unknown action'
      return { op: 'act', ...p, action: action as (typeof ACTIONS)[number] }
    }
    case 'comment': {
      const p = pr()
      if (!p) return 'Not a pull request'
      const body = s('body')
      if (!body.trim() || body.length > 65_536) return 'A comment says something, not too much'
      return { op: 'comment', ...p, body }
    }
    case 'repo_prs':
      return folder(s('cwd')) ? { op: 'repo_prs', cwd: s('cwd') } : 'Not a folder'
    default:
      return 'Unknown request'
  }
}

/** Where `gh` is: on `PATH` first, then where Homebrew and installers put it (a Mac app's PATH is the system's). */
function ghPath(): string | undefined {
  const home = process.env.HOME || homedir()
  const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', join(home, '.local/bin'), join(home, 'bin')]
  for (const dir of dirs) {
    const path = join(dir, 'gh')
    try {
      if (statSync(path).isFile()) return path
    } catch {}
  }
  return undefined
}

function run(command: string, args: string[], cwd?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { cwd, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : '')) }),
    ).stdin?.end()
  })
}

async function gh(args: string[]): Promise<string> {
  const path = ghPath()
  if (!path) throw new Error('GitHub CLI (gh) is not installed on the computer: brew install gh, then gh auth login')
  const out = await run(path, args)
  if (out.ok) return out.stdout
  if (out.stderr.includes('gh auth login')) throw new Error('GitHub CLI on the computer is not signed in: run gh auth login')
  throw new Error(out.stderr.split('\n').map((l) => l.trim()).find(Boolean) ?? 'gh failed')
}

async function ghJson(args: string[]): Promise<unknown> {
  const text = await gh(args)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`gh answered something else: ${(error as Error).message}`)
  }
}

async function repoOfFolder(root: string): Promise<string | undefined> {
  const out = await run('git', ['-C', root, 'remote', 'get-url', 'origin'])
  return out.ok ? repoOfRemote(out.stdout.trim()) : undefined
}

const str = (v: unknown, k: string): string => {
  const x = (v as Json | null)?.[k]
  return typeof x === 'string' ? x : ''
}
const num = (v: unknown, k: string): number => {
  const x = (v as Json | null)?.[k]
  return typeof x === 'number' ? x : 0
}
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const login = (v: unknown): string => str((v as Json | null)?.author, 'login')
const names = (labels: unknown): string[] => arr(labels).map((l) => str(l, 'name')).filter(Boolean)

/** A pull request's conversation: its comments and the reviews that say something or decide, oldest first. */
export function discussion(v: unknown): Json[] {
  const out: Json[] = arr((v as Json)?.comments).map((c) => ({ author: login(c), body: str(c, 'body'), at: str(c, 'createdAt'), review: '' }))
  for (const r of arr((v as Json)?.reviews)) {
    const state = str(r, 'state')
    if (!str(r, 'body').trim() && state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') continue
    out.push({ author: login(r), body: str(r, 'body'), at: str(r, 'submittedAt'), review: state })
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)))
}

/** A row of `statusCheckRollup` (a check run or a commit status): name, workflow, how it went, its page. */
export function checkJson(c: unknown): Json {
  const ended = str(c, 'conclusion').toUpperCase()
  const state = str(c, 'state').toUpperCase()
  let how = 'running'
  if (ended === 'SUCCESS' || state === 'SUCCESS') how = 'passed'
  else if (['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(ended) || state === 'FAILURE' || state === 'ERROR') how = 'failed'
  else if (['SKIPPED', 'NEUTRAL', 'STALE'].includes(ended)) how = 'skipped'
  return { name: str(c, 'name') || str(c, 'context'), workflow: str(c, 'workflowName'), state: how, url: str(c, 'detailsUrl') || str(c, 'targetUrl') }
}

async function view(repo: string, number: number): Promise<Json> {
  const fields =
    'number,title,state,isDraft,author,body,url,headRefName,baseRefName,updatedAt,createdAt,additions,deletions,changedFiles,mergeable,reviewDecision,labels,assignees,comments,reviews'
  const v = await ghJson(['pr', 'view', String(number), '--repo', repo, '--json', fields])
  return {
    number: num(v, 'number'),
    title: str(v, 'title'),
    state: str(v, 'state'),
    draft: (v as Json).isDraft === true,
    author: login(v),
    body: str(v, 'body'),
    url: str(v, 'url'),
    head: str(v, 'headRefName'),
    base: str(v, 'baseRefName'),
    updatedAt: str(v, 'updatedAt'),
    additions: num(v, 'additions'),
    deletions: num(v, 'deletions'),
    changedFiles: num(v, 'changedFiles'),
    mergeable: str(v, 'mergeable'),
    reviewDecision: str(v, 'reviewDecision'),
    labels: names((v as Json).labels),
    createdAt: str(v, 'createdAt'),
    assignees: arr((v as Json).assignees).map((a) => str(a, 'login')).filter(Boolean),
    comments: discussion(v),
  }
}

/** Does `op` with this Mac's `gh`: the JSON the pages read. */
export async function runOp(op: GithubOp): Promise<Json> {
  switch (op.op) {
    case 'inbox': {
      const fields = 'number,title,repository,updatedAt,createdAt,isDraft,author,url,labels'
      const args = ['search', 'prs', '--involves', '@me', '--sort', 'updated', '--limit', String(op.limit), '--json', fields]
      if (op.state === 'merged') args.push('--merged')
      // Closed without being merged.
      else if (op.state === 'closed') args.push('--state', 'closed', '--', '-is:merged')
      else args.push('--state', 'open')
      // Asked to review: marked (a second, small search; only open ones ask).
      const asked =
        op.state === 'open'
          ? ghJson(['search', 'prs', '--state', 'open', '--review-requested', '@me', '--limit', '60', '--json', 'number,repository']).catch(() => [])
          : Promise.resolve([])
      const [involved, askedFor] = await Promise.all([ghJson(args), asked])
      const askedKeys = new Set(arr(askedFor).map((p) => `${str((p as Json).repository, 'nameWithOwner')}#${num(p, 'number')}`))
      const items = arr(involved)
        .map((p) => {
          const repo = str((p as Json).repository, 'nameWithOwner')
          const number = num(p, 'number')
          if (!repo || !number) return null
          return {
            repo,
            number,
            title: str(p, 'title'),
            url: str(p, 'url'),
            draft: (p as Json).isDraft === true,
            author: login(p),
            updatedAt: str(p, 'updatedAt'),
            createdAt: str(p, 'createdAt'),
            state: op.state,
            labels: names((p as Json).labels),
            reviewRequested: askedKeys.has(`${repo}#${number}`),
          }
        })
        .filter(Boolean)
      const local: Record<string, string> = {}
      for (const root of op.roots) {
        const repo = await repoOfFolder(root)
        if (repo && !(repo in local)) local[repo] = root
      }
      const answer = { items, local }
      saveInbox(`inbox:${op.state}`, answer)
      return answer
    }
    case 'view':
      return view(op.repo, op.number)
    case 'diff': {
      let patch = await gh(['pr', 'diff', String(op.number), '--repo', op.repo])
      const truncated = Buffer.byteLength(patch) > MAX_DIFF_BYTES
      if (truncated) {
        patch = Buffer.from(patch).subarray(0, MAX_DIFF_BYTES).toString('utf8').replace(/�$/, '')
        // At a file's start, so no file shows half.
        const at = patch.lastIndexOf('\ndiff --git ')
        if (at >= 0) patch = patch.slice(0, at + 1)
      }
      return { patch, truncated }
    }
    case 'checks': {
      const v = await ghJson(['pr', 'view', String(op.number), '--repo', op.repo, '--json', 'statusCheckRollup'])
      return { checks: arr((v as Json).statusCheckRollup).map(checkJson) }
    }
    case 'act': {
      const n = String(op.number)
      const args: Record<string, string[]> = {
        merge: ['pr', 'merge', n, '--repo', op.repo, '--merge'],
        squash: ['pr', 'merge', n, '--repo', op.repo, '--squash'],
        rebase: ['pr', 'merge', n, '--repo', op.repo, '--rebase'],
        draft: ['pr', 'ready', n, '--repo', op.repo, '--undo'],
        ready: ['pr', 'ready', n, '--repo', op.repo],
        close: ['pr', 'close', n, '--repo', op.repo],
        reopen: ['pr', 'reopen', n, '--repo', op.repo],
      }
      await gh(args[op.action])
      // The pull request as it is now.
      return view(op.repo, op.number)
    }
    case 'comment':
      await gh(['pr', 'comment', String(op.number), '--repo', op.repo, '--body', op.body])
      return view(op.repo, op.number)
    case 'repo_prs': {
      const repo = await repoOfFolder(op.cwd)
      if (!repo) throw new Error('This folder has no GitHub remote')
      const list = await ghJson(['pr', 'list', '--repo', repo, '--state', 'all', '--limit', '60', '--json', 'number,title,state,isDraft,author,updatedAt,headRefName,url'])
      const items = arr(list).map((p) => ({
        number: num(p, 'number'),
        title: str(p, 'title'),
        state: str(p, 'state').toLowerCase(),
        draft: (p as Json).isDraft === true,
        author: login(p),
        updatedAt: str(p, 'updatedAt'),
        head: str(p, 'headRefName'),
        url: str(p, 'url'),
      }))
      return { repo, items }
    }
  }
}

// ----------------------------------------------------------------- kept

function readJson(name: string): Json {
  try {
    const v = JSON.parse(readFileSync(dataPath(name), 'utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {}
  } catch {
    return {}
  }
}

function writeJson(name: string, value: Json): void {
  try {
    mkdirSync(dataDir(), { recursive: true })
    writeFileSync(dataPath(name), JSON.stringify(value))
  } catch {}
}

function saveInbox(key: string, value: Json): void {
  const all = readJson('github-inbox.json')
  all[key] = value
  writeJson('github-inbox.json', all)
}

export function registerGithub(): void {
  ipcMain.handle('github:run', async (_event, request: unknown): Promise<GithubResult> => {
    const op = checkOp(request)
    if (typeof op === 'string') return { ok: false, error: op }
    try {
      return { ok: true, value: await runOp(op) }
    } catch (error) {
      return { ok: false, error: (error as Error).message }
    }
  })
  // The inbox's last answers, by `inbox:<state>`.
  ipcMain.handle('github:cachedInbox', () => (existsSync(dataPath('github-inbox.json')) ? readJson('github-inbox.json') : {}))
  // `repo#number` → the `updatedAt` it had when last seen.
  ipcMain.handle('github:seen', () => readJson('github-seen.json'))
  ipcMain.handle('github:setSeen', (_event, seen: unknown) => {
    if (!seen || typeof seen !== 'object' || Array.isArray(seen)) return
    const clean = Object.fromEntries(Object.entries(seen as Json).filter(([k, v]) => typeof v === 'string' && k.length < 300))
    writeJson('github-seen.json', clean)
  })
}
