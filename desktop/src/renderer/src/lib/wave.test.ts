import { describe, expect, it } from 'vitest'
import { ink, ride, SEA_HEIGHT, seaDots, surface } from './wave'

const still = { x: 0, height: 0, time: 3, level: 1, shown: 1 }

describe('the wave', () => {
  it('is a skin of water: dark at its surface, empty under it', () => {
    expect(ink(0, 34, 36)).toBeGreaterThan(0.4)
    expect(ink(0, 8, 36)).toBeLessThan(0.05)
    expect(ink(0, 40, 36)).toBe(0)
  })

  it('takes the place of the still water where it stands', () => {
    const wave = { ...still, x: 220, height: 36 }
    for (const [x, y] of seaDots(wave, 440, 2.5, 1.5))
      if (surface((x - 220) / 36) * 36 > 30) expect(y).toBeLessThan(SEA_HEIGHT - 12)
  })

  it('stays in its box, and is gone with the water', () => {
    for (let x = -100; x < 520; x += 45)
      for (const [, y] of seaDots({ ...still, x, height: 36 }, 440, 2.5, 1.5)) {
        expect(y).toBeGreaterThanOrEqual(0)
        expect(y + 1.5).toBeLessThanOrEqual(SEA_HEIGHT)
      }
    expect(seaDots({ ...still, shown: 0 }, 440, 2.5, 1.5)).toEqual([])
  })

  it('lifts what is over it clear of its crest, and nothing far from it', () => {
    for (let from = -4; from < 4; from += 0.25) {
      const highest = surface(Math.max(from, Math.min(0, from + 2)))
      expect(ride(from, from + 2)).toBeGreaterThan(highest - 0.12)
    }
    expect(ride(-9, -6)).toBeLessThan(0.02)
  })
})
