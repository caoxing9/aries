// Reporting an issue, as the NSH app does (`src/feedback.rs`): the same
// title and body, filed as a public GitHub issue through Sophon's relay (no
// GitHub account needed), or opened on GitHub to submit with one's own.

export const REPO = 'caoxing9/sophon'
const FILER = 'ws://47.119.154.134:8443/feedback'

export type IssueKind = 'bug' | 'feature' | 'question'

export interface Report {
  title: string
  what: string
  steps: string
  expected: string
  /** The versions and system, when the reporter lets them go with it. */
  environment?: [string, string][]
}

const TAGS: Record<IssueKind, [string, string]> = {
  bug: ['bug', 'bug'],
  feature: ['feat', 'enhancement'],
  question: ['question', 'question'],
}

export function issueTitle(kind: IssueKind, r: Report): string {
  const typed = r.title.trim()
  const line = typed || (r.what.split('\n')[0] ?? '').trim()
  return `${TAGS[kind][0]}: ${[...line].slice(0, 100).join('')}`
}

export function issueBody(kind: IssueKind, r: Report): string {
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
  return `${out}_Reported from Sophon_\n`
}

/** GitHub's new-issue page with the report in it. */
export function issueUrl(kind: IssueKind, r: Report): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `https://github.com/${REPO}/issues/new?title=${enc(issueTitle(kind, r))}&body=${enc(issueBody(kind, r))}&labels=${enc(TAGS[kind][1])}`
}

/** The frame the relay takes. */
export function issueFrame(kind: IssueKind, r: Report): Record<string, string> {
  return { type: 'report', title: issueTitle(kind, r), body: issueBody(kind, r), label: TAGS[kind][1] }
}

/**
 * Files the issue: its page's address, or why not (`RateLimited`,
 * `BadRequest`, `Unreachable`, …), within 25 seconds.
 */
export function fileIssue(kind: IssueKind, r: Report): Promise<{ ok: true; url: string } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let done = false
    const finish = (v: { ok: true; url: string } | { ok: false; reason: string }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {
        // gone already
      }
      resolve(v)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'Unreachable' }), 25_000)
    let ws: WebSocket | undefined
    try {
      ws = new WebSocket(FILER)
    } catch {
      finish({ ok: false, reason: 'Unreachable' })
      return
    }
    ws.onopen = () => ws?.send(JSON.stringify(issueFrame(kind, r)))
    ws.onerror = () => finish({ ok: false, reason: 'Unreachable' })
    ws.onclose = () => finish({ ok: false, reason: 'Unreachable' })
    ws.onmessage = (m) => {
      try {
        const v = JSON.parse(String(m.data)) as Record<string, unknown>
        if (v.type !== 'filed') return
        if (v.ok === true && typeof v.url === 'string') finish({ ok: true, url: v.url })
        else finish({ ok: false, reason: typeof v.reason === 'string' ? v.reason : 'Unreachable' })
      } catch {
        // not a frame of ours
      }
    }
  })
}
