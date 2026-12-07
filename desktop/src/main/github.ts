// Pull requests on GitHub, through this computer's `gh` (its own sign-in:
// Aries keeps no token): the
// inbox of those that involve the user, one pull request, its diff, its
// checks, an action (merge, squash, rebase, draft, ready, close, reopen) and
// a comment. Each answer is the JSON the page's views read.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { ipcMain } from 'electron'

import type { GithubAnswer, GithubOp } from '../shared/github'

type Json = Record<string, unknown>

const MAX_DIFF_BYTES = 2 * 1024 * 1024
const ACTIONS = ['merge', 'squash', 'rebase', 'draft', 'ready', 'close', 'reopen']

/** `owner/name`, as GitHub writes them. */
export function validRepo(repo: unknown): repo is string {
  if (typeof repo !== 'string') return false
  const parts = repo.split('/')
  const ok = (s: string) => !!s && s.length <= 100 && /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..'
  return parts.length === 2 && ok(parts[0]) && ok(parts[1])
}

/** `owner/name` of a GitHub remote (`git@github.com:o/n.git`, `https://github.com/o/n`). */
export function repoOfRemote(remote: string): string | null {
  const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)(.+)$/.exec(remote.trim())
  if (!m) return null
  const repo = m[1].replace(/\/+$/, '').replace(/\.git$/, '')
  return validRepo(repo) ? repo : null
}

/** Where `gh` is: an app opened from the Finder has only the system's PATH. */
function ghPath(): string | null {
  const home = homedir()
  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    join(home, '.local/bin'),
    join(home, 'bin'),
    ...(process.env.PATH ?? '').split(delimiter),
  ]
  return dirs.map((d) => join(d, 'gh')).find((p) => existsSync(p)) ?? null
}

function exec(file: string, args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout, stderr) =>
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        }),
    )
  })
}

async function gh(args: string[]): Promise<string> {
  const path = ghPath()
  if (!path) throw new Error('GitHub CLI (gh) is not installed on the computer: brew install gh, then gh auth login')
  const out = await exec(path, args)
  if (out.code === 0) return out.stdout
  if (out.stderr.includes('gh auth login'))
    throw new Error('GitHub CLI on the computer is not signed in: run gh auth login')
  throw new Error(
    out.stderr
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? 'gh failed',
  )
}

async function ghJson(args: string[]): Promise<unknown> {
  const text = await gh(args)
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new Error(`gh answered something else: ${(e as Error).message}`)
  }
}

async function repoOfFolder(root: string): Promise<string | null> {
  const out = await exec('git', ['-C', root, 'remote', 'get-url', 'origin'])
  return out.code === 0 ? repoOfRemote(out.stdout) : null
}

const s = (v: unknown, k: string): string => {
  const x = (v as Json | null)?.[k]
  return typeof x === 'string' ? x : ''
}
const n = (v: unknown, k: string): number => {
  const x = (v as Json | null)?.[k]
  return typeof x === 'number' ? x : 0
}
const arr = (v: unknown, k: string): unknown[] => {
  const x = (v as Json | null)?.[k]
  return Array.isArray(x) ? x : []
}
const names = (labels: unknown[]): string[] => labels.map((l) => s(l, 'name')).filter(Boolean)
const login = (x: unknown): string => s((x as Json | null)?.author, 'login')

/** A pull request's conversation: its comments and its reviews (those that say something, or decide), oldest first. */
export function discussion(v: unknown): Json[] {
  const out: Json[] = arr(v, 'comments').map((c) => ({
    author: login(c),
    body: s(c, 'body'),
    at: s(c, 'createdAt'),
    review: '',
  }))
  for (const r of arr(v, 'reviews')) {
    const state = s(r, 'state')
    if (!s(r, 'body').trim() && state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') continue
    out.push({ author: login(r), body: s(r, 'body'), at: s(r, 'submittedAt'), review: state })
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)))
}

/** A row of `statusCheckRollup` (a check run or a commit status): its name, workflow, how it went and its page. */
export function checkJson(c: unknown): Json {
  const ended = s(c, 'conclusion').toUpperCase()
  const state = s(c, 'state').toUpperCase()
  const how =
    ended === 'SUCCESS' || state === 'SUCCESS'
      ? 'passed'
      : ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(ended) ||
          state === 'FAILURE' ||
          state === 'ERROR'
        ? 'failed'
        : ['SKIPPED', 'NEUTRAL', 'STALE'].includes(ended)
          ? 'skipped'
          : 'running'
  return {
    name: s(c, 'name') || s(c, 'context'),
    workflow: s(c, 'workflowName'),
    state: how,
    url: s(c, 'detailsUrl') || s(c, 'targetUrl'),
  }
}

