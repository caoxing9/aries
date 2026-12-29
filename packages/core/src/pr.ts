import { t, tf } from './i18n'

type Json = Record<string, unknown>

export type PrAction = 'merge' | 'squash' | 'rebase' | 'draft' | 'ready' | 'close' | 'reopen'

export type GithubOp =
  | { op: 'inbox'; roots: string[]; state: string; limit: number }
  | { op: 'repo'; root: string; state: string; limit: number; mine?: boolean }
  | { op: 'view'; repo: string; number: number }
  | { op: 'diff'; repo: string; number: number }
  | { op: 'checks'; repo: string; number: number }
  | { op: 'act'; repo: string; number: number; action: PrAction }
  | { op: 'comment'; repo: string; number: number; body: string }

export type GithubAnswer = { ok: true; value: Record<string, unknown> } | { ok: false; error: string }

export const INBOX_PAGE = 80
export const INBOX_MAX = 500
export const STATES = ['open', 'merged', 'closed'] as const

export interface InboxFilters {
  status: [boolean, boolean, boolean, boolean]
  hidden: string[]
  time: 'all' | 'day' | 'week' | 'month'
  reviewOnly: boolean
  query: string
}

export const NO_FILTERS: InboxFilters = {
  status: [false, false, false, false],
  hidden: [],
  time: 'all',
  reviewOnly: false,
  query: '',
}

export interface ParsedRepoKey {
  root: string
  state: string
  mine: boolean
}

export const inboxKey = (state: string): string => `inbox:${state}`

export const repoKey = (root: string, state: string, mine = false): string =>
  `repo:${root}#${state}${mine ? ':mine' : ''}`

export const viewKey = (repo: string, number: number): string => `view:${repo}#${number}`

export const checksKey = (repo: string, number: number): string => `checks:${repo}#${number}`

export const diffKey = (repo: string, number: number): string => `diff:${repo}#${number}`

export function githubOpKey(op: GithubOp): string {
  switch (op.op) {
    case 'inbox':
      return inboxKey(op.state)
    case 'repo':
      return repoKey(op.root, op.state, op.mine)
    case 'diff':
      return diffKey(op.repo, op.number)
    case 'checks':
      return checksKey(op.repo, op.number)
    case 'view':
    case 'act':
    case 'comment':
      return viewKey(op.repo, op.number)
  }
}

export function parseRepoKey(key: string): ParsedRepoKey | null {
  if (!key.startsWith('repo:')) return null
  const mine = key.endsWith(':mine')
  const body = key.slice(5, mine ? -5 : undefined)
  const sep = body.lastIndexOf('#')
  if (sep <= 0) return null
  const state = body.slice(sep + 1)
  if (!state) return null
  return { root: body.slice(0, sep), state, mine }
}

export interface InboxItem {
  repo: string
  number: number
  title: string
  url: string
  draft: boolean
  author: string
  updatedAt: string
  createdAt: string
  state: string
  labels: string[]
  reviewRequested: boolean
}

export interface Inbox {
  items: InboxItem[]
  local: Record<string, string>
}

export interface Comment {
  author: string
  body: string
  at: string
  review: string
}

export interface Detail {
  number: number
  title: string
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
  mergeable: string
  reviewDecision: string
  labels: string[]
  assignees: string[]
  comments: Comment[]
}

export interface CheckRow {
  name: string
  workflow: string
  state: 'passed' | 'failed' | 'running' | 'skipped'
  url: string
}

export type Check = CheckRow

const s = (v: unknown, k: string): string => (typeof (v as Json)?.[k] === 'string' ? ((v as Json)[k] as string) : '')
const n = (v: unknown, k: string): number => (typeof (v as Json)?.[k] === 'number' ? ((v as Json)[k] as number) : 0)
const list = (v: unknown, k: string): unknown[] =>
  Array.isArray((v as Json)?.[k]) ? ((v as Json)[k] as unknown[]) : []
const strings = (v: unknown, k: string): string[] => list(v, k).filter((x): x is string => typeof x === 'string')

