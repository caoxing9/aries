type NodeBuffer = Uint8Array & { toString(encoding: 'base64'): string }

type NodeBufferCtor = {
  from(input: ArrayBufferLike, byteOffset?: number, byteLength?: number): NodeBuffer
  from(input: string, encoding: 'base64'): NodeBuffer
}

type TextDecoderLike = { decode(bytes: Uint8Array): string }

type TextDecoderCtor = new (label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }) => TextDecoderLike

const platform = globalThis as unknown as {
  crypto: { getRandomValues(bytes: Uint8Array): Uint8Array }
  TextEncoder: new () => { encode(s: string): Uint8Array }
  TextDecoder?: TextDecoderCtor
  Buffer?: NodeBufferCtor
}

const nodeBuffer: NodeBufferCtor | null = typeof platform.Buffer?.from === 'function' ? platform.Buffer : null

function createUtf8Decoder(fatal: boolean): TextDecoderLike | null {
  if (typeof platform.TextDecoder !== 'function') return null
  try {
    const decoder = new platform.TextDecoder('utf-8', { fatal, ignoreBOM: true })
    if (fatal) {
      try {
        decoder.decode(new Uint8Array([0xff]))
        return null
      } catch {}
    }
    if (decoder.decode(new Uint8Array([0xef, 0xbb, 0xbf])) !== '\ufeff') return null
    return decoder
  } catch {
    return null
  }
}

const utf8Decoder = createUtf8Decoder(false)
const utf8StrictDecoder = createUtf8Decoder(true)

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_CODES = new Uint8Array(64)
const UNB64_LUT = new Int8Array(128).fill(-1)
const STRICT_B64_LUT = new Int8Array(128).fill(-1)

for (let i = 0; i < 64; i++) {
  const code = ALPHABET.charCodeAt(i)
  B64_CODES[i] = code
  UNB64_LUT[code] = i
  STRICT_B64_LUT[code] = i
}
UNB64_LUT[45] = 62
UNB64_LUT[95] = 63

const B64_CHUNK_BYTES = 3072
const B64_SCRATCH = new Uint16Array(4096)
const UTF8_SCRATCH = new Uint16Array(4096)
const UTF8_FLUSH_AT = 4094

const isAsciiWs = (code: number): boolean => code === 32 || (code >= 9 && code <= 13)

function trimmedBounds(text: string): { s: string; start: number; end: number } {
  let start = 0
  let end = text.length
  while (start < end && isAsciiWs(text.charCodeAt(start))) start++
  while (end > start && isAsciiWs(text.charCodeAt(end - 1))) end--
  if (start < end && (text.charCodeAt(start) > 127 || text.charCodeAt(end - 1) > 127)) {
    const s = text.trim()
    return { s, start: 0, end: s.length }
  }
  return { s: text, start, end }
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n)
  platform.crypto.getRandomValues(out)
  return out
}

export function b64Fallback(bytes: Uint8Array): string {
  const len = bytes.length
  if (len === 0) return ''
  let parts: string[] | null = null
  let single = ''
  for (let offset = 0; offset < len; offset += B64_CHUNK_BYTES) {
    const chunkEnd = Math.min(offset + B64_CHUNK_BYTES, len)
    const fullEnd = offset + Math.floor((chunkEnd - offset) / 3) * 3
    let o = 0
    for (let i = offset; i < fullEnd; i += 3) {
      const a = bytes[i]
      const b = bytes[i + 1]
      const c = bytes[i + 2]
      B64_SCRATCH[o++] = B64_CODES[a >> 2]
      B64_SCRATCH[o++] = B64_CODES[((a & 3) << 4) | (b >> 4)]
      B64_SCRATCH[o++] = B64_CODES[((b & 15) << 2) | (c >> 6)]
      B64_SCRATCH[o++] = B64_CODES[c & 63]
    }
    const rem = chunkEnd - fullEnd
    if (rem === 1) {
      const a = bytes[fullEnd]
      B64_SCRATCH[o++] = B64_CODES[a >> 2]
      B64_SCRATCH[o++] = B64_CODES[(a & 3) << 4]
      B64_SCRATCH[o++] = 61
      B64_SCRATCH[o++] = 61
    } else if (rem === 2) {
      const a = bytes[fullEnd]
      const b = bytes[fullEnd + 1]
      B64_SCRATCH[o++] = B64_CODES[a >> 2]
      B64_SCRATCH[o++] = B64_CODES[((a & 3) << 4) | (b >> 4)]
      B64_SCRATCH[o++] = B64_CODES[(b & 15) << 2]
      B64_SCRATCH[o++] = 61
    }
    const slice = o === B64_SCRATCH.length ? B64_SCRATCH : B64_SCRATCH.subarray(0, o)
    const chunk = String.fromCharCode.apply(null, slice as unknown as number[])
    if (offset === 0 && chunkEnd === len) {
      single = chunk
    } else {
      if (!parts) parts = []
      parts.push(chunk)
    }
  }
  return parts ? parts.join('') : single
}

