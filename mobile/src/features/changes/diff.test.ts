import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clampDiffLine,
  clampDiffWidth,
  expandTabs,
  MAX_DIFF_LINE_CHARS,
  MAX_DIFF_WIDTH,
  unifiedRows,
  type DiffFile,
} from './diff'

let eventHandler: ((type: string, payload: Record<string, unknown>) => void) | null = null
const fakeClient = {
  state: { status: 'open' as const },
  onEvent: (fn: (type: string, payload: Record<string, unknown>) => void) => {
    eventHandler = fn
    return () => {
      eventHandler = null
    }
  },
  onState: () => () => {},
  request: async () => ({ files: [] }),
}

vi.mock('@/lib/app', () => ({
  session: () => ({ client: fakeClient }),
  useActive: () => null,
}))

const { MAX_CHANGES_ENTRIES, clearChangesCache, reloadChanges, useChanges } = await import('./store')

beforeEach(() => {
  clearChangesCache()
})

describe('diff row width clamping and tab expansion', () => {
  it('clamps extreme line widths to MAX_DIFF_WIDTH while preserving long code and CJK lines', () => {
    expect(MAX_DIFF_LINE_CHARS).toBe(2000)
    expect(MAX_DIFF_WIDTH).toBe(7200)
    expect(clampDiffWidth(14570, 390)).toBe(MAX_DIFF_WIDTH)
    expect(clampDiffWidth(300, 390)).toBe(390)
    expect(clampDiffWidth(1200, 390)).toBe(1200)
    expect(clampDiffWidth(5000, 390)).toBe(5000)
    expect(clampDiffWidth(2600, 2800)).toBe(2800)
    const cjk = '中'.repeat(600)
    expect(clampDiffLine(cjk)).toBe(cjk)
  })

  it('pre-expands tabs and truncates excessively long lines inside unifiedRows', () => {
    expect(expandTabs('\tconst x = 1')).toBe('    const x = 1')
    const huge = 'a'.repeat(MAX_DIFF_LINE_CHARS + 500)
    const clamped = clampDiffLine(huge)
    expect(clamped.length).toBe(MAX_DIFF_LINE_CHARS)
    expect(clamped.endsWith('…')).toBe(true)

    const file: DiffFile = {
      path: 'src/minified.js',
      isNew: false,
      isDeleted: false,
      status: 'modified',
      additions: 1,
      deletions: 0,
      hunks: [
        {
          oldStart: 1,
          oldCount: 0,
          newStart: 1,
          newCount: 1,
          lines: [{ kind: 'add', content: `\t${huge}` }],
        },
      ],
    }
    const rows = unifiedRows([file], true, { binary: 'Binary', tooLarge: 'Too large' })
    const lineRow = rows.find((r) => r.type === 'line')
    expect(lineRow?.type).toBe('line')
    if (lineRow?.type === 'line') {
      expect(lineRow.content.startsWith('    aaaa')).toBe(true)
      expect(lineRow.content.length).toBe(MAX_DIFF_LINE_CHARS)
      expect(lineRow.content.includes('\t')).toBe(false)
    }
  })
})

describe('useChanges LRU cap and host switch cleanup', () => {
  it('evicts least-recently-used workspaces beyond MAX_CHANGES_ENTRIES and clears on switch', () => {
    reloadChanges('/repo-0')
    for (let i = 0; i < MAX_CHANGES_ENTRIES + 4; i++) {
      eventHandler?.('checkout_diff_update', { cwd: `/repo-${i}`, files: [] })
    }
    const state = useChanges.getState()
    expect(Object.keys(state)).toHaveLength(MAX_CHANGES_ENTRIES)
    expect(state['/repo-0']).toBeUndefined()
    expect(state['/repo-3']).toBeUndefined()
    expect(state['/repo-4']).toBeDefined()
    expect(state[`/repo-${MAX_CHANGES_ENTRIES + 3}`]).toBeDefined()

    clearChangesCache()
    expect(Object.keys(useChanges.getState())).toHaveLength(0)
  })
})
