import { describe, expect, it } from 'vitest'
import { APP_ICONS } from './appIcons'
import {
  DANCE_FILM_STEPS,
  DANCE_FRAMES,
  danceAt,
  danceFilm,
  dancePose,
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
  HORNS,
  HORNS_CAST,
  HORNS_LENGTH,
  HORNS_SMALL,
  hornsAt,
  hornsOffset,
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
  SWAY_BALL,
  SWAY_HAIR,
  SWAY_HAIR_STRANDS,
  SWAY_INK,
  SWAY_UNIT,
  SWAY_WIDTHS,
  swayFrame,
  swayRest,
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
    for (const w of [1, 2.4]) expect(OUTER_R + (WIDTHS.outer * w + HALO.extra) / 2).toBeLessThanOrEqual(512)
    expect(STAR.startsWith(`M512.0,${(512 - INNER_R).toFixed(1)}`)).toBe(true)
    expect(STAR_LENGTH).toBeGreaterThan(5500)
  })
})

describe("each icon's mark", () => {
  it('has a look for every icon, the slime ones as goo and Inky as the pet', () => {
    for (const icon of APP_ICONS) expect(MARK_LOOKS[icon.id]).toBeDefined()
    for (const icon of APP_ICONS) expect(MARK_LOOKS[icon.id].light).not.toBeNull()
    expect(MARK_LOOKS.slime.motif).toBe('goo')
    expect(MARK_LOOKS.jelly.motif).toBe('goo')
    expect(MARK_LOOKS.inky.motif).toBe('jelly')
    expect(MARK_LOOKS.horns.motif).toBe('horns')
    expect(MARK_LOOKS.synthwave.motif).toBe('circle')
    expect(MARK_LOOKS.suspenders.motif).toBe('sway')
  })

  it('is the horns for the app’s own, inside the square', () => {
    for (const d of [HORNS, HORNS_SMALL]) {
      for (const v of d.match(/-?[\d.]+/g)!.map(Number)) {
        expect(v).toBeGreaterThan(0)
        expect(v).toBeLessThan(MARK_VIEW)
      }
    }
    expect(hornsAt(16)).toBe(HORNS_SMALL)
    expect(hornsAt(72)).toBe(HORNS)
  })

  it('grows the horns, holds them, and they go the way they came', () => {
    expect(hornsOffset(0)).toBe(HORNS_LENGTH)
    expect(hornsOffset(HORNS_CAST.grown)).toBe(0)
    expect(hornsOffset(HORNS_CAST.held)).toBe(0)
    expect(hornsOffset(HORNS_CAST.held + 1e-9)).toBeCloseTo(3 * HORNS_LENGTH, 3)
    expect(hornsOffset(1)).toBeCloseTo(2 * HORNS_LENGTH, 3)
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
    expect(LOTUS.full.rings.map((r) => r.step)).toEqual([6, 5, 4, 3, 2, 1, 0, 0])
    expect(LOTUS.small.growing).toBe(2)
    for (const flower of [LOTUS.full, LOTUS.small]) {
      for (const ring of flower.rings) {
        expect(ring.base + ring.length * 1.05).toBeLessThan(MARK_VIEW / 2)
        expect(ring.tuck).toBeGreaterThan(0)
        expect(ring.tuck).toBeLessThanOrEqual(1)
        for (const petal of ring.petals) {
          expect(Math.abs(petal.lean)).toBeLessThanOrEqual(2.4)
          for (const k of petal.sheen) expect(k >= 0 && k < LOTUS_SHEENS).toBe(true)
        }
      }
    }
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
    const first = lotusRingTimes(n, 1)
    const last = lotusRingTimes(n, n)
    expect(lotusRingAt(n, 1, first.out).out).toBeCloseTo(1, 5)
    expect(lotusRingAt(n, n, first.out).out).toBe(0)
    expect(lotusRingAt(n, 1, first.from + LOTUS_GROW.grow * 0.7).out).toBeGreaterThan(1)
    for (let step = 1; step <= n; step++) expect(lotusRingAt(n, step, times.held)).toEqual({ out: 1, opacity: 1 })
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

  const pairs = (d: string) => [...d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((q) => [Number(q[1]), Number(q[2])])

  it('raises the right shoulder as the left drops, the chest with it and the hips the other way', () => {
    const corners = (d: string) => {
      const [tl, , tr, , br, bl] = pairs(d)
      return { tl, tr, br, bl }
    }
    const { tl, tr, br, bl } = corners(swayFrame(1, 1, 0, 1).torso)
    const rest = corners(swayRest(1).torso)
    expect(tr[1]).toBeLessThan(tl[1])
    expect(tr[0]).toBeGreaterThan(rest.tr[0])
    expect(br[0]).toBeLessThan(rest.br[0])
    expect(bl[1]).toBe(br[1])
    expect(swayFrame(1, 1, 0, 1).handR.cy).toBeLessThan(swayRest(1).handR.cy)
    expect(swayFrame(1, 1, 0, 1).handL.cy).toBeGreaterThan(swayRest(1).handL.cy)
    expect(rest.tl[1]).toBe(rest.tr[1])
    const { hair } = swayRest(1)
    expect([hair.x, hair.y, hair.turn].map(Math.abs)).toEqual([0, 0, 0])
    expect(swayRest(1).ball.cy + swayRest(1).ball.ry).toBeCloseTo(SWAY_BALL.floor, 5)
  })

  it('lifts a foot off the floor: up and in, its hem and knee with it, the other leg standing', () => {
    const shoes = (d: string) => {
      const [l0, l1, r0, r1] = pairs(d)
      return { left: [l0, l1], right: [r0, r1] }
    }
    const rest = swayRest(1)
    const down = shoes(rest.shoes)
    const up = shoes(swayFrame(0, 0, 0, 1, 0, 1).shoes)
    expect(up.left).toEqual(down.left)
    for (const i of [0, 1]) expect(up.right[i][1]).toBeLessThan(down.right[i][1] - 4 * SWAY_UNIT)
    expect(down.right[1][1]).toBe(down.right[0][1])
    const stepping = pairs(swayFrame(0, 0, 0, 1, 0, 1).pants)
    expect(stepping).toHaveLength(pairs(rest.pants).length)
    expect(shoes(swayFrame(0, 0, 0, 1, 0, -1).shoes).right).toEqual(down.right)
    expect(shoes(swayFrame(0, 0, 0, 1, 0, -1).shoes).left[0][1]).toBeLessThan(down.left[0][1])
  })

  it('keeps whoever dances inside the square, the strap inside the top, at every weight', () => {
    for (const m of [1, 2.4]) {
      for (const pose of danceFilm(m)) {
        const shapes = [pose.neck, pose.torso, pose.strap, pose.patch, pose.folds]
        const drawn = [...shapes, pose.pants, pose.shoes, pose.soles, pose.cuffs, pose.band, pose.seams].flatMap(pairs)
        for (const [x, y] of drawn) {
          expect(x).toBeGreaterThan(60)
          expect(x).toBeLessThan(MARK_VIEW - 60)
          expect(y).toBeGreaterThan(60)
          expect(y).toBeLessThan(MARK_VIEW - 60)
        }
        for (const shape of [pose.armL, pose.armR]) {
          for (const [x, y] of pairs(shape)) {
            expect(x).toBeGreaterThan(0)
            expect(x).toBeLessThan(MARK_VIEW)
            expect(y).toBeGreaterThan(0)
          }
        }
        const strap = pairs(pose.strap)
        const torso = pairs(pose.torso)
        expect(strap).toHaveLength(10)
        const xs = torso.map((q) => q[0])
        const ys = torso.map((q) => q[1])
        for (const [x, y] of strap) {
          expect(x).toBeGreaterThan(Math.min(...xs) - 4 * SWAY_UNIT)
          expect(x).toBeLessThan(Math.max(...xs) + 4 * SWAY_UNIT)
          expect(y).toBeGreaterThan(Math.min(...ys) - 4 * SWAY_UNIT)
          expect(y).toBeLessThan(Math.max(...ys) + 7 * SWAY_UNIT)
        }
        expect(pose.ball).toEqual(swayRest(m).ball)
        expect(pose.shadow).toEqual(swayRest(m).shadow)
        for (const hand of [pose.handL, pose.handR]) {
          expect(hand.cx - SWAY_WIDTHS.hand).toBeGreaterThan(0)
          expect(hand.cx + SWAY_WIDTHS.hand).toBeLessThan(MARK_VIEW)
          expect(hand.cy - SWAY_WIDTHS.hand).toBeGreaterThan(0)
        }
      }
    }
    for (const d of [SWAY_HAIR, SWAY_HAIR_STRANDS]) {
      for (const [x, y] of pairs(d)) {
        expect(x).toBeGreaterThan(60)
        expect(x).toBeLessThan(MARK_VIEW - 60)
        expect(y).toBeGreaterThan(0)
        expect(y).toBeLessThan(MARK_VIEW)
      }
    }
    expect(SWAY_BALL.cx + SWAY_BALL.r * 1.06).toBeLessThan(MARK_VIEW)
    expect(SWAY_INK.dark.top).not.toEqual(SWAY_INK.light.top)
    expect(SWAY_INK.dark.strap).not.toBe(SWAY_INK.light.strap)
    expect(SWAY_INK.dark.ball).toEqual(SWAY_INK.light.ball)
  })

  it('dances the loop a frame of the GIF at a time, and the film ends as it began', () => {
    const film = danceFilm(1)
    const n = DANCE_FRAMES * DANCE_FILM_STEPS
    expect(film).toHaveLength(n + 1)
    expect(film[n]).toEqual(film[0])
    expect(danceAt(1)).toEqual(danceAt(0))
    for (let i = 1; i <= DANCE_FRAMES; i++) {
      const [a, b] = [danceAt((i - 1) / DANCE_FRAMES), danceAt(i / DANCE_FRAMES)]
      expect(Math.abs(b.squat - a.squat)).toBeLessThan(0.5)
      expect(Math.abs(b.lean - a.lean)).toBeLessThan(15)
      expect(Math.abs(b.whip - a.whip)).toBeLessThan(30)
    }
  })

  it('does each move of the loop on its frame of the GIF', () => {
    const at = (f: number) => danceAt(f / DANCE_FRAMES)
    const pose = (f: number) => dancePose(f / DANCE_FRAMES, 1)
    const shoes = (d: string) => pairs(d)
    const rest = swayRest(1)
    const floor = shoes(rest.shoes)
    const flamingo = shoes(pose(1).shoes)
    expect(at(1).knee).toBe(1)
    expect(at(1).fold).toBe(1)
    expect(flamingo[0][1]).toBeCloseTo(floor[0][1], 0)
    expect(flamingo[3][1]).toBeLessThan(floor[3][1] - 10 * SWAY_UNIT)
    for (const f of [9, 33]) {
      const wide = at(f)
      expect(wide.knee).toBe(0)
      expect(wide.wide).toBe(9)
      expect(wide.squat).toBeLessThan(0.1)
      expect(Math.abs(wide.lean)).toBeLessThan(1)
      const feet = shoes(pose(f).shoes)
      expect(feet[3][0] - feet[0][0]).toBeGreaterThan(floor[3][0] - floor[0][0])
    }
    expect(at(8.5).whip).toBeLessThan(-20)
    expect(at(10.5).whip).toBeGreaterThan(15)
    expect(at(32.5).whip).toBeLessThan(-20)
    for (const f of [18, 24, 43]) {
      expect(at(f).squat).toBeGreaterThan(0.9)
      expect(at(f).bow).toBeGreaterThan(3)
    }
    expect(at(18).lean).toBeGreaterThan(10)
    expect(at(24).lean).toBeLessThan(-10)
    expect(at(43).lean).toBeGreaterThan(10)
    expect(pose(18).hair.y).toBeGreaterThan(rest.hair.y)
    for (const f of [0, 5, 52]) expect(at(f).slip).toBe(0)
    for (const f of [27, 33, 40, 46]) expect(at(f).slip).toBeCloseTo(1, 5)
    const top = (d: string) =>
      Math.min(
        ...pairs(d)
          .slice(6)
          .map((q) => q[1]),
      )
    expect(top(pose(33).strap)).toBeGreaterThan(top(rest.strap) + 4 * SWAY_UNIT)
    expect(at(17).trail).toBeLessThan(0)
    expect(at(23).trail).toBeGreaterThan(0)
    expect(at(33).trail).toBeCloseTo(0, 5)
    expect(at(48).lift).toBeGreaterThan(2)
    const hop = shoes(pose(48).shoes)
    expect(hop[0][1]).toBeLessThan(floor[0][1])
  })

  it('skips only fine-detail paths when fine=false while preserving core geometry and defaults', () => {
    for (const m of [1, 2.4]) {
      expect(swayRest(m)).toEqual(swayRest(m, true))
      expect(swayRest(m, false)).toEqual(swayFrame(0, 0, 0, m, 0, 0, false))
      for (const p of [0, 0.125, 0.25, 0.5, 0.75, 0.57, 0.66, 0.84, 0.93]) {
        const full = dancePose(p, m)
        expect(full).toEqual(dancePose(p, m, true))
        const coarse = dancePose(p, m, false)
        for (const k of ['patch', 'folds', 'soles', 'cuffs', 'band', 'seams'] as const) {
          expect(full[k].length).toBeGreaterThan(0)
          expect(coarse[k]).toBe('')
        }
        expect({
          ...coarse,
          patch: full.patch,
          folds: full.folds,
          soles: full.soles,
          cuffs: full.cuffs,
          band: full.band,
          seams: full.seams,
        }).toEqual(full)
      }
    }
  })
})
