const platform = globalThis as unknown as {
  crypto: { getRandomValues(bytes: Uint8Array): Uint8Array }
  TextEncoder: new () => { encode(s: string): Uint8Array }
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]))

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n)
  platform.crypto.getRandomValues(out)
  return out
}

export function b64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]
    const b = bytes[i + 1]
    const c = bytes[i + 2]
    out += ALPHABET[a >> 2] + ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]
    out += b === undefined ? '=' : ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]
    out += c === undefined ? '=' : ALPHABET[c & 63]
  }
  return out
}

export const b64url = (bytes: Uint8Array): string =>
  b64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')

export function unb64(text: string): Uint8Array {
  const out: number[] = []
  let acc = 0
  let bits = 0
  for (const ch of text) {
    const c = ch === '-' ? '+' : ch === '_' ? '/' : ch
    if (c === '=') break
    const v = INDEX.get(c)
    if (v === undefined) continue
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((acc >> bits) & 0xff)
    }
  }
  return new Uint8Array(out)
}

const encoder = new platform.TextEncoder()

export const utf8 = (s: string): Uint8Array => encoder.encode(s)

export function fromUtf8(bytes: Uint8Array, strict = false): string {
  let out = ''
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i]
    let need = 0
    let cp = 0
    let min = 0
    if (b < 0x80) {
      cp = b
    } else if (b >= 0xc2 && b <= 0xdf) {
      need = 1
      cp = b & 0x1f
      min = 0x80
    } else if (b >= 0xe0 && b <= 0xef) {
      need = 2
      cp = b & 0x0f
      min = 0x800
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3
      cp = b & 0x07
      min = 0x10000
    } else {
      if (strict) throw new Error('Not UTF-8')
      out += '�'
      i += 1
      continue
    }
    let ok = true
    for (let k = 1; ok && k <= need; k++) {
      const c = bytes[i + k]
      if (c === undefined || (c & 0xc0) !== 0x80) ok = false
      else cp = (cp << 6) | (c & 0x3f)
    }
    if (!ok || cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      if (strict) throw new Error('Not UTF-8')
      out += '�'
      i += 1
      continue
    }
    out += String.fromCodePoint(cp)
    i += need + 1
  }
  return out
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
