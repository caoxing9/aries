// The end-to-end channel of the relay and the LAN bridge, as phones speak
// it (the earlier phone app's Rust is kept in `desktop/e2e/interop/src/relay.rs`):
//
// - The handshake is Noise NK with the prologue `paseo-relay-e2ee/1`;
//   message 1 rides in an `e2ee_hello`, message 2 in the `e2ee_ready`. The
//   payload is `[0x01 version, flags]`, bit 0 of the flags "binary
//   ciphertext", bit 1 "deflated records" (Aries's own: offered in the
//   hello, taken in the ready only when offered, so an end that does not
//   know it never sees it).
// - Each frame is one record of chunks, each
//   `u16 BE length || Noise(kind, flags, u32 BE total, data)`; a text record
//   travels as base64 text, a binary one as binary (when both ends said so).
// - With deflated records agreed, a text record of a kilobyte or more is
//   deflated before it is sealed when that makes it smaller (bit 2 of each
//   chunk's flags, `total` the deflated length), and every record travels
//   as binary: what is sealed cannot be made smaller afterwards, and base64
//   adds a third.
// - The legacy channel (daemons before the protected one): NaCl box with
//   a separate ephemeral key, which only the client side speaks.

import nacl from 'tweetnacl'
import { b64 as toB64, concat, fromUtf8, randomBytes, unb64 as fromB64, utf8 as toUtf8 } from './bytes'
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
/** The handshake's flags. */
const BINARY = 0x01
const DEFLATE = 0x02
/** A text record shorter than this is sealed as it is: there is little in it to save. */
const DEFLATE_FROM = 1024
/** The most a record may inflate to; a longer one is sealed as it is. */
const DEFLATE_UP_TO = 64 * 1024 * 1024

/** A WebSocket frame: text, or binary. */
export type Frame = string | Uint8Array

export const b64 = toB64
export const unb64 = (text: string): Uint8Array => fromB64(text.trim())
const utf8 = { encode: toUtf8 }

/** Strict base64 (as Rust's decoder): the alphabet, padded right. */
function strictB64(text: string): Uint8Array | null {
  const t = text.trim()
  if (t.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(t)) return null
  return unb64(t)
}

type Mode = { kind: 'protected'; send: Cipher; receive: Cipher } | { kind: 'legacy'; shared: Uint8Array }

/** What an end of the channel may be asked for, past what every end does. */
export interface ChannelOptions {
  /**
   * Deflated records, when the other end takes them too. For the relay,
   * where bytes are what is short; on the LAN they are not, and the time
   * to deflate would be the only difference.
   */
  deflate?: boolean
}

/** Seals frames for the other end. */
export class Sender {
  private nonce = 0n

  constructor(
    private readonly mode: Mode,
    private readonly binary: boolean,
    private readonly hash: Uint8Array | null,
    private readonly deflate = false,
  ) {}

  /** Whether the channel is the protected (Noise) one. */
  get protected(): boolean {
    return this.mode.kind === 'protected'
  }

  /**
   * Six digits both ends of this session show, `123 456`: equal only when
   * no one sits in between.
   */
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
    // Text alone: what is binary here (pictures, files) is mostly packed already.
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
      const chunks = Math.max(1, Math.ceil(data.length / CHUNK_DATA))
      const parts: Uint8Array[] = []
      for (let i = 0; i < chunks; i++) {
        const part = data.subarray(Math.min(i * CHUNK_DATA, data.length), Math.min((i + 1) * CHUNK_DATA, data.length))
        const plain = new Uint8Array(HEADER + part.length)
        plain[0] = kind
        plain[1] = (i === 0 ? FIRST : 0) | (i === chunks - 1 ? FINAL : 0) | deflated
        new DataView(plain.buffer).setUint32(2, data.length, false)
        plain.set(part, HEADER)
        const sealed = this.mode.send.encrypt(this.nonce, plain)
        this.nonce += 1n
        const len = new Uint8Array(2)
        new DataView(len.buffer).setUint16(0, sealed.length, false)
        parts.push(len, sealed)
      }
      wire = concat(parts)
    }
    return this.binary && (kind === KIND_BINARY || this.deflate) ? wire : b64(wire)
  }
}

/** Opens the other end's records. */
export class Receiver {
  private nonce = 0n

  constructor(
    private readonly mode: Mode,
    private readonly binary: boolean,
    private readonly deflate = false,
  ) {}

  /**
   * `null`: not a record (a repeated hello or ready). Any failure throws,
   * which ends the channel; nothing partial is returned.
   */
  open(frame: Frame): Frame | null {
    let wire: Uint8Array
    const wasBinary = typeof frame !== 'string'
    if (typeof frame === 'string') {
      if (frame.trimStart().startsWith('{')) return null
      const decoded = strictB64(frame)
      if (!decoded) throw new Error('Relay record is not base64')
      wire = decoded
    } else {
      wire = frame
    }
    if (this.mode.kind === 'legacy') {
      if (wire.length < 24) throw new Error('Relay ciphertext too short')
      const plain = nacl.box.open.after(wire.subarray(24), wire.subarray(0, 24), this.mode.shared)
      if (!plain) throw new Error('Relay message failed authentication')
      // With binary ciphertext a binary frame carries binary; else the
      // plaintext is text unless it is not UTF-8.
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
      const lenTotal = new DataView(plain.buffer, plain.byteOffset + 2, 4).getUint32(0, false)
      if (kind === null) {
        if ((flags & FIRST) === 0) throw new Error('Relay record without a first chunk')
        kind = k
        total = lenTotal
        deflated = flags & DEFLATED
        // Only when it was agreed.
        if (deflated && !this.deflate) throw new Error('Unexpected deflated relay record')
      } else if (k !== kind || lenTotal !== total || (flags & DEFLATED) !== deflated) {
        throw new Error('Inconsistent relay record')
      }
      data.push(plain.subarray(HEADER))
      size += plain.length - HEADER
      done = (flags & FINAL) !== 0
    }
    if (!done || size !== total) throw new Error('Incomplete relay record')
    let all = concat(data)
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

/**
 * The initiator's half of the handshake (a client of a daemon, a phone of
 * a bridge): the hello to send until the other end is ready, and what reads
 * its ready.
 */
export class Handshake {
  readonly hello: string
  private readonly noise: Initiator
  private readonly legacyShared: Uint8Array
  /** What this end offered past binary ciphertext. */
  private readonly offered: number

  constructor(daemonKey: Uint8Array, options: ChannelOptions = {}) {
    // A separate ephemeral for the legacy field, which only old daemons read.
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

  /**
   * Reads the daemon's `e2ee_ready`: `null` for unrelated traffic (keep
   * waiting); throws when the handshake failed.
   */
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
      // An older daemon: the legacy box channel (no replay protection).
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
    // Deflated records travel as binary, so only with it.
    const deflating = binary && (payload[1] & DEFLATE) !== 0
    const mode: Mode = { kind: 'protected', send: transport.send, receive: transport.receive }
    return {
      sender: new Sender(mode, binary, transport.hash, deflating),
      receiver: new Receiver(mode, binary, deflating),
    }
  }
}

/**
 * The responder's half: Aries's LAN bridge answers devices itself, with
 * its own static key. Throws when `helloText` is not a protected hello.
 */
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
  // Taken only when the device offered it: one that did not refuses a flag it does not know.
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

/** A fresh X25519 key pair, as the bridge keeps it: [private, public]. */
export function generateKey(): [Uint8Array, Uint8Array] {
  const { privateKey, publicKey } = generateKeyPair()
  return [privateKey, publicKey]
}
