import { describe, expect, it } from 'vitest'
import type { Row } from '@aries/core/fold'
import type { Item } from '@aries/core/timeline'
import { areRowPropsEqual, createStickScheduler, shouldDetachStick } from './Timeline'

const userItem = (text: string): Item => ({ kind: 'user', text })
const assistantItem = (text: string): Item => ({ kind: 'assistant', text })

function baseProps(row: Row, items: Item[]) {
  return {
    row,
    items,
    agentId: 'a1',
    running: true,
    cwd: '/repo',
    readOnly: false,
    turnDuration: 'bottom-left' as const,
    inlineLive: false,
    isLast: false,
    turnLive: false,
  }
}

describe('Timeline areRowPropsEqual', () => {
  it('skips re-rendering historical item rows when streaming updates the tail', () => {
    const u0 = userItem('first')
    const a1 = assistantItem('settled answer')
    const u2 = userItem('second')
    const a3v1 = assistantItem('streaming')
    const a3v2 = assistantItem('streaming more tokens')
    const items1 = [u0, a1, u2, a3v1]
    const items2 = [u0, a1, u2, a3v2]

    const historicalRow: Row = { kind: 'item', index: 1, grouped: false, turnEnd: true }
    expect(areRowPropsEqual(baseProps(historicalRow, items1), baseProps(historicalRow, items2))).toBe(true)

    const streamingRow: Row = { kind: 'item', index: 3, grouped: false, turnEnd: true }
    expect(
      areRowPropsEqual(
        { ...baseProps(streamingRow, items1), isLast: true, turnLive: true },
        { ...baseProps(streamingRow, items2), isLast: true, turnLive: true },
      ),
    ).toBe(false)
  })

  it('re-renders inlineLive rows and when turnLive or running flips on the tail', () => {
    const u0 = userItem('hi')
    const a1 = assistantItem('hello')
    const items = [u0, a1]
    const row: Row = { kind: 'item', index: 1, grouped: false, turnEnd: true }

    expect(
      areRowPropsEqual(
        { ...baseProps(row, items), isLast: true, inlineLive: true },
        { ...baseProps(row, items), isLast: true, inlineLive: true },
      ),
    ).toBe(false)

    expect(
      areRowPropsEqual(
        { ...baseProps(row, items), isLast: true, running: true, turnLive: true },
        { ...baseProps(row, items), isLast: true, running: false, turnLive: false },
      ),
    ).toBe(false)
  })

  it('skips re-rendering made/artifacts/changes rows when their turn slice is unchanged', () => {
    const u0 = userItem('make a file')
    const a1 = assistantItem('done')
    const u2 = userItem('follow up')
    const a3v1 = assistantItem('working')
    const a3v2 = assistantItem('working...')
    const items1 = [u0, a1, u2, a3v1]
    const items2 = [u0, a1, u2, a3v2]

    for (const kind of ['made', 'artifacts', 'changes'] as const) {
      const row: Row = { kind, start: 0, end: 2, id: 't0' }
      expect(areRowPropsEqual(baseProps(row, items1), baseProps(row, items2))).toBe(true)
      const mutated = [u0, assistantItem('changed'), u2, a3v2]
      expect(areRowPropsEqual(baseProps(row, items1), baseProps(row, mutated))).toBe(false)
    }
  })
})

describe('Timeline createStickScheduler', () => {
  it('coalesces multiple streaming updates into a single frame and cancels cleanly', () => {
    const frames = new Map<number, () => void>()
    let nextId = 1
    let runs = 0
    const scheduler = createStickScheduler(
      (cb) => {
        const id = nextId++
        frames.set(id, cb)
        return id
      },
      (id) => {
        frames.delete(id)
      },
    )

    scheduler.schedule(() => {
      runs++
    })
    scheduler.schedule(() => {
      runs++
    })
    expect(frames.size).toBe(1)
    expect(scheduler.isPending()).toBe(true)

    const [first] = [...frames.values()]
    frames.clear()
    first()
    expect(runs).toBe(1)
    expect(scheduler.isPending()).toBe(false)

    scheduler.schedule(() => {
      runs++
    })
    expect(scheduler.isPending()).toBe(true)
    scheduler.cancel()
    expect(scheduler.isPending()).toBe(false)
    expect(frames.size).toBe(0)
    expect(runs).toBe(1)
  })

  it('keeps stick attached when a pending frame races a non-upward scroll event, but detaches on upward scroll', () => {
    expect(shouldDetachStick(120, true, 500, 500)).toBe(false)
    expect(shouldDetachStick(120, true, 520, 500)).toBe(false)
    expect(shouldDetachStick(120, true, 499, 500)).toBe(true)
    expect(shouldDetachStick(120, false, 500, 500)).toBe(true)
    expect(shouldDetachStick(10, true, 400, 500)).toBe(false)
  })
})
