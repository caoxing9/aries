import { describe, expect, it } from 'vitest'
import {
  dismissSummaryOutsideState,
  initialSummaryState,
  resizeSummaryPane,
  SUMMARY_PIN_HIDE_BELOW,
  SUMMARY_PIN_SHOW_AT,
  summaryDisplayMode,
  toggleSummaryState,
} from './summaryLayout'

describe('floating Summary adaptive layout state machine', () => {
  it('toggles pinned persistently when pane is wide and ignores outside clicks', () => {
    let s = initialSummaryState(1200)
    expect(s.canPin).toBe(true)
    expect(summaryDisplayMode(s)).toBe('hidden')

    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('pinned')

    const afterOutside = dismissSummaryOutsideState(s)
    expect(afterOutside).toBe(s)
    expect(summaryDisplayMode(afterOutside)).toBe('pinned')

    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('hidden')
    expect(s.pinned).toBe(false)
  })

  it('auto-hides pinned card when pane narrows and auto-restores with hysteresis when widened', () => {
    let s = toggleSummaryState(initialSummaryState(1200))
    expect(summaryDisplayMode(s)).toBe('pinned')

    s = resizeSummaryPane(s, SUMMARY_PIN_HIDE_BELOW)
    expect(summaryDisplayMode(s)).toBe('pinned')

    s = resizeSummaryPane(s, SUMMARY_PIN_HIDE_BELOW - 1)
    expect(s.canPin).toBe(false)
    expect(s.pinned).toBe(true)
    expect(summaryDisplayMode(s)).toBe('hidden')

    s = resizeSummaryPane(s, SUMMARY_PIN_SHOW_AT - 1)
    expect(s.canPin).toBe(false)
    expect(summaryDisplayMode(s)).toBe('hidden')

    s = resizeSummaryPane(s, SUMMARY_PIN_SHOW_AT)
    expect(s.canPin).toBe(true)
    expect(summaryDisplayMode(s)).toBe('pinned')
  })

  it('opens temporary overlay when narrow; outside click preserves pinned intent while trigger clears it', () => {
    let s = toggleSummaryState(initialSummaryState(1200))
    s = resizeSummaryPane(s, 720)
    expect(summaryDisplayMode(s)).toBe('hidden')
    expect(s.pinned).toBe(true)

    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('overlay')

    s = dismissSummaryOutsideState(s)
    expect(summaryDisplayMode(s)).toBe('hidden')
    expect(s.pinned).toBe(true)

    const restored = resizeSummaryPane(s, 1100)
    expect(summaryDisplayMode(restored)).toBe('pinned')

    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('overlay')
    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('hidden')
    expect(s.pinned).toBe(false)

    const widened = resizeSummaryPane(s, 1100)
    expect(summaryDisplayMode(widened)).toBe('hidden')
  })

  it('promotes an actively open temporary overlay into pinned mode when room returns', () => {
    let s = initialSummaryState(700)
    expect(s.canPin).toBe(false)
    expect(summaryDisplayMode(s)).toBe('hidden')

    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('overlay')
    expect(s.pinned).toBe(false)

    s = resizeSummaryPane(s, 1050)
    expect(summaryDisplayMode(s)).toBe('pinned')
    expect(s.pinned).toBe(true)
    expect(s.peek).toBe(false)
  })

  it('ignores non-positive pane measurements during mount/teardown', () => {
    const s = toggleSummaryState(initialSummaryState(1100))
    expect(resizeSummaryPane(s, 0)).toBe(s)
    expect(resizeSummaryPane(s, -20)).toBe(s)
  })
})
