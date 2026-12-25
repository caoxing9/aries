import nacl from 'tweetnacl'
import { b64 as toB64, concat, fromUtf8, randomBytes, strictUnb64, unb64 as fromB64, utf8 as toUtf8 } from './bytes'
import { deflate, inflate } from './deflate'
import { type Cipher, generateKeyPair, Initiator, NOISE_MAX, Responder } from './noise'

const PROLOGUE = toUtf8('paseo-relay-e2ee/1')
const TAG = 16
const HEADER = 6
const CHUNK_DATA = NOISE_MAX - TAG - HEADER
const KIND_TEXT = 0x00
const KIND_BINARY = 0x01
const FIRST = 0x01
const FINAL = 0x02
const DEFLATED = 0x04
const BINARY = 0x01
const DEFLATE = 0x02
const DEFLATE_FROM = 1024
const DEFLATE_UP_TO = 64 * 1024 * 1024

export type Frame = string | Uint8Array

export const b64 = toB64
export const unb64 = (text: string): Uint8Array => fromB64(text)
const utf8 = { encode: toUtf8 }

function startsWithJsonObject(text: string): boolean {
  let i = 0
  const len = text.length
  while (i < len) {
    const code = text.charCodeAt(i)
    if (code === 32 || (code >= 9 && code <= 13)) {
      i++
      continue
    }
    if (code > 127) return text.trimStart().startsWith('{')
    return code === 123
  }
  return false
}

type Mode = { kind: 'protected'; send: Cipher; receive: Cipher } | { kind: 'legacy'; shared: Uint8Array }

export interface ChannelOptions {
  deflate?: boolean
}

export class Sender {
  private nonce = 0n
  private scratch: Uint8Array | null = null

  constructor(
    private readonly mode: Mode,
    private readonly binary: boolean,
    private readonly hash: Uint8Array | null,
    private readonly deflate = false,
  ) {}

  get protected(): boolean {
    return this.mode.kind === 'protected'
  }

  pairingCode(): string | null {
    if (!this.hash) return null
    const n = new DataView(this.hash.buffer, this.hash.byteOffset, 4).getUint32(0, false) % 1_000_000
    const three = (x: number) => String(x).padStart(3, '0')
    return `${three(Math.floor(n / 1000))} ${three(n % 1000)}`
  }

  seal(frame: Frame): Frame {
    const kind = typeof frame === 'string' ? KIND_TEXT : KIND_BINARY
    let data = typeof frame === 'string' ? utf8.encode(frame) : frame
    let deflated = 0
    if (this.deflate && kind === KIND_TEXT && data.length >= DEFLATE_FROM && data.length <= DEFLATE_UP_TO) {
      const smaller = deflate(data)
      if (smaller.length < data.length) {
        data = smaller
        deflated = DEFLATED
      }
    }
    let wire: Uint8Array
    if (this.mode.kind === 'legacy') {
      const nonce = randomBytes(24)
      const box = nacl.box.after(data, nonce, this.mode.shared)
      wire = new Uint8Array(24 + box.length)
      wire.set(nonce)
      wire.set(box, 24)
    } else {
      const totalLen = data.length
      const chunks = Math.max(1, Math.ceil(totalLen / CHUNK_DATA))
      const maxPlainLen = HEADER + Math.min(totalLen, CHUNK_DATA)
      let scratch = this.scratch
      if (!scratch || scratch.length < maxPlainLen) {
        scratch = new Uint8Array(maxPlainLen)
        this.scratch = scratch
      }
      wire = new Uint8Array(totalLen + chunks * (2 + HEADER + TAG))
      const lenB0 = (totalLen >>> 24) & 0xff
      const lenB1 = (totalLen >>> 16) & 0xff
      const lenB2 = (totalLen >>> 8) & 0xff
      const lenB3 = totalLen & 0xff
      let wireAt = 0
      for (let i = 0; i < chunks; i++) {
        const start = i * CHUNK_DATA
        const end = Math.min(start + CHUNK_DATA, totalLen)
        const partLen = end - start
        const plain = scratch.subarray(0, HEADER + partLen)
        plain[0] = kind
        plain[1] = (i === 0 ? FIRST : 0) | (i === chunks - 1 ? FINAL : 0) | deflated
        plain[2] = lenB0
        plain[3] = lenB1
        plain[4] = lenB2
        plain[5] = lenB3
        if (partLen > 0) plain.set(data.subarray(start, end), HEADER)
        const sealed = this.mode.send.encrypt(this.nonce, plain)
        this.nonce += 1n
        wire[wireAt++] = (sealed.length >>> 8) & 0xff
        wire[wireAt++] = sealed.length & 0xff
        wire.set(sealed, wireAt)
        wireAt += sealed.length
      }
    }
    return this.binary && (kind === KIND_BINARY || this.deflate) ? wire : b64(wire)
  }
}

