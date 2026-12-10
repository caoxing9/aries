// Pull requests as the service answers them: the inbox's items, one pull
// request, its checks, the prompt asking an agent to fix failing checks,
// and grouping by repository. Shared by Desktop and Mobile.

type Json = Record<string, unknown>

export const INBOX_PAGE = 80
export const INBOX_MAX = 500
export const STATES = ['open', 'merged', 'closed'] as const

export interface InboxItem {
  repo: string
  number: number
  title: string
  url: string
  draft: boolean
  author: string
  updatedAt: string
  createdAt: string
  /** `open`, `merged` or `closed`. */
  state: string
  labels: string[]
  reviewRequested: boolean
}

export interface Inbox {
  items: InboxItem[]
  /** The project folder here of a repository, by `owner/name`. */
  local: Record<string, string>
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

/** The project folder here of `repo`, if one is. */
export function localOf(local: Record<string, string>, repo: string): string | undefined {
  const key = Object.keys(local).find((r) => r.toLowerCase() === repo.toLowerCase())
  return key ? local[key] : undefined
}

/** What an agent is asked to fix the failing checks of a pull request. */
export function fixPrompt(repo: string, d: Detail, failing: CheckRow[]): string {
  const evidence = failing.map((c) => `- ${c.workflow ? `${c.workflow} / ` : ''}${c.name}: ${c.url}`)
  return `Investigate and repair the failing CI checks of ${repo}#${d.number} (${d.title}): ${d.url}\n\nFailing:\n${evidence.join('\n')}\n\nRead the check logs (\`gh run view --log-failed\`), reproduce the failures, fix them on the branch ${d.head}, and run the relevant checks before pushing.`
}

/** The pull requests by repository: those with a project here first, then the latest; in each, those asking for a review first. */
export function byRepository(local: Record<string, string>, items: InboxItem[]): [string, InboxItem[]][] {
  const sorted = [...items].sort(
    (a, b) => Number(b.reviewRequested) - Number(a.reviewRequested) || b.updatedAt.localeCompare(a.updatedAt),
  )
  const byRepo = new Map<string, InboxItem[]>()
  for (const item of sorted) {
    let arr = byRepo.get(item.repo)
    if (!arr) {
      arr = []
      byRepo.set(item.repo, arr)
    }
    arr.push(item)
  }
  const latest = (g: InboxItem[]) => g.reduce((m, i) => (i.updatedAt > m ? i.updatedAt : m), '')
  return [...byRepo.entries()].sort(
    ([ra, a], [rb, b]) =>
      Number(!!localOf(local, rb)) - Number(!!localOf(local, ra)) || latest(b).localeCompare(latest(a)),
  )
}
