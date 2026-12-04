import { describe, expect, it } from 'vitest'
import { APP_ICONS } from './appIcons'
import {
  castAt,
  DRIP,
  DRIPS,
  DROP_FALL,
  dripAt,
  dripTop,
  dropR,
  ease,
  HALO,
  HOP_TOP,
  hopAt,
  INNER_R,
  JELLY_FIT,
  JELLY_FOOT,
  MARK_LOOKS,
  MARK_VIEW,
  OUTER_R,
  RUNES_R,
  STAR,
  STAR_LENGTH,
  WIDTHS,
  weightAt,
} from './mark'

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

describe("each icon's mark", () => {
  it('has a look for every icon, the slime ones as goo and Inky as the pet', () => {
    for (const icon of APP_ICONS) expect(MARK_LOOKS[icon.id]).toBeDefined()
    // The app's own icon in its neon on either ground, as the others.
    for (const icon of APP_ICONS) expect(MARK_LOOKS[icon.id].light).not.toBeNull()
    expect(MARK_LOOKS.slime.motif).toBe('goo')
    expect(MARK_LOOKS.jelly.motif).toBe('goo')
    expect(MARK_LOOKS.inky.motif).toBe('jelly')
    expect(MARK_LOOKS.synthwave.motif).toBe('circle')
  })

  it('drips: stretches, lets a drop go, springs back, the drop gone by its end', () => {
    expect(dripAt(0)).toEqual({ stretch: DRIP.rest, drop: 0, fall: 0, opacity: 1 })
    expect(dripAt(DRIP.letGo - 1e-9).stretch).toBeCloseTo(1, 5)
    expect(dripAt(DRIP.back).stretch).toBeCloseTo(DRIP.rest, 5)
    expect(dripAt(DRIP.gone).opacity).toBeCloseTo(0, 5)
    expect(dripAt(1)).toMatchObject({ stretch: DRIP.rest, opacity: 0 })
  })

  it('keeps what drips inside the square', () => {
    for (const d of DRIPS) {
      const [, top] = dripTop(d)
      expect(top + d.length + 10 + dropR(d) * 2 + DROP_FALL).toBeLessThan(MARK_VIEW)
    }
  })

  it('hops: crouched at both ends, up at the top, the jelly inside the square', () => {
    expect(hopAt(0)).toEqual(hopAt(1))
    expect(hopAt(0.45).rise).toBe(HOP_TOP)
    expect(hopAt(0.8)).toMatchObject({ rise: 0, y: 0.88 })
    expect(JELLY_FOOT).toBeLessThan(MARK_VIEW)
    const top = JELLY_FIT.cy + 40 + (290 - 540) * JELLY_FIT.scale
    expect(top - HOP_TOP).toBeGreaterThan(0)
  })
})
