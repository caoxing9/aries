// Pull requests as the pages read them (the NSH app's `src/github.rs` and
// `src/ui/shared/github.rs`): the inbox and its filters, one pull request,
// its checks, the prompt that asks an agent to fix them, how long ago, and
// a patch read into files for the diff view. Pure: tested in `model.test.ts`.

import { t, tf, isZh } from '@/i18n'
import type { DiffFile, DiffHunk, DiffLine } from '@/features/review/diff'

type Json = Record<string, unknown>

export const INBOX_PAGE = 80
export const INBOX_MAX = 500
export const STATES = ['open', 'merged', 'closed'] as const
export type State = (typeof STATES)[number]
export type Action = 'merge' | 'squash' | 'rebase' | 'draft' | 'ready' | 'close' | 'reopen'

const str = (v: unknown, k: string): string => {
  const x = (v as Json | null)?.[k]
  return typeof x === 'string' ? x : ''
}
const num = (v: unknown, k: string): number => {
  const x = (v as Json | null)?.[k]
  return typeof x === 'number' ? x : 0
}
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

export interface InboxItem {
  repo: string
  number: number
  title: string
  url: string
  draft: boolean
  author: string
  updatedAt: string
  createdAt: string
  /** `open`, `merged` or `closed`: the state it was asked for in. */
  state: string
  labels: string[]
  /** The user is asked to review it. */
  reviewRequested: boolean
}

export interface Inbox {
  items: InboxItem[]
  /** The project folder here of each repository found: `repo` → folder. */
  local: Record<string, string>
}

export function inboxOf(v: unknown): Inbox {
  const items = (Array.isArray((v as Json)?.items) ? ((v as Json).items as unknown[]) : [])
    .filter((i) => typeof (i as Json)?.number === 'number')
    .map((i) => ({
      repo: str(i, 'repo'),
      number: num(i, 'number'),
      title: str(i, 'title'),
      url: str(i, 'url'),
      draft: (i as Json).draft === true,
      author: str(i, 'author'),
      updatedAt: str(i, 'updatedAt'),
      createdAt: str(i, 'createdAt'),
      state: str(i, 'state'),
      labels: strings((i as Json).labels),
      reviewRequested: (i as Json).reviewRequested === true,
    }))
  const local: Record<string, string> = {}
  const l = (v as Json)?.local
  if (l && typeof l === 'object') for (const [repo, path] of Object.entries(l as Json)) if (typeof path === 'string') local[repo] = path
  return { items, local }
}

/** The project folder here of `repo`, if one is. */
export function localOf(inbox: Inbox, repo: string): string | undefined {
  const key = Object.keys(inbox.local).find((r) => r.toLowerCase() === repo.toLowerCase())
  return key ? inbox.local[key] : undefined
}

export interface Comment {
  author: string
  body: string
  at: string
  /** A review's decision (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`); empty for a comment. */
  review: string
}

export interface Detail {
  number: number
  title: string
  /** `OPEN`, `CLOSED` or `MERGED`. */
  state: string
  draft: boolean
  author: string
  body: string
  url: string
  head: string
  base: string
  updatedAt: string
  createdAt: string
  additions: number
  deletions: number
  changedFiles: number
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN`. */
  mergeable: string
  reviewDecision: string
  labels: string[]
  assignees: string[]
  /** Its conversation, oldest first. */
  comments: Comment[]
}

export function detailOf(v: unknown): Detail {
  return {
    number: num(v, 'number'),
    title: str(v, 'title'),
    state: str(v, 'state'),
    draft: (v as Json)?.draft === true,
    author: str(v, 'author'),
    body: str(v, 'body'),
    url: str(v, 'url'),
    head: str(v, 'head'),
    base: str(v, 'base'),
    updatedAt: str(v, 'updatedAt'),
    createdAt: str(v, 'createdAt'),
    additions: num(v, 'additions'),
    deletions: num(v, 'deletions'),
    changedFiles: num(v, 'changedFiles'),
    mergeable: str(v, 'mergeable'),
    reviewDecision: str(v, 'reviewDecision'),
    labels: strings((v as Json)?.labels),
    assignees: strings((v as Json)?.assignees),
    comments: (Array.isArray((v as Json)?.comments) ? ((v as Json).comments as unknown[]) : []).map((c) => ({
      author: str(c, 'author'),
      body: str(c, 'body'),
      at: str(c, 'at'),
      review: str(c, 'review'),
    })),
  }
}

export const isOpen = (d: Detail): boolean => d.state.toLowerCase() === 'open'
export const isMerged = (d: Detail): boolean => d.state.toLowerCase() === 'merged'

export type CheckState = 'passed' | 'failed' | 'running' | 'skipped'

export interface Check {
  name: string
  workflow: string
  state: CheckState
  url: string
}

export function checksOf(v: unknown): Check[] {
  const list = Array.isArray((v as Json)?.checks) ? ((v as Json).checks as unknown[]) : []
  return list.map((c) => {
    const s = str(c, 'state')
    return { name: str(c, 'name'), workflow: str(c, 'workflow'), state: s === 'passed' || s === 'failed' || s === 'skipped' ? s : 'running', url: str(c, 'url') }
  })
}

/** What an agent is asked to fix the failing `checks` of a pull request (the NSH app's words, in English: the agent reads them). */
export function fixPrompt(repo: string, d: Detail, failing: Check[]): string {
  const evidence = failing.map((c) => `- ${c.workflow ? `${c.workflow} / ` : ''}${c.name}: ${c.url}`)
  return `Investigate and repair the failing CI checks of ${repo}#${d.number} (${d.title}): ${d.url}\n\nFailing:\n${evidence.join('\n')}\n\nRead the check logs (\`gh run view --log-failed\`), reproduce the failures, fix them on the branch ${d.head}, and run the relevant checks before pushing.`
}