async function view(repo: string, number: number): Promise<Json> {
  const fields =
    'number,title,state,isDraft,author,body,url,headRefName,baseRefName,updatedAt,createdAt,additions,deletions,changedFiles,mergeable,reviewDecision,labels,assignees,comments,reviews'
  const v = (await ghJson(['pr', 'view', String(number), '--repo', repo, '--json', fields])) as Json
  return {
    number: n(v, 'number'),
    title: s(v, 'title'),
    state: s(v, 'state'),
    draft: v.isDraft === true,
    author: login(v),
    body: s(v, 'body'),
    url: s(v, 'url'),
    head: s(v, 'headRefName'),
    base: s(v, 'baseRefName'),
    updatedAt: s(v, 'updatedAt'),
    additions: n(v, 'additions'),
    deletions: n(v, 'deletions'),
    changedFiles: n(v, 'changedFiles'),
    mergeable: s(v, 'mergeable'),
    reviewDecision: s(v, 'reviewDecision'),
    labels: names(arr(v, 'labels')),
    createdAt: s(v, 'createdAt'),
    assignees: arr(v, 'assignees')
      .map((a) => s(a, 'login'))
      .filter(Boolean),
    comments: discussion(v),
  }
}

/** Whether a pull request as read shows `action` done. */
export function shows(action: string, v: Json): boolean {
  const state = String(v.state ?? '').toUpperCase()
  switch (action) {
    case 'merge':
    case 'squash':
    case 'rebase':
      return state === 'MERGED'
    case 'close':
      return state === 'CLOSED'
    case 'reopen':
      return state === 'OPEN'
    case 'draft':
      return v.draft === true
    case 'ready':
      return v.draft === false
    default:
      return true
  }
}

/** Waits between reads of a pull request just acted on. */
export const SETTLE_WAITS = [600, 1000, 1500, 2000, 3000]

/**
 * The pull request after `action`: GitHub's reads lag its writes, so a merge
 * just done can still read open. Read again until it shows, a few times.
 */
async function settledView(repo: string, number: number, action: string): Promise<Json> {
  let v = await view(repo, number)
  for (const wait of SETTLE_WAITS) {
    if (shows(action, v)) break
    await new Promise((done) => setTimeout(done, wait))
    v = await view(repo, number)
  }
  return v
}

