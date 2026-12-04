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
  LOTUS,
  LOTUS_GLOW,
  LOTUS_GROW,
  LOTUS_INK,
  LOTUS_LIGHT,
  LOTUS_SHEENS,
  lotusAt,
  lotusGradients,
  lotusLightAt,
  lotusRingAt,
  lotusRingTimes,
  lotusTimes,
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

  it('is the lotus for the lotus: fewer, larger petals drawn small, the same flower every time', () => {
    expect(MARK_LOOKS.lotus.motif).toBe('lotus')
    expect(lotusAt(16)).toBe(LOTUS.small)
    expect(lotusAt(72)).toBe(LOTUS.full)
    expect(LOTUS.full.rings.map((r) => r.kind)).toEqual([
      'glass',
      'half',
      'petal',
      'petal',
      'petal',
      'petal',
      'core',
      'core',
    ])
    // The outermost ring is the last to grow; the heart's rings do not.
    expect(LOTUS.full.rings.map((r) => r.step)).toEqual([6, 5, 4, 3, 2, 1, 0, 0])
    expect(LOTUS.small.growing).toBe(2)
    for (const flower of [LOTUS.full, LOTUS.small]) {
      for (const ring of flower.rings) {
        // Its tips inside the square, however its petals drifted.
        expect(ring.base + ring.length * 1.05).toBeLessThan(MARK_VIEW / 2)
        expect(ring.tuck).toBeGreaterThan(0)
        expect(ring.tuck).toBeLessThanOrEqual(1)
        for (const petal of ring.petals) {
          expect(Math.abs(petal.lean)).toBeLessThanOrEqual(2.4)
          for (const k of petal.sheen) expect(k >= 0 && k < LOTUS_SHEENS).toBe(true)
        }
      }
    }
    // gen_icon.py draws the same numbers (its lehmer, its lotus_rings).
    expect(LOTUS.full.rings[0].petals[0].angle).toBeCloseTo(-0.0254, 3)
  })

  it('gives every sheen and every part of a petal a gradient, on either ground', () => {
    for (const palette of [LOTUS_GLOW, LOTUS_INK]) {
      const ids = lotusGradients(palette).map((g) => g.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (let k = 0; k < LOTUS_SHEENS; k++) expect(ids).toEqual(expect.arrayContaining([`x${k}`, `y${k}`]))
      for (const g of lotusGradients(palette)) {
        expect(Boolean(g.line) !== Boolean(g.disc)).toBe(true)
        for (const [o, , a] of g.stops) expect(o >= 0 && o <= 1 && a >= 0 && a <= 1).toBe(true)
      }
    }
  })

  it('grows from the heart out, holds, and is drawn back from the outside in', () => {
    const n = LOTUS.full.growing
    const times = lotusTimes(n)
    expect(lotusRingAt(n, 1, 0)).toEqual({ out: 0, opacity: 0 })
    // The first ring is out while the last has not started.
    const first = lotusRingTimes(n, 1)
    const last = lotusRingTimes(n, n)
    expect(lotusRingAt(n, 1, first.out).out).toBeCloseTo(1, 5)
    expect(lotusRingAt(n, n, first.out).out).toBe(0)
    // It arrives a little past its place.
    expect(lotusRingAt(n, 1, first.from + LOTUS_GROW.grow * 0.7).out).toBeGreaterThan(1)
    // Held: every ring in its place, showing.
    for (let step = 1; step <= n; step++) expect(lotusRingAt(n, step, times.held)).toEqual({ out: 1, opacity: 1 })
    // The outermost goes first; the innermost is the last gone, at the cycle's `gone`.
    expect(last.back).toBe(times.held)
    expect(first.gone).toBe(times.gone)
    expect(lotusRingAt(n, n, last.gone).out).toBe(0)
    expect(lotusRingAt(n, 1, last.gone).out).toBeGreaterThan(0.9)
    expect(times.cycle).toBe(times.gone + LOTUS_GROW.rest)
  })

  it('lights the lotus as it grows: dark at first, brighter with every ring, brightest held, gone with it', () => {
    const n = LOTUS.full.growing
    const times = lotusTimes(n)
    expect(lotusLightAt(n, 0)).toBe(0)
    expect(lotusLightAt(n, times.grown)).toBeCloseTo(LOTUS_LIGHT.grown, 5)
    expect(lotusLightAt(n, times.held - 1e-6)).toBeCloseTo(1, 5)
    expect(lotusLightAt(n, times.gone)).toBe(0)
    let before = 0
    for (let t = LOTUS_GROW.first; t < times.held; t += 50) {
      const now = lotusLightAt(n, t)
      expect(now).toBeGreaterThanOrEqual(before)
      before = now
    }
  })
})