export class Receiver {
  private nonce = 0n

  constructor(
    private readonly mode: Mode,
    private readonly binary: boolean,
    private readonly deflate = false,
  ) {}

  open(frame: Frame): Frame | null {
    let wire: Uint8Array
    const wasBinary = typeof frame !== 'string'
    if (typeof frame === 'string') {
      if (startsWithJsonObject(frame)) return null
      const decoded = strictUnb64(frame)
      if (!decoded) throw new Error('Relay record is not base64')
      wire = decoded
    } else {
      wire = frame
    }
    if (this.mode.kind === 'legacy') {
      if (wire.length < 24) throw new Error('Relay ciphertext too short')
      const plain = nacl.box.open.after(wire.subarray(24), wire.subarray(0, 24), this.mode.shared)
      if (!plain) throw new Error('Relay message failed authentication')
      if (this.binary && wasBinary) return plain
      try {
        return fromUtf8(plain, true)
      } catch {
        return plain
      }
    }
    let at = 0
    let kind: number | null = null
    let total = 0
    let deflated = 0
    let done = false
    const data: Uint8Array[] = []
    let size = 0
    while (at < wire.length) {
      if (done || at + 2 > wire.length) throw new Error('Malformed relay record')
      const len = (wire[at] << 8) | wire[at + 1]
      at += 2
      if (at + len > wire.length) throw new Error('Truncated relay record')
      let plain: Uint8Array
      try {
        plain = this.mode.receive.decrypt(this.nonce, wire.subarray(at, at + len))
      } catch {
        throw new Error('Relay record failed authentication')
      }
      this.nonce += 1n
      at += len
      if (plain.length < HEADER) throw new Error('Malformed relay chunk')
      const k = plain[0]
      const flags = plain[1]
      const lenTotal = ((plain[2] << 24) | (plain[3] << 16) | (plain[4] << 8) | plain[5]) >>> 0
      if (kind === null) {
        if ((flags & FIRST) === 0) throw new Error('Relay record without a first chunk')
        kind = k
        total = lenTotal
        deflated = flags & DEFLATED
        if (deflated && !this.deflate) throw new Error('Unexpected deflated relay record')
      } else if (k !== kind || lenTotal !== total || (flags & DEFLATED) !== deflated) {
        throw new Error('Inconsistent relay record')
      }
      data.push(plain.subarray(HEADER))
      size += plain.length - HEADER
      done = (flags & FINAL) !== 0
    }
    if (!done || size !== total) throw new Error('Incomplete relay record')
    let all = data.length === 1 ? data[0] : concat(data)
    if (deflated) {
      try {
        all = inflate(all, DEFLATE_UP_TO)
      } catch {
        throw new Error('Relay record does not inflate')
      }
    }
    if (kind === KIND_BINARY) return all
    try {
      return fromUtf8(all, true)
    } catch {
      throw new Error('Relay text is not UTF-8')
    }
  }
}