/** The repository and number of a pull request's address. */
export function ofUrl(url: string): { repo: string; number: number } | null {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url.trim())
  if (!m) return null
  const number = Number(m[3])
  return number > 0 ? { repo: `${m[1]}/${m[2]}`, number } : null
}

/**
 * The pull requests by repository: the repositories with a project here
 * first, then by their latest; in each, the ones asking for a review first,
 * then the latest.
 */
export function byRepository(inbox: Inbox, items: InboxItem[]): [string, InboxItem[]][] {
  const sorted = [...items].sort((a, b) => Number(b.reviewRequested) - Number(a.reviewRequested) || b.updatedAt.localeCompare(a.updatedAt))
  const groups: [string, InboxItem[]][] = []
  for (const item of sorted) {
    const g = groups.find(([r]) => r === item.repo)
    if (g) g[1].push(item)
    else groups.push([item.repo, [item]])
  }
  const latest = (g: InboxItem[]) => g.reduce((m, i) => (i.updatedAt > m ? i.updatedAt : m), '')
  return groups.sort(
    ([ra, a], [rb, b]) => Number(!!localOf(inbox, rb)) - Number(!!localOf(inbox, ra)) || latest(b).localeCompare(latest(a)),
  )
}

/** The desktop inbox's filters: the states shown (none picked: all), the repositories hidden, how recent, asked to review, the words searched for. */
export interface DeskInbox {
  /** Open, draft, merged, closed. */
  status: [boolean, boolean, boolean, boolean]
  hidden: string[]
  time: 'all' | 'day' | 'week' | 'month'
  reviewOnly: boolean
  query: string
}

export const noFilters = (): DeskInbox => ({ status: [false, false, false, false], hidden: [], time: 'all', reviewOnly: false, query: '' })

export const narrowed = (f: DeskInbox): boolean => f.status.some(Boolean) || f.hidden.length > 0 || f.time !== 'all' || f.reviewOnly

/** The inbox's states to ask for. */
export function statesOf(f: DeskInbox): State[] {
  const [open, draft, merged, closed] = f.status
  if (!(open || draft || merged || closed)) return [...STATES]
  const out: State[] = []
  if (open || draft) out.push('open')
  if (merged) out.push('merged')
  if (closed) out.push('closed')
  return out
}

/** Whether `item` shows, updated `age` seconds ago (when known). */
export function shows(f: DeskInbox, item: InboxItem, age?: number): boolean {
  const [open, draft, merged, closed] = f.status
  if (open || draft || merged || closed) {
    const ok = item.state === 'merged' ? merged : item.state === 'closed' ? closed : item.draft ? draft : open
    if (!ok) return false
  }
  if (f.hidden.some((r) => r.toLowerCase() === item.repo.toLowerCase()) || (f.reviewOnly && !item.reviewRequested)) return false
  const span = { all: 0, day: 86_400, week: 7 * 86_400, month: 30 * 86_400 }[f.time]
  if (span > 0 && age !== undefined && age > span) return false
  const q = f.query.trim().toLowerCase()
  return (
    !q ||
    item.title.toLowerCase().includes(q) ||
    item.repo.toLowerCase().includes(q) ||
    `#${item.number}`.includes(q) ||
    item.author.toLowerCase().includes(q)
  )
}

