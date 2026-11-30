// A checkout's git state as the service answers it: status, pull request,
// commits, scripts. Read leniently, as `lib/model.ts` reads records;
// ported from `src/daemon/connection.rs`. Pure: tested in `git.test.ts`.

type Json = Record<string, unknown>

const str = (o: Json | undefined, k: string): string | undefined => (typeof o?.[k] === 'string' ? (o[k] as string) : undefined)
const num = (o: Json | undefined, k: string): number | undefined => (typeof o?.[k] === 'number' ? (o[k] as number) : undefined)
const obj = (o: Json | undefined, k: string): Json | undefined => {
  const x = o?.[k]
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Json) : undefined
}

export interface GitStatus {
  isGit: boolean
  branch?: string
  dirty: boolean
  /** `origin/main`: what the branch merges into. */
  baseRef?: string
  ahead: number
  behind: number
  /** Whether the branch has an upstream to be ahead or behind of. */
  tracking: boolean
  hasRemote: boolean
}

export function gitStatusOf(p: Json): GitStatus {
  const ab = obj(p, 'aheadBehind')
  const ahead = num(p, 'aheadOfOrigin') ?? num(ab, 'ahead')
  const behind = num(p, 'behindOfOrigin') ?? num(ab, 'behind')
  return {
    isGit: p.isGit === true,
    branch: str(p, 'currentBranch') || undefined,
    dirty: p.isDirty === true,
    baseRef: str(p, 'baseRef'),
    ahead: ahead ?? 0,
    behind: behind ?? 0,
    tracking: ahead !== undefined || behind !== undefined,
    hasRemote: p.hasRemote === true,
  }
}

export interface Check {
  name: string
  /** `success` | `failure` | `pending` | … as GitHub says it. */
  status: string
}

export interface PullRequest {
  number?: number
  url: string
  title: string
  /** `OPEN` | `CLOSED` | `MERGED` */
  state: string
  merged: boolean
  draft: boolean
  base: string
  head: string
  mergeable: string
  review?: string
  checks: Check[]
}

/** `null` when the branch has none. */
export function pullRequestOf(p: Json): PullRequest | null {
  const st = obj(p, 'status')
  if (!st) return null
  const checks = (Array.isArray(st.checks) ? st.checks : Array.isArray(st.statusCheckRollup) ? st.statusCheckRollup : [])
    .map((c): Check | null => {
      const cj = c as Json
      const name = str(cj, 'name') ?? str(cj, 'context')
      if (!name) return null
      // `gh`'s rollup says `conclusion` once a run is done, `status` while it runs.
      return { name, status: (str(cj, 'conclusion') || str(cj, 'status') || str(cj, 'state') || '').toLowerCase() }
    })
    .filter((c): c is Check => !!c)
  const state = (str(st, 'state') ?? '').toUpperCase()
  return {
    number: num(st, 'number'),
    url: str(st, 'url') ?? '',
    title: str(st, 'title') ?? '',
    state,
    merged: st.isMerged === true || state === 'MERGED',
    draft: st.isDraft === true,
    base: str(st, 'baseRefName') ?? '',
    head: str(st, 'headRefName') ?? '',
    mergeable: str(st, 'mergeable') ?? '',
    review: str(st, 'reviewDecision') || undefined,
    checks,
  }
}

export type PrTone = 'open' | 'draft' | 'merged' | 'closed'

export function prTone(pr: PullRequest): PrTone {
  if (pr.merged) return 'merged'
  if (pr.state === 'CLOSED') return 'closed'
  return pr.draft ? 'draft' : 'open'
}

export const prIsOpen = (pr: PullRequest | null | undefined): pr is PullRequest => !!pr && prTone(pr) !== 'merged' && prTone(pr) !== 'closed'

export type CheckTone = 'pass' | 'fail' | 'pending' | 'skip'

