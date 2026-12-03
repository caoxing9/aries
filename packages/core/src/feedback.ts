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
