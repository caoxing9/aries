export type PullRequestTab = 'summary' | 'code' | 'checks'

export interface PullRequestRef {
  repo: string
  number: number
  tab?: PullRequestTab
  url: string
}

export function validGithubRepo(repo: string): boolean {
  const parts = repo.split('/')
  const ok = (s: string) => !!s && s.length <= 100 && /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..'
  return parts.length === 2 && ok(parts[0]) && ok(parts[1])
}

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

export function isBarePullRequestLink(text: string, href: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  return normalizeUrlForCompare(clean) === normalizeUrlForCompare(href)
}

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

const TRAILING_PUNCT_CHARS = new Set(Array.from('.,;:!?。，、；：！？"\'`”’）】》」』', (c) => c.charCodeAt(0)))

const BRACKET_PAIRS: readonly [number, number][] = [
  [40, 41],
  [91, 93],
  [123, 125],
]

function trimCandidateUrl(raw: string): string {
  let end = raw.length
  for (;;) {
    const before = end
    while (end > 0 && TRAILING_PUNCT_CHARS.has(raw.charCodeAt(end - 1))) end--
    for (let p = 0; p < BRACKET_PAIRS.length; p++) {
      const [openCode, closeCode] = BRACKET_PAIRS[p]
      if (end > 0 && raw.charCodeAt(end - 1) === closeCode) {
        let opens = 0
        let closes = 0
        for (let i = 0; i < end; i++) {
          const c = raw.charCodeAt(i)
          if (c === openCode) opens++
          else if (c === closeCode) closes++
        }
        while (end > 0 && raw.charCodeAt(end - 1) === closeCode && closes > opens) {
          end--
          closes--
        }
      }
    }
    if (end === before) break
  }
  return end === raw.length ? raw : raw.slice(0, end)
}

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
