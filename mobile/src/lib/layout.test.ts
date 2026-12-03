import { describe, expect, it } from 'vitest'
import { deriveLayout, deviceType, readingPadding, type LayoutMetrics } from './layout'

const metrics = (over: Partial<LayoutMetrics> = {}): LayoutMetrics => ({
  width: 390,
  height: 844,
  hasHinge: false,
  horizontalSizeClass: 'compact',
  verticalBarEdge: 'none',
  safeArea: { top: 47, bottom: 34, left: 0, right: 0 },
  reservedRegions: [],
  ...over,
})

describe('deviceType', () => {
  it('reads a Duo as a phone until it reports its hinge', () => {
    expect(deviceType(false, null)).toBe('phone')
    expect(deviceType(false, metrics({ hasHinge: true }))).toBe('duo-folded')
    expect(deviceType(false, metrics({ hasHinge: true, horizontalSizeClass: 'regular' }))).toBe('duo-unfolded')
    expect(deviceType(true, null)).toBe('pad')
  })
})

describe('deriveLayout', () => {
  it('keeps a phone, and a folded Duo, to one column', () => {
    expect(deriveLayout({ width: 390, height: 844, isPad: false, metrics: metrics() }).mode).toBe('phone')
    const folded = metrics({ hasHinge: true })
    expect(deriveLayout({ width: 390, height: 844, isPad: false, metrics: folded }).mode).toBe('phone')
  })

  it('splits an iPad wide enough, by its width alone', () => {
    const l = deriveLayout({ width: 834, height: 1194, isPad: true, metrics: null })
    expect(l).toEqual({ mode: 'split', sidebarWidth: 280, gap: 0, atFold: false, minWidth: 240, maxWidth: 420 })
    expect(deriveLayout({ width: 1194, height: 834, isPad: true, metrics: null }).sidebarWidth).toBe(380)
    // Slide Over, a third of Split View: a phone's.
    expect(deriveLayout({ width: 320, height: 1194, isPad: true, metrics: null }).mode).toBe('phone')
    expect(deriveLayout({ width: 507, height: 834, isPad: true, metrics: null }).mode).toBe('phone')
  })

  it('ends the sidebar at a Duo fold and keeps the fold empty', () => {
    const m = metrics({
      width: 951,
      height: 700,
      hasHinge: true,
      horizontalSizeClass: 'regular',
      verticalBarEdge: 'left',
      safeArea: { top: 0, bottom: 20, left: 40, right: 0 },
      reservedRegions: [{ kind: 'division', x: 470, y: 0, width: 12, height: 700 }],
    })
    expect(deriveLayout({ width: 951, height: 700, isPad: false, metrics: m })).toEqual({
      mode: 'split',
      sidebarWidth: 430,
      gap: 12,
      atFold: true,
      minWidth: 430,
      maxWidth: 430,
    })
  })

  it('floats the sidebar over an unfolded Duo held upright', () => {
    const m = metrics({ width: 760, height: 900, hasHinge: true, horizontalSizeClass: 'regular' })
    expect(deriveLayout({ width: 760, height: 900, isPad: false, metrics: m }).mode).toBe('overlay')
  })

  it('ignores a fold too near an edge to leave either side its room', () => {
    const m = metrics({
      width: 951,
      height: 700,
      hasHinge: true,
      horizontalSizeClass: 'regular',
      reservedRegions: [{ kind: 'division', x: 200, y: 0, width: 12, height: 700 }],
    })
    const l = deriveLayout({ width: 951, height: 700, isPad: false, metrics: m })
    expect(l.atFold).toBe(false)
    expect(l.sidebarWidth).toBe(304)
  })

  it('ignores the regions of a report for another window size (mid-turn)', () => {
    const m = metrics({
      width: 700,
      height: 951,
      hasHinge: true,
      horizontalSizeClass: 'regular',
      reservedRegions: [{ kind: 'division', x: 470, y: 0, width: 12, height: 700 }],
    })
    expect(deriveLayout({ width: 951, height: 700, isPad: false, metrics: m }).atFold).toBe(false)
  })
})

describe('a dragged sidebar', () => {
  it('keeps the width last dragged, within what the window allows', () => {
    const at = (preferredWidth: number | null, width = 1194) =>
      deriveLayout({ width, height: 834, isPad: true, metrics: null, preferredWidth }).sidebarWidth
    expect(at(null)).toBe(380)
    expect(at(300)).toBe(300)
    expect(at(100)).toBe(240)
    expect(at(900)).toBe(420)
    // A narrower window keeps the conversation its least.
    expect(at(420, 700)).toBe(380)
  })

  it('cannot be dragged off a fold', () => {
    const m = metrics({
      width: 951,
      height: 700,
      hasHinge: true,
      horizontalSizeClass: 'regular',
      reservedRegions: [{ kind: 'division', x: 470, y: 0, width: 12, height: 700 }],
    })
    const l = deriveLayout({ width: 951, height: 700, isPad: false, metrics: m, preferredWidth: 260 })
    expect([l.sidebarWidth, l.minWidth, l.maxWidth]).toEqual([470, 470, 470])
  })
})

describe('readingPadding', () => {
  it('centres a reading width in a wide column, never under the least', () => {
    expect(readingPadding(390, 16)).toBe(16)
    expect(readingPadding(1000, 16)).toBe(120)
  })
})
