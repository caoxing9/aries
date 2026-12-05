import { describe, expect, it } from 'vitest'
import { APP_ICONS } from './appIcons'
import {
  bounceAt,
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
  SWAY,
  SWAY_BALL,
  SWAY_HAIR,
  SWAY_HAIR_STRANDS,
  SWAY_INK,
  SWAY_STEPS,
  SWAY_UNIT,
  SWAY_WIDTHS,
  swayAt,
  swayFilm,
  stepAt,
  swayFrame,
  swayPose,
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
    expect(MARK_LOOKS.suspenders.motif).toBe('sway')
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

  /** Every coordinate a path has (its `M`, `L` and `A` ends are all pairs). */
  const pairs = (d: string) => [...d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((q) => [Number(q[1]), Number(q[2])])

  it('sways: a shoulder up each side, held there, the same back as there', () => {
    expect(swayAt(0)).toBe(-1)
    expect(swayAt(SWAY.hold)).toBe(-1)
    expect(swayAt(0.25)).toBeCloseTo(0, 5)
    for (const p of [0.5 - SWAY.hold, 0.5, 0.5 + SWAY.hold]) expect(swayAt(p)).toBeCloseTo(1, 5)
    expect(swayAt(0.3)).toBeCloseTo(swayAt(0.7), 9)
    expect(swayAt(1)).toBe(-1)
    // The holds' ends are steps of the film, which ends as it began.
    expect((SWAY.hold * SWAY_STEPS) % 1).toBe(0)
    const film = swayFilm(1)
    expect(film).toHaveLength(SWAY_STEPS + 1)
    // It ends as it began, but for the ball, turned once round.
    expect(film[SWAY_STEPS]).toEqual({ ...film[0], ball: { ...film[0].ball, turn: 360 } })
    expect(film[1].torso).toBe(film[0].torso)
    expect(film[2].torso).not.toBe(film[0].torso)
  })

  it('raises the right shoulder as the left drops, the chest with it and the hips the other way', () => {
    // The top's corners: a shoulder, the collar it bends by, the other shoulder, a side, the waist's two ends.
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
    // Its hands go with its shoulders.
    expect(swayFrame(1, 1, 0, 1).handR.cy).toBeLessThan(swayRest(1).handR.cy)
    expect(swayFrame(1, 1, 0, 1).handL.cy).toBeGreaterThan(swayRest(1).handL.cy)
    // Still, it stands upright, its shoulders level, the hair in its place, the ball on the floor.
    expect(rest.tl[1]).toBe(rest.tr[1])
    const { hair } = swayRest(1)
    expect([hair.x, hair.y, hair.turn].map(Math.abs)).toEqual([0, 0, 0])
    expect(swayRest(1).ball.cy + swayRest(1).ball.ry).toBeCloseTo(SWAY_BALL.floor, 5)
  })

  it('steps in time: the foot of the side it goes over to off the floor between the beats, down on each', () => {
    // Both feet down on the beats and while a side is held; the left up going left, then the right.
    for (const p of [0, SWAY.hold, 0.5, 0.5 + SWAY.hold, 1]) expect(stepAt(p)).toBeCloseTo(0, 9)
    expect(stepAt(0.25)).toBeCloseTo(-1, 9)
    expect(stepAt(0.75)).toBeCloseTo(1, 9)
    expect(stepAt(0.2)).toBeCloseTo(-stepAt(0.7), 9)
    // A shoe's two ends, a leg's: the left's, then the right's.
    const shoes = (d: string) => {
      const [l0, l1, r0, r1] = pairs(d)
      return { left: [l0, l1], right: [r0, r1] }
    }
    const rest = swayRest(1)
    const down = shoes(rest.shoes)
    const up = shoes(swayFrame(0, 0, 0, 1, 0, 1).shoes)
    // The right foot comes up and in, its outer side the lower (the shin leans out to the knee); the left stays.
    expect(up.left).toEqual(down.left)
    for (const i of [0, 1]) expect(up.right[i][1]).toBeLessThan(down.right[i][1] - 4 * SWAY_UNIT)
    expect(up.right[1][0]).toBeLessThan(down.right[1][0])
    expect(up.right[1][1]).toBeGreaterThan(up.right[0][1])
    expect(down.right[1][1]).toBe(down.right[0][1])
    // Its hem and its knee go with it; the other leg's stay.
    const [, , kneeR, hemR, , , , , , , kneeL] = pairs(rest.pants)
    const stepping = pairs(swayFrame(0, 0, 0, 1, 0, 1).pants)
    expect(stepping).toHaveLength(pairs(rest.pants).length)
    expect(stepping[3][1]).toBeLessThan(hemR[1])
    expect(stepping[2][0]).toBeGreaterThan(kneeR[0])
    expect(stepping[10]).toEqual(kneeL)
    // Mirrored, the left's.
    expect(shoes(swayFrame(0, 0, 0, 1, 0, -1).shoes).right).toEqual(down.right)
    expect(shoes(swayFrame(0, 0, 0, 1, 0, -1).shoes).left[0][1]).toBeLessThan(down.left[0][1])
    // Swaying, the shoes are on the floor at each side and one is off it between.
    expect(swayPose(0, 1).shoes).toBe(rest.shoes)
    expect(swayPose(0.5, 1).shoes).toBe(rest.shoes)
    expect(swayPose(0.25, 1).shoes).toBe(swayFrame(0, 0, 0, 1, 0, -1).shoes)
  })

  it('bounces the ball: on the floor at each side, up between, pressed flat only as it lands', () => {
    expect(bounceAt(0)).toBe(1)
    expect(bounceAt(0.5)).toBe(0)
    expect(bounceAt(0.25)).toBeCloseTo(0.75, 9)
    expect(bounceAt(0.8)).toBeCloseTo(bounceAt(0.2), 9)
    for (const p of [0, 0.5]) expect(swayPose(p, 1).ball.cy + swayPose(p, 1).ball.ry).toBeCloseTo(SWAY_BALL.floor, 5)
    const up = swayPose(0.25, 1).ball
    expect(up).toEqual({
      cy: SWAY_BALL.floor - SWAY_BALL.r - SWAY_BALL.rise,
      rx: SWAY_BALL.r,
      ry: SWAY_BALL.r,
      turn: 90,
    })
    expect(swayPose(0, 1).ball.rx).toBeGreaterThan(SWAY_BALL.r)
  })

  it('keeps whoever sways inside the square, the strap inside the top, at every weight', () => {
    for (const m of [1, 2.4]) {
      for (const pose of swayFilm(m)) {
        const shapes = [pose.neck, pose.torso, pose.strap, pose.patch, pose.folds, pose.armL, pose.armR]
        const drawn = [...shapes, pose.pants, pose.shoes, pose.soles, pose.cuffs, pose.band, pose.seams].flatMap(pairs)
        for (const [x, y] of drawn) {
          expect(x).toBeGreaterThan(60)
          expect(x).toBeLessThan(MARK_VIEW - 60)
          expect(y).toBeGreaterThan(60)
          expect(y).toBeLessThan(MARK_VIEW - 60)
        }
        // The Y is nine corners, none of them thrown far off by lines that barely cross.
        const strap = pairs(pose.strap)
        const torso = pairs(pose.torso)
        expect(strap).toHaveLength(9)
        const xs = torso.map((q) => q[0])
        const ys = torso.map((q) => q[1])
        for (const [x, y] of strap) {
          expect(x).toBeGreaterThan(Math.min(...xs) - 30)
          expect(x).toBeLessThan(Math.max(...xs) + 30)
          expect(y).toBeGreaterThan(Math.min(...ys) - 30)
          expect(y).toBeLessThan(Math.max(...ys) + 30)
        }
        expect(pose.ball.cy - pose.ball.ry).toBeGreaterThan(0)
        for (const hand of [pose.handL, pose.handR]) expect(hand.cx - SWAY_WIDTHS.hand).toBeGreaterThan(60)
      }
    }
    // What is written on the grid is set in the square.
    for (const d of [SWAY_HAIR, SWAY_HAIR_STRANDS]) {
      for (const [x, y] of pairs(d)) {
        expect(x).toBeGreaterThan(60)
        expect(x).toBeLessThan(MARK_VIEW - 60)
        expect(y).toBeGreaterThan(0)
        expect(y).toBeLessThan(MARK_VIEW)
      }
    }
    expect(SWAY_BALL.cx + SWAY_BALL.r * 1.06).toBeLessThan(MARK_VIEW)
    // On a dark ground the top is light and its straps dark, as the ground.
    expect(SWAY_INK.dark.top).not.toEqual(SWAY_INK.light.top)
    expect(SWAY_INK.dark.strap).not.toBe(SWAY_INK.light.strap)
    expect(SWAY_INK.dark.ball).toEqual(SWAY_INK.light.ball)
  })

  it('skips only fine-detail paths when fine=false while preserving core geometry and defaults', () => {
    for (const m of [1, 2.4]) {
      expect(swayRest(m)).toEqual(swayRest(m, true))
      expect(swayRest(m, false)).toEqual(swayFrame(0, 0, 0, m, 0, 0, false))
      for (const p of [0, 0.125, 0.25, 0.5, 0.75]) {
        const full = swayPose(p, m)
        expect(full).toEqual(swayPose(p, m, true))
        const coarse = swayPose(p, m, false)
        // Fine-only paths are non-empty by default and skipped when fine=false.
        for (const k of ['patch', 'folds', 'soles', 'cuffs', 'band', 'seams'] as const) {
          expect(full[k].length).toBeGreaterThan(0)
          expect(coarse[k]).toBe('')
        }
        // Core geometry, transforms and button coordinates stay identical.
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
