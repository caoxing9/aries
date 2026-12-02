import { describe, expect, it } from 'vitest'
import { castAt, ease, HALO, INNER_R, OUTER_R, RUNES_R, STAR, STAR_LENGTH, WIDTHS, weightAt } from './mark'

describe('the mark', () => {
  it('eases as cubic-bezier(.65, 0, .35, 1)', () => {
    expect(ease(0)).toBe(0)
    expect(ease(1)).toBeCloseTo(1, 5)
    expect(ease(0.5)).toBeCloseTo(0.5, 5)
    expect(ease(0.25)).toBeLessThan(0.25)
    expect(ease(0.75)).toBeGreaterThan(0.75)
  })

  it('casts the star: drawn, held, let go', () => {
    expect(castAt(0)).toEqual({ drawn: 0, opacity: 1 })
    expect(castAt(0.45).drawn).toBe(1)
    expect(castAt(0.6)).toEqual({ drawn: 1, opacity: 1 })
    expect(castAt(0.85).opacity).toBeGreaterThan(0)
    expect(castAt(1).opacity).toBeCloseTo(0, 5)
  })

  it('thickens its lines the smaller it is', () => {
    expect(weightAt(12)).toBe(2.4)
    expect(weightAt(16)).toBe(2.4)
    expect(weightAt(18)).toBeCloseTo(2.2)
    expect(weightAt(24)).toBe(1.7)
    expect(weightAt(200)).toBe(1)
  })

  it('writes the runes between its rings, the star on the inner one', () => {
    expect(RUNES_R).toBeGreaterThan(INNER_R)
    expect(RUNES_R).toBeLessThan(OUTER_R)
    // The outer ring and its glow stay in the square at every weight (no renderer clips it differently).
    for (const w of [1, 2.4]) expect(OUTER_R + (WIDTHS.outer * w + HALO.extra) / 2).toBeLessThanOrEqual(512)
    expect(STAR.startsWith(`M512.0,${(512 - INNER_R).toFixed(1)}`)).toBe(true)
    expect(STAR_LENGTH).toBeGreaterThan(5500)
  })
})
