import { describe, expect, it } from 'vitest'
import { fromUtf8, utf8 } from './bytes'
import { boxKeyPair, open, seal } from './seal'

describe('seal', () => {
  it('generates distinct 32-byte X25519 key pairs and round-trips sealed payloads', () => {
    const first = boxKeyPair()
    const second = boxKeyPair()
    expect(first.publicKey).toBeInstanceOf(Uint8Array)
    expect(first.secretKey).toBeInstanceOf(Uint8Array)
    expect(first.publicKey).toHaveLength(32)
    expect(first.secretKey).toHaveLength(32)
    expect(first.publicKey).not.toEqual(second.publicKey)
    expect(first.secretKey).not.toEqual(second.secretKey)

    const sealed = seal(first.publicKey, utf8('hello seal'))
    const opened = open(first.secretKey, sealed)
    expect(opened).not.toBeNull()
    expect(fromUtf8(opened!, true)).toBe('hello seal')
    expect(open(second.secretKey, sealed)).toBeNull()
  })

  it('rejects short or corrupted sealed payloads', () => {
    const pair = boxKeyPair()
    expect(open(pair.secretKey, '')).toBeNull()
    expect(open(pair.secretKey, 'AAAA')).toBeNull()
    const sealed = seal(pair.publicKey, utf8('payload'))
    const tampered = sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA')
    expect(open(pair.secretKey, tampered)).toBeNull()
  })
})
