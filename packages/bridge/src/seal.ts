import nacl from 'tweetnacl'
import { b64, concat, randomBytes, unb64 } from './bytes'

nacl.setPRNG((x, n) => x.set(randomBytes(n)))

export function boxKeyPair(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  return nacl.box.keyPair()
}

export function seal(to: Uint8Array, plain: Uint8Array): string {
  const own = boxKeyPair()
  const nonce = nacl.randomBytes(24)
  const box = nacl.box(plain, nonce, to, own.secretKey)
  return b64(concat([own.publicKey, nonce, box]))
}

export function open(secret: Uint8Array, sealed: string): Uint8Array | null {
  const wire = unb64(sealed)
  if (wire.length < 56) return null
  return nacl.box.open(wire.subarray(56), wire.subarray(32, 56), wire.subarray(0, 32), secret)
}
