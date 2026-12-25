export const REPO = 'caoxing9/aries'

export type Kind = 'bug' | 'feature' | 'question'

export interface Report {
  title: string
  what: string
  steps: string
  expected: string
  environment?: [string, string][]
}

const TAG: Record<Kind, [string, string]> = {
  bug: ['bug', 'bug'],
  feature: ['feat', 'enhancement'],
  question: ['question', 'question'],
}

export function issueTitle(kind: Kind, r: Report): string {
  const own = r.title.trim()
  const title = own || (r.what.split('\n')[0] ?? '').trim()
  return `${TAG[kind][0]}: ${[...title].slice(0, 100).join('')}`
}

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

export function issueUrl(kind: Kind, r: Report): string {
  const enc = (s: string) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `https://github.com/${REPO}/issues/new?title=${enc(issueTitle(kind, r))}&body=${enc(issueBody(kind, r))}&labels=${enc(TAG[kind][1])}`
}

export const issueLabel = (kind: Kind): string => TAG[kind][1]

export const ATTACHMENTS_MAX = 5
export const ATTACHMENT_MAX = 10 * 1024 * 1024
export const ATTACHMENTS_TOTAL = 20 * 1024 * 1024

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const VIDEO_TYPES = ['video/mp4', 'video/quicktime']
const TEXT_NAMES = /\.(txt|log|json|md|csv|ya?ml|toml|xml|ini|conf)$/i

export function attachmentKind(name: string, type: string): 'image' | 'video' | 'text' | null {
  const t = type.toLowerCase()
  if (IMAGE_TYPES.includes(t) || (!t && /\.(png|jpe?g|gif|webp)$/i.test(name))) return 'image'
  if (VIDEO_TYPES.includes(t) || (!t && /\.(mp4|mov)$/i.test(name))) return 'video'
  if (t.startsWith('text/') || TEXT_NAMES.test(name)) return 'text'
  return null
}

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

export const FEEDBACK_URL = 'ws://47.119.154.134:8443/feedback'

export interface IssueReport {
  title: string
  body: string
  label: string
  attachments?: { name: string; bytes: Uint8Array }[]
}

export type Filed = { ok: true; url: string; withoutAttachments?: boolean } | { ok: false; reason: string }

interface FeedbackSocket {
  binaryType: string
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: (() => void) | null
  onclose: (() => void) | null
  send(data: string | ArrayBuffer): void
  close(): void
}

export function fileIssue(report: IssueReport, url = FEEDBACK_URL): Promise<Filed> {
  const files = report.attachments ?? []
  const bytes = files.reduce((n, f) => n + f.bytes.byteLength, 0)
  const wait = Math.min(25_000 + bytes / 20, 300_000)
  return new Promise((resolve) => {
    let done = false
    let ws: FeedbackSocket | null = null
    const finish = (result: Filed) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {}
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'Unreachable' }), wait)
    const Socket = (globalThis as unknown as { WebSocket?: new (url: string) => FeedbackSocket }).WebSocket
    if (!Socket) {
      finish({ ok: false, reason: 'Unreachable' })
      return
    }
    try {
      ws = new Socket(url)
    } catch {
      finish({ ok: false, reason: 'Unreachable' })
      return
    }
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => {
      ws?.send(
        JSON.stringify({
          type: 'report',
          title: report.title,
          body: report.body,
          label: report.label,
          ...(files.length ? { attachments: files.map((f) => ({ name: f.name, size: f.bytes.byteLength })) } : {}),
        }),
      )
      for (const f of files) {
        ws?.send(f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength) as ArrayBuffer)
      }
    }
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return
      try {
        const v = JSON.parse(event.data) as {
          type?: string
          ok?: boolean
          url?: string
          reason?: string
          attachments?: number
        }
        if (v.type !== 'filed') return
        if (v.ok && v.url)
          finish(
            files.length && !v.attachments
              ? { ok: true, url: v.url, withoutAttachments: true }
              : { ok: true, url: v.url },
          )
        else finish({ ok: false, reason: v.reason || 'Unreachable' })
      } catch {}
    }
    ws.onerror = () => finish({ ok: false, reason: 'Unreachable' })
    ws.onclose = () => finish({ ok: false, reason: 'Unreachable' })
  })
}
