// Noise_NK_25519_ChaChaPoly_SHA256, the two messages of it Sophon uses
// (`src/daemon/relay.rs`, which runs it with `snow`):
//
//   <- s            the responder's static key, known from pairing
//   ...
//   -> e, es        the initiator's hello
//   <- e, ee        the responder's ready
//
// then two ciphers with explicit nonces (snow's stateless transport): the
// initiator sends with the first, the responder with the second.

import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { x25519 } from '@noble/curves/ed25519.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes, utf8 } from './bytes'

const PROTOCOL = 'Noise_NK_25519_ChaChaPoly_SHA256'
const DHLEN = 32
const TAG = 16
/** The largest Noise message, its tag included. */
export const NOISE_MAX = 65535

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** ChaChaPoly's nonce: four zero bytes, then the counter little-endian. */
function nonceOf(n: bigint): Uint8Array {
  const out = new Uint8Array(12)
  // Two 32-bit halves: not every engine has `setBigUint64`.
  const view = new DataView(out.buffer)
  view.setUint32(4, Number(n & 0xffffffffn), true)
  view.setUint32(8, Number((n >> 32n) & 0xffffffffn), true)
  return out
}

/** A cipher of the transport: its key, any nonce. */
export class Cipher {
  constructor(private readonly key: Uint8Array) {}

  encrypt(nonce: bigint, plain: Uint8Array, ad: Uint8Array = new Uint8Array(0)): Uint8Array {
    return chacha20poly1305(this.key, nonceOf(nonce), ad).encrypt(plain)
  }

  /** Throws when the message fails authentication. */
  decrypt(nonce: bigint, sealed: Uint8Array, ad: Uint8Array = new Uint8Array(0)): Uint8Array {
    return chacha20poly1305(this.key, nonceOf(nonce), ad).decrypt(sealed)
  }
}

/** HKDF as Noise has it: two outputs from the chaining key and `ikm`. */
function hkdf2(ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  const temp = hmac(sha256, ck, ikm)
  const one = hmac(sha256, temp, Uint8Array.of(1))
  const two = hmac(sha256, temp, concat(one, Uint8Array.of(2)))
  return [one, two]
}

/** A fresh X25519 key pair: (private, public). */
export function generateKeyPair(): { privateKey: Uint8Array; publicKey: Uint8Array } {
  const privateKey = randomBytes(32)
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) }
}

export const publicKeyOf = (privateKey: Uint8Array): Uint8Array => x25519.getPublicKey(privateKey)

/** The symmetric state both sides keep through the handshake. */
class Symmetric {
  h: Uint8Array
  ck: Uint8Array
  private k: Uint8Array | null = null
  private n = 0n

  constructor() {
    const name = utf8(PROTOCOL)
    // The name is exactly 32 bytes: it is the first hash as it is.
    this.h = name.length === 32 ? name : sha256(name)
    this.ck = this.h
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(concat(this.h, data))
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf2(this.ck, ikm)
    this.ck = ck
    this.k = k
    this.n = 0n
  }

  encryptAndHash(plain: Uint8Array): Uint8Array {
    const out = this.k ? new Cipher(this.k).encrypt(this.n++, plain, this.h) : plain
    this.mixHash(out)
    return out
  }

  decryptAndHash(sealed: Uint8Array): Uint8Array {
    const out = this.k ? new Cipher(this.k).decrypt(this.n++, sealed, this.h) : sealed
    this.mixHash(sealed)
    return out
  }

  split(): [Cipher, Cipher] {
    const [a, b] = hkdf2(this.ck, new Uint8Array(0))
    return [new Cipher(a), new Cipher(b)]
  }
}

/** What a finished handshake leaves: the ciphers each way and its hash. */
export interface Transport {
  /** What this side sends with. */
  send: Cipher
  /** What it receives with. */
  receive: Cipher
  /** The handshake hash, the same on both ends. */
  hash: Uint8Array
}

/** The initiator: knows the responder's static key. */
export class Initiator {
  private readonly ss = new Symmetric()
  private readonly e = generateKeyPair()

  constructor(
    prologue: Uint8Array,
    private readonly rs: Uint8Array,
  ) {
    this.ss.mixHash(prologue)
    this.ss.mixHash(rs)
  }

  /** `-> e, es` with `payload`. */
  writeHello(payload: Uint8Array): Uint8Array {
    this.ss.mixHash(this.e.publicKey)
    this.ss.mixKey(x25519.getSharedSecret(this.e.privateKey, this.rs))
    return concat(this.e.publicKey, this.ss.encryptAndHash(payload))
  }

  /** `<- e, ee`: the responder's payload and the transport. Throws when it is not one. */
  readReady(message: Uint8Array): { payload: Uint8Array; transport: Transport } {
    if (message.length < DHLEN + TAG) throw new Error('Handshake message too short')
    const re = message.subarray(0, DHLEN)
    this.ss.mixHash(re)
    this.ss.mixKey(x25519.getSharedSecret(this.e.privateKey, re))
    const payload = this.ss.decryptAndHash(message.subarray(DHLEN))
    const [c1, c2] = this.ss.split()
    return { payload, transport: { send: c1, receive: c2, hash: this.ss.h } }
  }
}

/** The responder: holds the static key the initiator knows. */
export class Responder {
  private readonly ss = new Symmetric()
  private re: Uint8Array | null = null

  constructor(
    prologue: Uint8Array,
    private readonly s: Uint8Array,
  ) {
    this.ss.mixHash(prologue)
    this.ss.mixHash(publicKeyOf(s))
  }

  /** `-> e, es`: the initiator's payload. Throws when it is not one. */
  readHello(message: Uint8Array): Uint8Array {
    if (message.length < DHLEN) throw new Error('Handshake message too short')
    this.re = message.slice(0, DHLEN)
    this.ss.mixHash(this.re)
    this.ss.mixKey(x25519.getSharedSecret(this.s, this.re))
    return this.ss.decryptAndHash(message.subarray(DHLEN))
  }

  /** `<- e, ee` with `payload`, and the transport. */
  writeReady(payload: Uint8Array): { message: Uint8Array; transport: Transport } {
    if (!this.re) throw new Error('No hello read')
    const e = generateKeyPair()
    this.ss.mixHash(e.publicKey)
    this.ss.mixKey(x25519.getSharedSecret(e.privateKey, this.re))
    const message = concat(e.publicKey, this.ss.encryptAndHash(payload))
    const [c1, c2] = this.ss.split()
    return { message, transport: { send: c2, receive: c1, hash: this.ss.h } }
  }
}
