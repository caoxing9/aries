// A record's words made smaller before they are sealed (raw DEFLATE,
// `fflate`: pure TypeScript, as the rest of the channel, for Node and
// Hermes alike). What the relay carries is ciphertext, which nothing
// shrinks afterwards, so this is the only place it can be done.

import { deflateSync, Inflate } from 'fflate'

/**
 * `data` deflated. Level 6: the computer's side of a session sends nearly
 * all of it, and through the relay a byte saved is worth far more than the
 * time it takes to save.
 */
export const deflate = (data: Uint8Array): Uint8Array => deflateSync(data, { level: 6 })

/** What `data` inflates to; throws when it is not DEFLATE, or comes to more than `max` bytes. */
export function inflate(data: Uint8Array, max: number): Uint8Array {
  const parts: Uint8Array[] = []
  let size = 0
  const stream = new Inflate((part) => {
    size += part.length
    if (size > max) throw new Error('Relay record inflates past its limit')
    parts.push(part)
  })
  stream.push(data, true)
  const out = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