export function b64(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  if (nodeBuffer) return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  return b64Fallback(bytes)
}

export const b64url = (bytes: Uint8Array): string =>
  b64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')

export function unb64Fallback(text: string): Uint8Array {
  const len = text.length
  if (len === 0) return new Uint8Array(0)
  const out = new Uint8Array(Math.floor((len * 3) / 4))
  let pos = 0
  let acc = 0
  let bits = 0
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i)
    if (code === 61) break
    if (code >= 128) continue
    const v = UNB64_LUT[code]
    if (v < 0) continue
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[pos++] = (acc >> bits) & 0xff
    }
  }
  if (pos === out.length) return out
  return out.length - pos > 64 ? out.slice(0, pos) : out.subarray(0, pos)
}

export function unb64(text: string): Uint8Array {
  if (text.length === 0) return new Uint8Array(0)
  if (nodeBuffer) {
    const buf = nodeBuffer.from(text, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  return unb64Fallback(text)
}

export function strictUnb64Fallback(text: string): Uint8Array | null {
  const { s, start, end } = trimmedBounds(text)
  const len = end - start
  if (len === 0) return new Uint8Array(0)
  if ((len & 3) !== 0) return null
  let pad = 0
  if (s.charCodeAt(end - 1) === 61) {
    pad = 1
    if (s.charCodeAt(end - 2) === 61) pad = 2
  }
  const out = new Uint8Array((len >> 2) * 3 - pad)
  const fullEnd = pad > 0 ? end - 4 : end
  let o = 0
  for (let i = start; i < fullEnd; i += 4) {
    const c0 = s.charCodeAt(i)
    const c1 = s.charCodeAt(i + 1)
    const c2 = s.charCodeAt(i + 2)
    const c3 = s.charCodeAt(i + 3)
    if ((c0 | c1 | c2 | c3) >= 128) return null
    const v0 = STRICT_B64_LUT[c0]
    const v1 = STRICT_B64_LUT[c1]
    const v2 = STRICT_B64_LUT[c2]
    const v3 = STRICT_B64_LUT[c3]
    if ((v0 | v1 | v2 | v3) < 0) return null
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    out[o++] = (n >> 16) & 0xff
    out[o++] = (n >> 8) & 0xff
    out[o++] = n & 0xff
  }
  if (pad === 1) {
    const c0 = s.charCodeAt(fullEnd)
    const c1 = s.charCodeAt(fullEnd + 1)
    const c2 = s.charCodeAt(fullEnd + 2)
    if ((c0 | c1 | c2) >= 128) return null
    const v0 = STRICT_B64_LUT[c0]
    const v1 = STRICT_B64_LUT[c1]
    const v2 = STRICT_B64_LUT[c2]
    if ((v0 | v1 | v2) < 0) return null
    const n = (v0 << 12) | (v1 << 6) | v2
    out[o++] = (n >> 10) & 0xff
    out[o++] = (n >> 2) & 0xff
  } else if (pad === 2) {
    const c0 = s.charCodeAt(fullEnd)
    const c1 = s.charCodeAt(fullEnd + 1)
    if ((c0 | c1) >= 128) return null
    const v0 = STRICT_B64_LUT[c0]
    const v1 = STRICT_B64_LUT[c1]
    if ((v0 | v1) < 0) return null
    out[o++] = ((v0 << 2) | (v1 >> 4)) & 0xff
  }
  return out
}

export function strictUnb64(text: string): Uint8Array | null {
  if (!nodeBuffer) return strictUnb64Fallback(text)
  const { s, start, end } = trimmedBounds(text)
  const len = end - start
  if (len === 0) return new Uint8Array(0)
  if ((len & 3) !== 0) return null
  let pad = 0
  if (s.charCodeAt(end - 1) === 61) {
    pad = 1
    if (s.charCodeAt(end - 2) === 61) pad = 2
  }
  const dataEnd = end - pad
  for (let i = start; i < dataEnd; i++) {
    const code = s.charCodeAt(i)
    if (code >= 128 || STRICT_B64_LUT[code] < 0) return null
  }
  const slice = start === 0 && end === s.length ? s : s.slice(start, end)
  const buf = nodeBuffer.from(slice, 'base64')
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

const encoder = new platform.TextEncoder()

export const utf8 = (s: string): Uint8Array => encoder.encode(s)

export function fromUtf8Fallback(bytes: Uint8Array, strict = false): string {
  const len = bytes.length
  if (len === 0) return ''
  let parts: string[] | null = null
  let o = 0
  const flush = () => {
    if (o === 0) return
    const slice = o === UTF8_SCRATCH.length ? UTF8_SCRATCH : UTF8_SCRATCH.subarray(0, o)
    const chunk = String.fromCharCode.apply(null, slice as unknown as number[])
    if (!parts) parts = [chunk]
    else parts.push(chunk)
    o = 0
  }
  for (let i = 0; i < len;) {
    while (i < len && o < UTF8_FLUSH_AT) {
      const b = bytes[i]
      if (b >= 0x80) break
      UTF8_SCRATCH[o++] = b
      i++
    }
    if (o >= UTF8_FLUSH_AT) {
      flush()
      if (i >= len) break
    }
    if (i >= len) break
    const b = bytes[i]
    if (b < 0x80) {
      UTF8_SCRATCH[o++] = b
      i++
      continue
    }
    let need = 0
    let cp = 0
    let min = 0
    if (b >= 0xc2 && b <= 0xdf) {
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
      UTF8_SCRATCH[o++] = 0xfffd
      i += 1
      continue
    }
    let ok = i + need < len
    for (let k = 1; ok && k <= need; k++) {
      const c = bytes[i + k]
      if ((c & 0xc0) !== 0x80) ok = false
      else cp = (cp << 6) | (c & 0x3f)
    }
    if (!ok || cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      if (strict) throw new Error('Not UTF-8')
      UTF8_SCRATCH[o++] = 0xfffd
      i += 1
      continue
    }
    if (cp <= 0xffff) {
      UTF8_SCRATCH[o++] = cp
    } else {
      const u = cp - 0x10000
      UTF8_SCRATCH[o++] = 0xd800 | (u >> 10)
      UTF8_SCRATCH[o++] = 0xdc00 | (u & 0x3ff)
    }
    i += need + 1
  }
  if (!parts) {
    const slice = o === UTF8_SCRATCH.length ? UTF8_SCRATCH : UTF8_SCRATCH.subarray(0, o)
    return String.fromCharCode.apply(null, slice as unknown as number[])
  }
  flush()
  return parts.join('')
}

export function fromUtf8(bytes: Uint8Array, strict = false): string {
  if (bytes.length === 0) return ''
  const decoder = strict ? utf8StrictDecoder : utf8Decoder
  if (decoder) {
    if (!strict) return decoder.decode(bytes)
    try {
      return decoder.decode(bytes)
    } catch {
      throw new Error('Not UTF-8')
    }
  }
  return fromUtf8Fallback(bytes, strict)
}

export function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (let i = 0; i < parts.length; i++) total += parts[i].length
  const out = new Uint8Array(total)
  let at = 0
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    out.set(p, at)
    at += p.length
  }
  return out
}
