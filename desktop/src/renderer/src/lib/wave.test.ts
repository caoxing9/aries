import { afterEach, describe, expect, it, vi } from 'vitest'
import { ink, ride, rollIn, SEA_HEIGHT, seaDots, surface } from './wave'

const still = { x: 0, height: 0, time: 3, level: 1, shown: 1 }

describe('the wave', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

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

  it('skips animation immediately when data-motion is reduced or document is hidden', () => {
    const raf = vi.fn()
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) })
    vi.stubGlobal('requestAnimationFrame', raf)
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    vi.stubGlobal('document', {
      hidden: false,
      documentElement: { dataset: { motion: 'reduced' } },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })

    const done = vi.fn()
    const host = {
      clientWidth: 600,
      style: { setProperty: vi.fn(), removeProperty: vi.fn() },
    } as unknown as HTMLElement
    const row = { offsetLeft: 0, offsetWidth: 200, children: [], style: { opacity: '' } } as unknown as HTMLElement
    const canvas = { getContext: vi.fn(() => null) } as unknown as HTMLCanvasElement

    rollIn({ host, row, canvas }, 25, done)
    expect(done).toHaveBeenCalledTimes(1)
    expect(raf).not.toHaveBeenCalled()

    vi.stubGlobal('document', {
      hidden: true,
      documentElement: { dataset: {} },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    const doneHidden = vi.fn()
    rollIn({ host, row, canvas }, 25, doneHidden)
    expect(doneHidden).toHaveBeenCalledTimes(1)
    expect(raf).not.toHaveBeenCalled()
  })

  it('allocates canvas backing store once and uses clearRect without per-frame getComputedStyle', () => {
    const frames: FrameRequestCallback[] = []
    const getComputedStyleSpy = vi.fn(() => ({ color: '#111111' }))
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) })
    vi.stubGlobal('devicePixelRatio', 2)
    vi.stubGlobal('getComputedStyle', getComputedStyleSpy)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    vi.stubGlobal('document', {
      hidden: false,
      documentElement: { dataset: {} },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })

    let widthWrites = 0
    let heightWrites = 0
    let w = 0
    let h = 0
    const clearRect = vi.fn()
    const fillRect = vi.fn()
    const ctx = { clearRect, fillRect, fillStyle: '' }
    const canvas = {
      style: { width: '' },
      getContext: () => ctx,
      get width() {
        return w
      },
      set width(v: number) {
        widthWrites += 1
        w = v
      },
      get height() {
        return h
      },
      set height(v: number) {
        heightWrites += 1
        h = v
      },
    } as unknown as HTMLCanvasElement

    const word = { offsetLeft: 10, offsetWidth: 80, style: { transform: '' } }
    const host = {
      clientWidth: 640,
      style: { setProperty: vi.fn(), removeProperty: vi.fn() },
    } as unknown as HTMLElement
    const row = { offsetLeft: 18, offsetWidth: 200, children: [word], style: { opacity: '' } } as unknown as HTMLElement
    const done = vi.fn()

    const stop = rollIn({ host, row, canvas }, 25, done)
    const t0 = performance.now()
    frames.shift()?.(t0 + 60)
    frames.shift()?.(t0 + 120)
    frames.shift()?.(t0 + 180)

    expect(widthWrites).toBe(1)
    expect(heightWrites).toBe(1)
    expect(getComputedStyleSpy).toHaveBeenCalledTimes(1)
    expect(clearRect.mock.calls.length).toBeGreaterThanOrEqual(4)

    stop()
  })
})