export function inboxOf(v: unknown, fallbackState = ''): Inbox {
  const items = list(v, 'items').flatMap((i): InboxItem[] =>
    n(i, 'number')
      ? [
          {
            repo: s(i, 'repo'),
            number: n(i, 'number'),
            title: s(i, 'title'),
            url: s(i, 'url'),
            draft: (i as Json).draft === true,
            author: s(i, 'author'),
            updatedAt: s(i, 'updatedAt'),
            createdAt: s(i, 'createdAt'),
            state: s(i, 'state') || fallbackState,
            labels: strings(i, 'labels'),
            reviewRequested: (i as Json).reviewRequested === true,
          },
        ]
      : [],
  )
  const local: Record<string, string> = {}
  for (const [repo, path] of Object.entries(((v as Json)?.local as Json) ?? {}))
    if (typeof path === 'string') local[repo] = path
  return { items, local }
}

export const detailOf = (v: Json): Detail => ({
  number: n(v, 'number'),
  title: s(v, 'title'),
  state: s(v, 'state'),
  draft: v.draft === true,
  author: s(v, 'author'),
  body: s(v, 'body'),
  url: s(v, 'url'),
  head: s(v, 'head'),
  base: s(v, 'base'),
  updatedAt: s(v, 'updatedAt'),
  createdAt: s(v, 'createdAt'),
  additions: n(v, 'additions'),
  deletions: n(v, 'deletions'),
  changedFiles: n(v, 'changedFiles'),
  mergeable: s(v, 'mergeable'),
  reviewDecision: s(v, 'reviewDecision'),
  labels: strings(v, 'labels'),
  assignees: strings(v, 'assignees'),
  comments: list(v, 'comments').map((c) => ({
    author: s(c, 'author'),
    body: s(c, 'body'),
    at: s(c, 'at'),
    review: s(c, 'review'),
  })),
})

export const checksOf = (v: Json): CheckRow[] =>
  list(v, 'checks').map((c) => {
    const st = s(c, 'state')
    return {
      name: s(c, 'name'),
      workflow: s(c, 'workflow'),
      state: st === 'passed' || st === 'failed' || st === 'skipped' ? st : 'running',
      url: s(c, 'url'),
    }
  })

export const isOpen = (d: Detail): boolean => d.state.toLowerCase() === 'open'
export const isMerged = (d: Detail): boolean => d.state.toLowerCase() === 'merged'

const cmpIsoDesc = (a: string, b: string): number => (b > a ? 1 : b < a ? -1 : 0)

export const narrowed = (f: InboxFilters): boolean =>
  f.status.some(Boolean) || f.hidden.length > 0 || f.time !== 'all' || f.reviewOnly

export function statesOf(f: InboxFilters): string[] {
  const [open, draft, merged, closed] = f.status
  if (!(open || draft || merged || closed)) return [...STATES]
  return [...(open || draft ? ['open'] : []), ...(merged ? ['merged'] : []), ...(closed ? ['closed'] : [])]
}

export function shows(f: InboxFilters, item: InboxItem, now = Date.now()): boolean {
  const [open, draft, merged, closed] = f.status
  if (open || draft || merged || closed) {
    const ok = item.state === 'merged' ? merged : item.state === 'closed' ? closed : item.draft ? draft : open
    if (!ok) return false
  }
  if (f.hidden.some((r) => r.toLowerCase() === item.repo.toLowerCase()) || (f.reviewOnly && !item.reviewRequested))
    return false
  const span = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000, all: 0 }[f.time]
  const at = Date.parse(item.updatedAt)
  if (span && Number.isFinite(at) && now - at > span) return false
  const q = f.query.trim().toLowerCase()
  return (
    !q ||
    item.title.toLowerCase().includes(q) ||
    item.repo.toLowerCase().includes(q) ||
    `#${item.number}`.includes(q) ||
    item.author.toLowerCase().includes(q)
  )
}

export function inboxItems(st: { data: Record<string, GithubAnswer>; filters?: InboxFilters }): InboxItem[] {
  const out: InboxItem[] = []
  const seen = new Set<string>()
  const filters = st.filters ?? NO_FILTERS
  for (const state of statesOf(filters)) {
    const a = st.data[inboxKey(state)]
    if (!a?.ok) continue
    for (const item of inboxOf(a.value, state).items) {
      const id = `${item.repo}#${item.number}`
      if (seen.has(id)) continue
      seen.add(id)
      out.push(item)
    }
  }
  return out.sort((a, b) => cmpIsoDesc(a.updatedAt, b.updatedAt))
}

