import { describe, expect, it } from 'vitest'
import { rendered, TUNES } from './tunes'

describe('rendered', () => {
  it('lasts as long as its notes', () => {
    const { notes } = TUNES.listening
    const [, at, length] = notes[notes.length - 1]
    expect(rendered('listening', 8000)).toHaveLength(Math.ceil((at + length) * 8000))
  })

  it('is as loud as its volume, times what is asked', () => {
    const peak = (samples: Int16Array) => samples.reduce((most, s) => Math.max(most, Math.abs(s)), 0) / 32767
    expect(peak(rendered('listening', 44_100))).toBeCloseTo(TUNES.listening.volume, 2)
    expect(peak(rendered('listening', 44_100, 3))).toBeCloseTo(TUNES.listening.volume * 3, 2)
    // Never past full scale.
    expect(peak(rendered('failed', 44_100, 100))).toBe(1)
  })

  it('starts and ends in silence: no click', () => {
    const samples = rendered('sent', 44_100, 4)
    expect(samples[0]).toBe(0)
    expect(Math.abs(samples[samples.length - 1])).toBeLessThan(8)
  })

  it('plays each note at its pitch', () => {
    // Upward crossings of zero in the first note, 0.05 s of 783.99 Hz.
    const rate = 44_100
    const samples = rendered('sent', rate, 4).subarray(0, Math.round(0.05 * rate))
    let crossings = 0
    for (let i = 1; i < samples.length; i++) if (samples[i - 1] <= 0 && samples[i] > 0) crossings++
    expect(Math.abs(crossings - 783.99 * 0.05)).toBeLessThanOrEqual(1)
  })
})
