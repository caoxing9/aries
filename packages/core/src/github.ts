// GitHub pull request links: parsing URLs from replies and messages into
// `(owner/repo, number, tab)` for both the Mac app and the phone app.
// Pure TypeScript, no DOM, no Node.

export type PullRequestTab = 'summary' | 'code' | 'checks'

export interface PullRequestRef {
  /** `owner/name`, as GitHub writes them. */
  repo: string
  number: number
  /** Initial tab inferred from `/files` or `/checks` in the URL, when present. */
  tab?: PullRequestTab
  /** Original URL as written (keeps query params and `#issuecomment-…` anchors for external open). */
  url: string
}

/** `owner/name`, matching `desktop/src/main/github.ts`'s `validRepo`. */
export function validGithubRepo(repo: string): boolean {
  const parts = repo.split('/')
  const ok = (s: string) => !!s && s.length <= 100 && /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..'
  return parts.length === 2 && ok(parts[0]) && ok(parts[1])
}

/**
 * Parses a GitHub pull request URL (`https://github.com/owner/repo/pull/123`,
 * optionally with `/files`, `/changes`, `/checks`, `/commits`, query or hash).
 * Returns `null` for non-GitHub hosts, issues, pull list/new pages, single-commit
 * subpages, or malformed paths.
 */
export function parsePullRequestUrl(raw: string): PullRequestRef | null {
  const url = raw.trim()
  if (!url || /\s/.test(url)) return null
  const m = /^https?:\/\/(?:www\.)?github\.com\/([^?#]+)(?:[?#].*)?$/i.exec(url)
  if (!m) return null
  const segments = m[1].replace(/\/+$/, '').split('/')
  if (segments.length < 4 || segments.length > 5) return null
  const [owner, name, kind, numStr, sub] = segments
  if (kind.toLowerCase() !== 'pull') return null
  const repo = `${owner}/${name}`
  if (!validGithubRepo(repo)) return null
  if (!/^[1-9]\d*$/.test(numStr)) return null
  const number = Number(numStr)
  if (!Number.isSafeInteger(number) || number <= 0) return null
  let tab: PullRequestTab | undefined
  if (sub !== undefined) {
    const low = sub.toLowerCase()
    if (low === 'files' || low === 'changes') tab = 'code'
    else if (low === 'checks') tab = 'checks'
    else if (low === 'commits') tab = undefined
    else return null
  }
  return tab ? { repo, number, tab, url } : { repo, number, url }
}

/** Short label for an inline PR chip: `repo#123`. */
export function shortPullRequestLabel(repo: string, number: number): string {
  const name = repo.split('/')[1] || repo
  return `${name}#${number}`
}

const normalizeUrlForCompare = (s: string): string =>
  s
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/+$/, '')
    .toLowerCase()

/**
 * Whether a link's visible text is just the URL itself (e.g. a GFM autolink),
 * as opposed to custom prose like `[the navbar fix](https://github.com/...)`.
 */
export function isBarePullRequestLink(text: string, href: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  return normalizeUrlForCompare(clean) === normalizeUrlForCompare(href)
}

/**
 * Recovers a bare PR link when a Markdown autolink parser has included the
 * text immediately after it in the link node (for example, `.../pull/1（已`).
 * Descriptive Markdown labels are deliberately ignored.
 */
export function splitBarePullRequestLink(text: string, href: string): { pr: PullRequestRef; trailing: string } | null {
  const cleanText = text.trim()
  const cleanHref = href.trim()
  let decodedHref = cleanHref
  try {
    decodedHref = decodeURI(cleanHref)
  } catch {}
  if (!cleanText || cleanText !== decodedHref) return null
  const parts = splitPullRequestLinks(cleanText)
  const first = parts[0]
  if (!first || !('pr' in first)) return null
  if (parts.slice(1).some((part) => 'pr' in part)) return null
  return {
    pr: first.pr,
    trailing: parts
      .slice(1)
      .map((part) => ('text' in part ? part.text : ''))
      .join(''),
  }
}

export type TextPrPart = { text: string } | { pr: PullRequestRef }

const TRAILING_PUNCT = /[.,;:!?。，、；：！？"'`”’）】》」』]+$/

function trimCandidateUrl(raw: string): string {
  let s = raw
  for (;;) {
    const before = s
    s = s.replace(TRAILING_PUNCT, '')
    // Strip unmatched closing brackets/parens (e.g. "(https://github.com/a/b/pull/1)").
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
      ['{', '}'],
    ] as const) {
      while (s.endsWith(close)) {
        const opens = s.split(open).length - 1
        const closes = s.split(close).length - 1
        if (closes > opens) s = s.slice(0, -1)
        else break
      }
    }
    if (s === before) break
  }
  return s
}

/** Splits plain text into literal text spans and recognized GitHub pull request links. */
export function splitPullRequestLinks(text: string): TextPrPart[] {
  const out: TextPrPart[] = []
  const re = /https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9._~:/?#[\]@!$&()*+,;=%-]+/gi
  let cursor = 0
  const pushText = (chunk: string) => {
    if (!chunk) return
    const prev = out[out.length - 1]
    if (prev && 'text' in prev) prev.text += chunk
    else out.push({ text: chunk })
  }
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const raw = m[0]
    const candidate = trimCandidateUrl(raw)
    const pr = parsePullRequestUrl(candidate)
    if (!pr) continue
    if (m.index > cursor) pushText(text.slice(cursor, m.index))
    out.push({ pr })
    cursor = m.index + candidate.length
  }
  if (cursor < text.length) pushText(text.slice(cursor))
  return out
}