export const unseen = (
  seen: Record<string, string>,
  item: Pick<InboxItem, 'repo' | 'number' | 'updatedAt'>,
): boolean => {
  const at = seen[`${item.repo}#${item.number}`]
  return !at || at < item.updatedAt
}

export function localRootOf(data: Record<string, GithubAnswer>, repo: string): string | undefined {
  for (const state of STATES) {
    const a = data[inboxKey(state)]
    if (!a?.ok) continue
    const found = localOf(inboxOf(a.value).local, repo)
    if (found) return found
  }
  for (const [key, a] of Object.entries(data)) {
    if (!key.startsWith('inbox:') || !a.ok) continue
    const found = localOf(inboxOf(a.value).local, repo)
    if (found) return found
  }
  return undefined
}

export function localOf(local: Record<string, string>, repo: string): string | undefined {
  if (repo in local) return local[repo]
  const low = repo.toLowerCase()
  const key = Object.keys(local).find((r) => r.toLowerCase() === low)
  return key ? local[key] : undefined
}

export function fixPrompt(repo: string, d: Detail, failing: CheckRow[]): string {
  const evidence = failing.map((c) => `- ${c.workflow ? `${c.workflow} / ` : ''}${c.name}: ${c.url}`)
  return `Investigate and repair the failing CI checks of ${repo}#${d.number} (${d.title}): ${d.url}\n\nFailing:\n${evidence.join('\n')}\n\nRead the check logs (\`gh run view --log-failed\`), reproduce the failures, fix them on the branch ${d.head}, and run the relevant checks before pushing.`
}

export function byRepository(local: Record<string, string>, items: InboxItem[]): [string, InboxItem[]][] {
  const sorted = [...items].sort(
    (a, b) => Number(b.reviewRequested) - Number(a.reviewRequested) || cmpIsoDesc(a.updatedAt, b.updatedAt),
  )
  const byRepo = new Map<string, InboxItem[]>()
  const latestByRepo = new Map<string, string>()
  for (const item of sorted) {
    let arr = byRepo.get(item.repo)
    if (!arr) {
      arr = []
      byRepo.set(item.repo, arr)
    }
    arr.push(item)
    const prev = latestByRepo.get(item.repo)
    if (prev === undefined || item.updatedAt > prev) latestByRepo.set(item.repo, item.updatedAt)
  }
  const localSet = new Set<string>()
  for (const r of Object.keys(local)) localSet.add(r.toLowerCase())
  return [...byRepo.entries()].sort(
    ([ra], [rb]) =>
      Number(localSet.has(rb.toLowerCase())) - Number(localSet.has(ra.toLowerCase())) ||
      cmpIsoDesc(latestByRepo.get(ra) ?? '', latestByRepo.get(rb) ?? ''),
  )
}

export function prActionCopy(
  action: PrAction,
  base: string,
  head: string,
): { title: string; detail: string; word: string } {
  const source = head ? `“${head}”` : t('this branch')
  const dest = base ? `“${base}”` : t('the base branch')
  switch (action) {
    case 'merge':
      return {
        title: t('Merge this pull request?'),
        detail: tf('Every commit from {} will be added to {} with a merge commit.', source, dest),
        word: t('Merge pull request'),
      }
    case 'squash':
      return {
        title: t('Squash and merge?'),
        detail: tf('The commits from {} will be combined into one commit on {}.', source, dest),
        word: t('Squash and merge'),
      }
    case 'rebase':
      return {
        title: t('Rebase and merge?'),
        detail: tf('The commits from {} will be rebased individually onto {}.', source, dest),
        word: t('Rebase and merge'),
      }
    case 'draft':
      return {
        title: t('Convert to draft?'),
        detail: t('Reviewers will see that this pull request is not ready to merge.'),
        word: t('Convert to draft'),
      }
    case 'ready':
      return {
        title: t('Mark as ready for review?'),
        detail: t('Reviewers will see that this pull request is ready for feedback.'),
        word: t('Ready for review'),
      }
    case 'close':
      return {
        title: t('Close this pull request?'),
        detail: t('The pull request will close without merging. You can reopen it later.'),
        word: t('Close pull request'),
      }
    case 'reopen':
      return {
        title: t('Reopen this pull request?'),
        detail: t('The pull request will return to the open state.'),
        word: t('Reopen pull request'),
      }
  }
}
