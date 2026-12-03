// Reporting an issue to Aries's repository on GitHub, as the Mac app and the
// phone both file it: what kind, a title, what happened (and for a bug how,
// and what was expected), the versions it ran on.

/** Where issues go: the repository releases come from. */
export const REPO = 'caoxing9/aries'

export type Kind = 'bug' | 'feature' | 'question'

export interface Report {
  title: string
  what: string
  /** Bugs: how to make it happen again; features: why. */
  steps: string
  expected: string
  /** The versions and the system, when the user leaves them in. */
  environment?: [string, string][]
}

const TAG: Record<Kind, [string, string]> = {
  bug: ['bug', 'bug'],
  feature: ['feat', 'enhancement'],
  question: ['question', 'question'],
}

/** The issue's title: `<kind>: <title>`, as the repository's commits read. */
export function issueTitle(kind: Kind, r: Report): string {
  const own = r.title.trim()
  const title = own || (r.what.split('\n')[0] ?? '').trim()
  return `${TAG[kind][0]}: ${[...title].slice(0, 100).join('')}`
}

/** The issue's body, in Markdown: the same sections every time. */
export function issueBody(kind: Kind, r: Report): string {
  const orNone = (s: string) => (s.trim() ? s.trim() : '_None given_')
  let out = ''
  if (kind === 'bug') {
    out += `## What happened\n\n${orNone(r.what)}\n\n`
    out += `## Steps to reproduce\n\n${orNone(r.steps)}\n\n`
    out += `## Expected\n\n${orNone(r.expected)}\n\n`
  } else if (kind === 'feature') {
    out += `## What it would do\n\n${orNone(r.what)}\n\n`
    out += `## Why\n\n${orNone(r.steps)}\n\n`
  } else {
    out += `## Question\n\n${orNone(r.what)}\n\n`
  }
  if (r.environment) {
    out += '## Environment\n\n'
    for (const [k, v] of r.environment) out += `- ${k}: ${v}\n`
    out += '\n'
  }
  return `${out}_Reported from Aries_\n`
}

/** GitHub's new-issue page filled with the issue. */
export function issueUrl(kind: Kind, r: Report): string {
  const enc = (s: string) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `https://github.com/${REPO}/issues/new?title=${enc(issueTitle(kind, r))}&body=${enc(issueBody(kind, r))}&labels=${enc(TAG[kind][1])}`
}

export const issueLabel = (kind: Kind): string => TAG[kind][1]

// ---------------------------------------------------------------------------
// Attachments: screenshots, screen recordings and logs, sent to the relay
// beside the report, which keeps them and links them from the issue
// (`relay/src/feedback.rs`, whose limits these are; it checks the bytes too).

/** Files with one report. */
export const ATTACHMENTS_MAX = 5
/** Bytes in one file. */
export const ATTACHMENT_MAX = 10 * 1024 * 1024
/** Bytes in a report's files together. */
export const ATTACHMENTS_TOTAL = 20 * 1024 * 1024

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const VIDEO_TYPES = ['video/mp4', 'video/quicktime']
const TEXT_NAMES = /\.(txt|log|json|md|csv|ya?ml|toml|xml|ini|conf)$/i

/** What the relay takes a file as, by its type and name: `null` when it takes none of it. */
export function attachmentKind(name: string, type: string): 'image' | 'video' | 'text' | null {
  const t = type.toLowerCase()
  if (IMAGE_TYPES.includes(t) || (!t && /\.(png|jpe?g|gif|webp)$/i.test(name))) return 'image'
  if (VIDEO_TYPES.includes(t) || (!t && /\.(mp4|mov)$/i.test(name))) return 'video'
  if (t.startsWith('text/') || TEXT_NAMES.test(name)) return 'text'
  return null
}

/** Why `adding` (sizes) cannot join `kept`, or `null` when it can. */
export function attachmentRefusal(
  kept: { size: number }[],
  adding: { name: string; type: string; size: number },
): 'kind' | 'size' | 'count' | 'total' | null {
  if (!attachmentKind(adding.name, adding.type)) return 'kind'
  if (adding.size <= 0 || adding.size > ATTACHMENT_MAX) return 'size'
  if (kept.length >= ATTACHMENTS_MAX) return 'count'
  if (kept.reduce((n, a) => n + a.size, 0) + adding.size > ATTACHMENTS_TOTAL) return 'total'
  return null
}
