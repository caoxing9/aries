import { describe, expect, it } from 'vitest'
import type { Row } from '@aries/core/fold'
import type { Item } from '@aries/core/timeline'
import { areRowPropsEqual } from './Timeline'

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
