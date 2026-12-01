// A value sealed to someone's public key (docs/push.md, "Sealing"):
// base64(ephemeral public key (32) ‖ nonce (24) ‖ box), NaCl `crypto_box`
// from a keypair made for the one message. A phone seals a notification's
// action to its computer's bridge key; a computer seals a push to the
// gateway's.

import nacl from 'tweetnacl'
import { b64, concat, randomBytes, unb64 } from './bytes'

// tweetnacl looks for a random source of its own, which Hermes lacks: the platform's, as everywhere here.
nacl.setPRNG((x, n) => x.set(randomBytes(n)))

/** `plain` sealed to public key `to`. */
export function seal(to: Uint8Array, plain: Uint8Array): string {
  const own = nacl.box.keyPair()
  const nonce = nacl.randomBytes(24)
  const box = nacl.box(plain, nonce, to, own.secretKey)
  return b64(concat([own.publicKey, nonce, box]))
}

/** What was sealed to the public key of `secret`. */
export function open(secret: Uint8Array, sealed: string): Uint8Array | null {
  const wire = unb64(sealed)
  if (wire.length < 56) return null
  return nacl.box.open(wire.subarray(56), wire.subarray(32, 56), wire.subarray(0, 32), secret)
}
