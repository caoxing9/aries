import { deflateSync, Inflate } from 'fflate'

export const deflate = (data: Uint8Array): Uint8Array => deflateSync(data, { level: 6 })

export function inflate(data: Uint8Array, max: number): Uint8Array {
  const parts: Uint8Array[] = []
  let size = 0
  const stream = new Inflate((part) => {
    size += part.length
    if (size > max) throw new Error('Relay record inflates past its limit')
    parts.push(part)
  })
  stream.push(data, true)
  if (parts.length === 0) return new Uint8Array(0)
  if (parts.length === 1) return parts[0]
  const out = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