export interface Channel {
  sender: Sender
  receiver: Receiver
}

export class Handshake {
  readonly hello: string
  private readonly noise: Initiator
  private readonly legacyShared: Uint8Array
  private readonly offered: number

  constructor(daemonKey: Uint8Array, options: ChannelOptions = {}) {
    const legacy = generateKeyPair()
    this.legacyShared = nacl.box.before(daemonKey, legacy.privateKey)
    this.noise = new Initiator(PROLOGUE, daemonKey)
    this.offered = options.deflate ? DEFLATE : 0
    const message = this.noise.writeHello(Uint8Array.of(0x01, BINARY | this.offered))
    this.hello = JSON.stringify({
      type: 'e2ee_hello',
      key: b64(legacy.publicKey),
      capabilities: { binaryCiphertext: true },
      protected: { v: 1, message: b64(message) },
    })
  }

  finish(text: string): Channel | null {
    let v: Record<string, unknown>
    try {
      v = JSON.parse(text) as Record<string, unknown>
    } catch {
      return null
    }
    if (v?.type !== 'e2ee_ready') return null
    const message = (v.protected as { message?: unknown } | undefined)?.message
    if (typeof message !== 'string') {
      const binary = (v.capabilities as { binaryCiphertext?: unknown } | undefined)?.binaryCiphertext === true
      const mode: Mode = { kind: 'legacy', shared: this.legacyShared }
      return { sender: new Sender(mode, binary, null), receiver: new Receiver(mode, binary) }
    }
    let read: ReturnType<Initiator['readReady']>
    try {
      read = this.noise.readReady(unb64(message))
    } catch (error) {
      throw new Error(`Relay handshake failed: ${(error as Error).message}`)
    }
    const { payload, transport } = read
    if (payload.length !== 2 || payload[0] !== 0x01 || (payload[1] & ~(BINARY | this.offered)) !== 0) {
      throw new Error('Relay handshake: unsupported parameters')
    }
    const binary = (payload[1] & BINARY) !== 0
    const deflating = binary && (payload[1] & DEFLATE) !== 0
    const mode: Mode = { kind: 'protected', send: transport.send, receive: transport.receive }
    return {
      sender: new Sender(mode, binary, transport.hash, deflating),
      receiver: new Receiver(mode, binary, deflating),
    }
  }
}

export function respond(
  privateKey: Uint8Array,
  helloText: string,
  options: ChannelOptions = {},
): Channel & { ready: string } {
  let v: Record<string, unknown>
  try {
    v = JSON.parse(helloText) as Record<string, unknown>
  } catch {
    throw new Error('not a hello')
  }
  if (v?.type !== 'e2ee_hello') throw new Error('not a hello')
  const message = (v.protected as { message?: unknown } | undefined)?.message
  if (typeof message !== 'string') throw new Error('the bridge requires protected encryption')
  const noise = new Responder(PROLOGUE, privateKey)
  const payload = noise.readHello(unb64(message))
  if (payload.length !== 2 || payload[0] !== 0x01) throw new Error('unsupported parameters')
  const binary = (payload[1] & BINARY) !== 0
  const deflating = options.deflate === true && binary && (payload[1] & DEFLATE) !== 0
  const flags = (binary ? BINARY : 0) | (deflating ? DEFLATE : 0)
  const { message: reply, transport } = noise.writeReady(Uint8Array.of(0x01, flags))
  const ready = JSON.stringify({ type: 'e2ee_ready', protected: { v: 1, message: b64(reply) } })
  const mode: Mode = { kind: 'protected', send: transport.send, receive: transport.receive }
  return {
    ready,
    sender: new Sender(mode, binary, transport.hash, deflating),
    receiver: new Receiver(mode, binary, deflating),
  }
}

export function generateKey(): [Uint8Array, Uint8Array] {
  const { privateKey, publicKey } = generateKeyPair()
  return [privateKey, publicKey]
}