/** Does `op` with this computer's `gh`. */
export async function runGithub(op: GithubOp): Promise<Json> {
  if (op.op !== 'inbox' && op.op !== 'repo') {
    if (!validRepo(op.repo)) throw new Error('Not a repository')
    if (!Number.isInteger(op.number) || op.number <= 0) throw new Error('Not a pull request')
  }
  switch (op.op) {
    case 'inbox': {
      const limit = String(Math.min(500, Math.max(1, Math.floor(op.limit) || 80)))
      const args = [
        'search',
        'prs',
        '--involves',
        '@me',
        '--sort',
        'updated',
        '--limit',
        limit,
        '--json',
        'number,title,repository,updatedAt,createdAt,isDraft,author,url,labels',
      ]
      if (op.state === 'merged') args.push('--merged')
      else if (op.state === 'closed') args.push('--state', 'closed', '--', '-is:merged')
      else args.push('--state', 'open')
      const open = op.state !== 'merged' && op.state !== 'closed'
      const asking = open
        ? ghJson([
            'search',
            'prs',
            '--state',
            'open',
            '--review-requested',
            '@me',
            '--limit',
            '60',
            '--json',
            'number,repository',
          ]).catch(() => [])
        : Promise.resolve([])
      const [involved, asked] = await Promise.all([ghJson(args), asking])
      const askedKeys = new Set(
        (Array.isArray(asked) ? asked : []).map(
          (p) => `${s((p as Json).repository, 'nameWithOwner')}#${n(p, 'number')}`,
        ),
      )
      const items = (Array.isArray(involved) ? involved : []).flatMap((p) => {
        const repo = s((p as Json).repository, 'nameWithOwner')
        const number = n(p, 'number')
        if (!repo || !number) return []
        return [
          {
            repo,
            number,
            title: s(p, 'title'),
            url: s(p, 'url'),
            draft: (p as Json).isDraft === true,
            author: login(p),
            updatedAt: s(p, 'updatedAt'),
            createdAt: s(p, 'createdAt'),
            state: op.state,
            labels: names(arr(p, 'labels')),
            reviewRequested: askedKeys.has(`${repo}#${number}`),
          },
        ]
      })
      const local: Json = {}
      for (const root of (op.roots ?? []).filter((r) => typeof r === 'string' && r.startsWith('/'))) {
        const repo = await repoOfFolder(root)
        if (repo && !(repo in local)) local[repo] = root
      }
      return { items, local }
    }
    case 'repo': {
      if (typeof op.root !== 'string' || !op.root.startsWith('/')) throw new Error('Not a folder')
      const repo = await repoOfFolder(op.root)
      if (!repo) throw new Error('This folder has no GitHub remote')
      const state = ['open', 'closed', 'merged', 'all'].includes(op.state) ? op.state : 'open'
      const limit = String(Math.min(500, Math.max(1, Math.floor(op.limit) || 80)))
      const list = await ghJson([
        'pr',
        'list',
        '--repo',
        repo,
        '--state',
        state,
        // Asked of GitHub, not picked from the list: one's own may be older than the newest `limit`.
        ...(op.mine === true ? ['--author', '@me'] : []),
        // Merged ones are closed too, to `gh`: they would fill the list.
        ...(state === 'closed' ? ['--search', '-is:merged'] : []),
        '--limit',
        limit,
        '--json',
        'number,title,state,updatedAt,createdAt,isDraft,author,url,labels',
      ])
      const items = (Array.isArray(list) ? list : []).flatMap((p) => {
        const number = n(p, 'number')
        if (!number) return []
        return [
          {
            repo,
            number,
            title: s(p, 'title'),
            url: s(p, 'url'),
            draft: (p as Json).isDraft === true,
            author: login(p),
            updatedAt: s(p, 'updatedAt'),
            createdAt: s(p, 'createdAt'),
            state: s(p, 'state').toLowerCase(),
            labels: names(arr(p, 'labels')),
            reviewRequested: false,
          },
        ]
      })
      items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      // `mine` again: how a phone knows this computer's Aries asked for them alone.
      return { items, local: { [repo]: op.root }, ...(op.mine === true ? { mine: true } : {}) }
    }
    case 'view':
      return view(op.repo, op.number)
    case 'diff': {
      let patch = await gh(['pr', 'diff', String(op.number), '--repo', op.repo])
      const truncated = Buffer.byteLength(patch) > MAX_DIFF_BYTES
      if (truncated) {
        patch = Buffer.from(patch).subarray(0, MAX_DIFF_BYTES).toString()
        // At a file's start, so no file shows half.
        const cut = patch.lastIndexOf('\ndiff --git ')
        if (cut > 0) patch = patch.slice(0, cut + 1)
      }
      return { patch, truncated }
    }
    case 'checks': {
      const v = await ghJson(['pr', 'view', String(op.number), '--repo', op.repo, '--json', 'statusCheckRollup'])
      return { checks: arr(v, 'statusCheckRollup').map(checkJson) }
    }
    case 'act': {
      if (!ACTIONS.includes(op.action)) throw new Error('Unknown action')
      const num = String(op.number)
      const args: Record<string, string[]> = {
        merge: ['pr', 'merge', num, '--repo', op.repo, '--merge'],
        squash: ['pr', 'merge', num, '--repo', op.repo, '--squash'],
        rebase: ['pr', 'merge', num, '--repo', op.repo, '--rebase'],
        draft: ['pr', 'ready', num, '--repo', op.repo, '--undo'],
        ready: ['pr', 'ready', num, '--repo', op.repo],
        close: ['pr', 'close', num, '--repo', op.repo],
        reopen: ['pr', 'reopen', num, '--repo', op.repo],
      }
      await gh(args[op.action])
      return settledView(op.repo, op.number, op.action)
    }
    case 'comment':
      if (typeof op.body !== 'string' || !op.body.trim()) throw new Error('An empty comment')
      await gh(['pr', 'comment', String(op.number), '--repo', op.repo, '--body', op.body])
      return view(op.repo, op.number)
  }
}

export function registerGithub(): void {
  ipcMain.handle('github:run', async (_event, op: GithubOp): Promise<GithubAnswer> => {
    try {
      return { ok: true, value: await runGithub(op) }
    } catch (error) {
      return { ok: false, error: (error as Error).message }
    }
  })
}