export function checkTone(status: string): CheckTone {
  const s = status.toLowerCase()
  if (['success', 'pass', 'passed', 'completed', 'neutral'].includes(s)) return 'pass'
  if (['failure', 'fail', 'failed', 'error', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(s)) return 'fail'
  if (['skipped', 'skipping', 'stale'].includes(s)) return 'skip'
  return 'pending'
}

/** All the checks at once: failing if one fails, pending while one runs, else passing. */
export function checksSummary(checks: Check[]): { tone: CheckTone; passed: number; failed: number; pending: number } | null {
  if (!checks.length) return null
  let passed = 0
  let failed = 0
  let pending = 0
  for (const c of checks) {
    const t = checkTone(c.status)
    if (t === 'fail') failed++
    else if (t === 'pending') pending++
    else passed++
  }
  return { tone: failed ? 'fail' : pending ? 'pending' : 'pass', passed, failed, pending }
}

export interface CommitFile {
  path: string
  additions: number
  deletions: number
  binary?: boolean
}

export interface Commit {
  sha: string
  short: string
  subject: string
  author: string
  date: string
  pushed?: boolean
  /** `undefined` until known: the service's list does not always say. */
  files?: CommitFile[]
}

export function commitsOf(p: Json): Commit[] {
  return (Array.isArray(p.commits) ? p.commits : [])
    .map((c): Commit | null => {
      const cj = c as Json
      const sha = str(cj, 'sha')
      if (!sha) return null
      return {
        sha,
        short: str(cj, 'shortSha') || sha.slice(0, 7),
        subject: str(cj, 'subject') ?? '',
        author: str(cj, 'authorName') ?? '',
        date: str(cj, 'authorDate') ?? '',
        pushed: typeof cj.isOnRemote === 'boolean' ? cj.isOnRemote : undefined,
        files: Array.isArray(cj.files)
          ? cj.files
              .map((f) => {
                const fj = f as Json
                const path = str(fj, 'path')
                return path ? { path, additions: num(fj, 'additions') ?? 0, deletions: num(fj, 'deletions') ?? 0 } : null
              })
              .filter((f): f is CommitFile => !!f)
          : undefined,
      }
    })
    .filter((c): c is Commit => !!c)
}

/** `git diff-tree --numstat -z` output: `added\tremoved\tpath\0` each, `-` for binary counts. */
export function numstatOf(text: string): CommitFile[] {
  return text
    .split('\0')
    .filter(Boolean)
    .map((row): CommitFile | null => {
      const [a, d, ...rest] = row.split('\t')
      const path = rest.join('\t').replace(/^\n+/, '')
      if (!path) return null
      const binary = a === '-' && d === '-'
      return { path, additions: binary ? 0 : Number(a) || 0, deletions: binary ? 0 : Number(d) || 0, binary }
    })
    .filter((f): f is CommitFile => !!f)
}

export interface Script {
  name: string
  /** A long-running service (with health and a URL), not a one-off script. */
  service: boolean
  running: boolean
  healthy?: boolean
  url?: string
}

/** A workspace record's `scripts` (from `paseo.json`). */
export function scriptsOf(record: unknown): Script[] {
  const list = (record as Json | null)?.scripts
  if (!Array.isArray(list)) return []
  return list
    .map((s): Script | null => {
      const sj = s as Json
      const name = str(sj, 'scriptName')
      if (!name) return null
      const health = str(sj, 'health')
      const port = num(sj, 'port')
      return {
        name,
        service: str(sj, 'type') !== 'script',
        running: str(sj, 'lifecycle') === 'running',
        healthy: health ? health === 'healthy' : undefined,
        url: str(sj, 'localProxyUrl') || str(sj, 'proxyUrl') || (port ? `http://localhost:${port}` : undefined),
      }
    })
    .filter((s): s is Script => !!s)
}

/**
 * The branches to offer for switching to: local ones, and remote ones
 * with no local branch of their name (switching to one makes it);
 * `origin/HEAD` and the bare remote name left out.
 */
export function branchChoices(refs: string[], remotes = ['origin', 'upstream']): string[] {
  const isRemote = (r: string) => remotes.some((m) => r.startsWith(`${m}/`))
  const local = new Set(refs.filter((r) => !isRemote(r)))
  const out: string[] = []
  for (const r of refs) {
    if (remotes.includes(r) || /\/HEAD$/.test(r)) continue
    if (isRemote(r) && local.has(r.slice(r.indexOf('/') + 1))) continue
    if (!out.includes(r)) out.push(r)
  }
  return out
}
