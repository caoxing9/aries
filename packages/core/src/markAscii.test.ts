import { describe, expect, it } from 'vitest'
import { DANCE_FRAMES, SWAY_TIMING } from './mark'
import {
  ASCII_CODE,
  ASCII_FRAME,
  ASCII_GRID,
  type AsciiFrame,
  asciiBlocks,
  asciiDanceAt,
  asciiRest,
  asciiTick,
} from './markAscii'
import { MARK_VIEW } from './mark'

/** Where a part is in a frame: each cell of it, its row and column. */
const cells = (frame: AsciiFrame, part: string) =>
  frame.parts.flatMap((row, r) => row.flatMap((p, c) => (p === part ? [[r, c] as const] : [])))

describe('the suspenders typed out', () => {
  it('types every frame on the grid, its parts alongside and as runs', () => {
    for (let i = 0; i < DANCE_FRAMES; i++) {
      const frame = asciiDanceAt(i)
      expect(frame.text).toHaveLength(ASCII_GRID.rows)
      expect(frame.parts).toHaveLength(ASCII_GRID.rows)
      frame.text.forEach((line, r) => {
        expect(line).toHaveLength(ASCII_GRID.cols)
        expect(frame.parts[r]).toHaveLength(ASCII_GRID.cols)
        expect(frame.runs[r].map((run) => run.text).join('')).toBe(line)
        // A blank where nothing is, and only there.
        frame.parts[r].forEach((part, c) => expect(line[c] === ' ').toBe(part === ' '))
      })
    }
  })

  it('goes round: a frame typed once and kept, a step every frame of the GIF', () => {
    expect(asciiDanceAt(DANCE_FRAMES)).toBe(asciiDanceAt(0))
    expect(asciiDanceAt(-1)).toBe(asciiDanceAt(DANCE_FRAMES - 1))
    expect(asciiRest()).toBe(asciiRest())
    expect(ASCII_FRAME * DANCE_FRAMES).toBe(SWAY_TIMING.dance)
    expect(asciiTick(ASCII_FRAME * 3.5)).toBe(3)
    expect(asciiDanceAt(18).text).not.toEqual(asciiDanceAt(0).text)
  })

  it('is the figure: the hair over the top, the top written with its code, the Y on it, the ball by the feet', () => {
    const rest = asciiRest()
    const hair = cells(rest, 'hair')
    const top = cells(rest, 'top')
    expect(Math.max(...hair.map(([r]) => r))).toBeLessThan(Math.max(...top.map(([r]) => r)))
    expect(hair.some(([r, c]) => rest.text[r][c] === '@')).toBe(true)
    expect(top.some(([r, c]) => ASCII_CODE.includes(rest.text[r][c]) && /[a-z]/.test(rest.text[r][c]))).toBe(true)
    // The straps: going down to the middle from each side, then straight down.
    const strap = cells(rest, 'strap').map(([r, c]) => rest.text[r][c])
    for (const ch of ['\\', '/', '|']) expect(strap).toContain(ch)
    expect(cells(rest, 'ball').some(([r, c]) => rest.text[r][c] === 'O')).toBe(true)
    // The top's code goes on a step a frame.
    const at = (i: number) => cells(asciiDanceAt(i), 'top').map(([r, c]) => asciiDanceAt(i).text[r][c])
    expect(at(30).join('')).not.toBe(at(31).join(''))
  })

  it('dances: on one leg to begin with, both feet down wide, the strap hanging after the squat', () => {
    // The lowest shoes: on one leg only the left is down; standing wide, both are.
    const lowest = (frame: AsciiFrame) => {
      const shoes = cells(frame, 'shoe')
      const r = Math.max(...shoes.map(([row]) => row))
      return shoes.filter(([row]) => row === r).map(([, c]) => c)
    }
    const middle = ASCII_GRID.cols / 2
    expect(lowest(asciiDanceAt(0)).every((c) => c < middle)).toBe(true)
    const wide = lowest(asciiDanceAt(9))
    expect(wide.some((c) => c < middle)).toBe(true)
    expect(wide.some((c) => c > middle)).toBe(true)
    // Slipped off, the right strap hangs: what of the straps is right of the stem is lower down the back.
    const right = (frame: AsciiFrame) => {
      const strap = cells(frame, 'strap')
      const stem = Math.min(...strap.filter(([r]) => r === Math.max(...strap.map(([q]) => q))).map(([, c]) => c))
      const off = strap.filter(([, c]) => c > stem + 1).map(([r]) => r)
      return off.reduce((a, b) => a + b, 0) / off.length
    }
    expect(right(asciiDanceAt(33))).toBeGreaterThan(right(asciiRest()) + 1)
  })

  it('as blocks fills every cell of the figure and only those, a path a part, kept', () => {
    const w = MARK_VIEW / ASCII_GRID.cols
    const h = MARK_VIEW / ASCII_GRID.rows
    for (const frame of [asciiRest(), asciiDanceAt(0), asciiDanceAt(26)]) {
      const blocks = asciiBlocks(frame)
      expect(asciiBlocks(frame)).toBe(blocks)
      expect(new Set(blocks.map((b) => b.part)).size).toBe(blocks.length)
      for (const b of blocks) {
        let area = 0
        for (const m of b.d.matchAll(/h(-?[\d.]+)v(-?[\d.]+)/g)) area += Number(m[1]) * Number(m[2])
        expect(area / (w * h)).toBeCloseTo(cells(frame, b.part).length, 1)
      }
    }
  })
})