/** The pull requests of the states asked for, together, the latest first, each once. */
export function deskItems(answers: Record<string, Inbox | undefined>, states: State[]): InboxItem[] {
  const items: InboxItem[] = []
  for (const state of states) {
    for (const item of answers[state]?.items ?? []) {
      const it = item.state ? item : { ...item, state }
      if (!items.some((i) => i.repo === it.repo && i.number === it.number)) items.push(it)
    }
  }
  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export const seenKey = (item: Pick<InboxItem, 'repo' | 'number'>): string => `${item.repo}#${item.number}`

/** Whether `item` changed since it was last seen. */
export function unseen(seen: Record<string, string>, item: InboxItem): boolean {
  const at = seen[seenKey(item)]
  return at === undefined || at < item.updatedAt
}

/** Seconds since `at` (an ISO time), or undefined. */
export function ageOf(at: string, now = Date.now()): number | undefined {
  const ms = Date.parse(at)
  return Number.isNaN(ms) ? undefined : Math.max(0, Math.floor((now - ms) / 1000))
}

/** How long ago `at` was, in words ("25 minutes ago", "25 分钟前"); empty when it does not parse. */
export function agoLong(at: string, now = Date.now()): string {
  const n = ageOf(at, now)
  if (n === undefined) return ''
  const zh = isZh()
  if (n < 60) return zh ? '刚刚' : 'just now'
  const [count, en, cn] =
    n < 3600
      ? [Math.floor(n / 60), 'minute', '分钟']
      : n < 86_400
        ? [Math.floor(n / 3600), 'hour', '小时']
        : n < 86_400 * 30
          ? [Math.floor(n / 86_400), 'day', '天']
          : n < 86_400 * 365
            ? [Math.floor(n / (86_400 * 30)), 'month', '个月']
            : [Math.floor(n / (86_400 * 365)), 'year', '年']
  return zh ? `${count} ${cn}前` : `${count} ${en}${count === 1 ? '' : 's'} ago`
}

/** What an action asks before it is done: its question, what it does, its button. */
export function actionCopy(action: Action, base: string, head: string): [string, string, string] {
  const source = head ? `“${head}”` : t('this branch')
  const dest = base ? `“${base}”` : t('the base branch')
  switch (action) {
    case 'merge':
      return [t('Merge this pull request?'), tf('Every commit from {} will be added to {} with a merge commit.', source, dest), t('Merge pull request')]
    case 'squash':
      return [t('Squash and merge?'), tf('The commits from {} will be combined into one commit on {}.', source, dest), t('Squash and merge')]
    case 'rebase':
      return [t('Rebase and merge?'), tf('The commits from {} will be rebased individually onto {}.', source, dest), t('Rebase and merge')]
    case 'draft':
      return [t('Convert to draft?'), t('Reviewers will see that this pull request is not ready to merge.'), t('Convert to draft')]
    case 'ready':
      return [t('Mark as ready for review?'), t('Reviewers will see that this pull request is ready for feedback.'), t('Ready for review')]
    case 'close':
      return [t('Close this pull request?'), t('The pull request will close without merging. You can reopen it later.'), t('Close pull request')]
    case 'reopen':
      return [t('Reopen this pull request?'), t('The pull request will return to the open state.'), t('Reopen pull request')]
  }
}

// ------------------------------------------------------------------ a patch

/** `gh pr diff`'s unified patch, read into one file each, as the diff view draws them. */
export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | null = null
  let hunk: DiffHunk | null = null
  const unquote = (p: string) => p.replace(/^"(.*)"$/, '$1')
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      file = { path: unquote(m?.[2] ?? line.slice(11)), isNew: false, isDeleted: false, additions: 0, deletions: 0, status: 'ok', hunks: [] }
      if (m && m[1] !== m[2]) file.oldPath = unquote(m[1])
      files.push(file)
      hunk = null
      continue
    }
    if (!file) continue
    if (!hunk) {
      if (line.startsWith('new file mode')) file.isNew = true
      else if (line.startsWith('deleted file mode')) file.isDeleted = true
      else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.status = 'binary'
      else if (line.startsWith('+++ ') && line !== '+++ /dev/null') file.path = unquote(line.slice(4).replace(/^b\//, ''))
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (h) {
      hunk = { oldStart: Number(h[1]), oldCount: h[2] === undefined ? 1 : Number(h[2]), newStart: Number(h[3]), newCount: h[4] === undefined ? 1 : Number(h[4]), lines: [] }
      file.hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    let l: DiffLine | null = null
    if (line.startsWith('+')) {
      l = { kind: 'add', content: line.slice(1) }
      file.additions++
    } else if (line.startsWith('-')) {
      l = { kind: 'remove', content: line.slice(1) }
      file.deletions++
    } else if (line.startsWith(' ')) l = { kind: 'context', content: line.slice(1) }
    if (l) hunk.lines.push(l)
  }
  return files
}
