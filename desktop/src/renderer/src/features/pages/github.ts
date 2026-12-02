// Pull requests as the app reads them: the inbox's items, one pull request,
// its checks and diff, the prompt that asks an agent to fix failing checks,
// and the inbox's grouping by repository.

import type { DiffFile, DiffHunk } from '../review/diff'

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
  state: string
  labels: string[]
  reviewRequested: boolean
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
  comments: { author: string; body: string; at: string; review: string }[]
}

export interface CheckRow {
  name: string
  workflow: string
  state: 'passed' | 'failed' | 'running' | 'skipped'
  url: string
}

const s = (v: unknown, k: string): string => (typeof (v as Json)?.[k] === 'string' ? ((v as Json)[k] as string) : '')
const n = (v: unknown, k: string): number => (typeof (v as Json)?.[k] === 'number' ? ((v as Json)[k] as number) : 0)
const list = (v: unknown, k: string): unknown[] =>
  Array.isArray((v as Json)?.[k]) ? ((v as Json)[k] as unknown[]) : []
const strings = (v: unknown, k: string): string[] => list(v, k).filter((x): x is string => typeof x === 'string')

export function inboxOf(v: unknown): { items: InboxItem[]; local: Record<string, string> } {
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
            state: s(i, 'state'),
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

/** What an agent is asked to fix the failing checks of a pull request. */
export function fixPrompt(repo: string, d: Detail, failing: CheckRow[]): string {
  const evidence = failing.map((c) => `- ${c.workflow ? `${c.workflow} / ` : ''}${c.name}: ${c.url}`)
  return `Investigate and repair the failing CI checks of ${repo}#${d.number} (${d.title}): ${d.url}\n\nFailing:\n${evidence.join('\n')}\n\nRead the check logs (\`gh run view --log-failed\`), reproduce the failures, fix them on the branch ${d.head}, and run the relevant checks before pushing.`
}

/** A unified diff (`gh pr diff`) as the review's files. */
export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | null = null
  let hunk: DiffHunk | null = null
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
      file = {
        path: m?.[2] ?? line.slice(11),
        oldPath: m?.[1],
        isNew: false,
        isDeleted: false,
        additions: 0,
        deletions: 0,
        status: 'ok',
        hunks: [],
      }
      files.push(file)
      hunk = null
    } else if (!file) {
      continue
    } else if (line.startsWith('new file')) file.isNew = true
    else if (line.startsWith('deleted file')) file.isDeleted = true
    else if (line.startsWith('Binary files')) file.status = 'binary'
    else if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      hunk = {
        oldStart: Number(m?.[1] ?? 0),
        oldCount: Number(m?.[2] ?? 1),
        newStart: Number(m?.[3] ?? 0),
        newCount: Number(m?.[4] ?? 1),
        lines: [],
      }
      file.hunks.push(hunk)
    } else if (hunk && !line.startsWith('---') && !line.startsWith('+++')) {
      if (line.startsWith('+')) {
        hunk.lines.push({ kind: 'add', content: line.slice(1) })
        file.additions++
      } else if (line.startsWith('-')) {
        hunk.lines.push({ kind: 'remove', content: line.slice(1) })
        file.deletions++
      } else if (line.startsWith(' ')) hunk.lines.push({ kind: 'context', content: line.slice(1) })
    }
  }
  return files
}

/** The pull requests by repository: those with a project here first, then the latest; in each, those asking for a review first. */
export function byRepository(local: Record<string, string>, items: InboxItem[]): [string, InboxItem[]][] {
  const sorted = [...items].sort(
    (a, b) => Number(b.reviewRequested) - Number(a.reviewRequested) || b.updatedAt.localeCompare(a.updatedAt),
  )
  const groups: [string, InboxItem[]][] = []
  for (const item of sorted) {
    const g = groups.find(([r]) => r === item.repo)
    if (g) g[1].push(item)
    else groups.push([item.repo, [item]])
  }
  const isLocal = (repo: string) => Object.keys(local).some((r) => r.toLowerCase() === repo.toLowerCase())
  const latest = (g: InboxItem[]) => g.reduce((m, i) => (i.updatedAt > m ? i.updatedAt : m), '')
  return groups.sort(
    ([ra, a], [rb, b]) => Number(isLocal(rb)) - Number(isLocal(ra)) || latest(b).localeCompare(latest(a)),
  )
}
