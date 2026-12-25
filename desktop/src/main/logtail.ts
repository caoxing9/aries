import { closeSync, openSync, readSync, statSync } from 'node:fs'

export const TAIL_BYTES = 64 * 1024
export const TAIL_LINES = 200

export function tail(path: string): string | null {
  try {
    const size = statSync(path).size
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    const fd = openSync(path, 'r')
    try {
      readSync(fd, buffer, 0, length, size - length)
    } finally {
      closeSync(fd)
    }
    const lines = buffer.toString('utf8').trimEnd().split('\n')
    if (size > length) lines.shift()
    return lines.slice(-TAIL_LINES).join('\n')
  } catch {
    return null
  }
}

export function redact(text: string, secrets: string[] = [], home?: string): string {
  let out = text
  for (const secret of secrets) if (secret.length >= 8) out = out.split(secret).join('[redacted]')
  return out
    .replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{8,}/g, '$1…[redacted]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/("?(?:token|apiKey|api_key|secret|password|authorization)"?\s*[:=]\s*"?)[^"\s,}]{8,}/gi, '$1[redacted]')
    .split(home || '\0')
    .join('~')
}
