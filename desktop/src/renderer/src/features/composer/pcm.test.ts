import { describe, expect, it } from 'vitest'
import { base64, loudness, pcm16, RATE, resample, spaced } from './pcm'

describe('a recording for the service', () => {
  it('is left as it is at 16 kHz, and made 16 kHz from 48', () => {
    const at16 = new Float32Array([0.1, 0.2])
    expect(resample(at16, RATE)).toBe(at16)
    const at48 = new Float32Array(Array.from({ length: 48 }, (_, i) => i / 48))
    const out = resample(at48, 48_000)
    expect(out.length).toBe(16)
    expect(out[1]).toBeCloseTo(3 / 48)
  })

  it('is 16-bit little-endian, clipped, in base64', () => {
    const bytes = pcm16(new Float32Array([0.5, -1, 2]))
    const view = new DataView(bytes.buffer)
    expect([view.getInt16(0, true), view.getInt16(2, true), view.getInt16(4, true)]).toEqual([16383, -32768, 32767])
    expect(base64(new Uint8Array([0, 64]))).toBe('AEA=')
  })
})

describe('the words put in', () => {
  it('are spaced from an English word before them, not from Chinese', () => {
    expect(spaced('run', 'the tests')).toBe(' the tests')
    expect(spaced('done.', 'Next')).toBe(' Next')
    expect(spaced('run ', 'tests')).toBe('tests')
    expect(spaced('改一下', 'composer')).toBe('composer')
    expect(spaced('run', '然后')).toBe('然后')
    expect(spaced('', 'Hello')).toBe('Hello')
  })

  it('is as loud as it is to show: a hum near nothing, a word well over it, a shout all of it', () => {
    const tone = (peak: number) => Float32Array.from({ length: 1600 }, (_, i) => peak * Math.sin(i / 3))
    expect(loudness(new Float32Array(0))).toBe(0)
    expect(loudness(new Float32Array(1600))).toBe(0)
    expect(loudness(tone(0.004))).toBeLessThan(0.12)
    expect(loudness(tone(0.05))).toBeGreaterThan(0.3)
    expect(loudness(tone(0.05))).toBeLessThan(0.5)
    expect(loudness(tone(0.2))).toBeGreaterThan(0.6)
    expect(loudness(tone(0.5))).toBe(1)
  })
})
