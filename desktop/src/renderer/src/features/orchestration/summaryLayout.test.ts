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

    // Outside click does not dismiss a pinned card.
    const afterOutside = dismissSummaryOutsideState(s)
    expect(afterOutside).toBe(s)
    expect(summaryDisplayMode(afterOutside)).toBe('pinned')

    // Trigger click closes it.
    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('hidden')
    expect(s.pinned).toBe(false)
  })

  it('auto-hides pinned card when pane narrows and auto-restores with hysteresis when widened', () => {
    let s = toggleSummaryState(initialSummaryState(1200))
    expect(summaryDisplayMode(s)).toBe('pinned')

    // Still above hide threshold (inside hysteresis band): remains pinned.
    s = resizeSummaryPane(s, SUMMARY_PIN_HIDE_BELOW)
    expect(summaryDisplayMode(s)).toBe('pinned')

    // Drops below hide threshold (e.g. right Explorer opens): auto-hides while preserving pinned intent.
    s = resizeSummaryPane(s, SUMMARY_PIN_HIDE_BELOW - 1)
    expect(s.canPin).toBe(false)
    expect(s.pinned).toBe(true)
    expect(summaryDisplayMode(s)).toBe('hidden')

    // Dragging within the hysteresis band does not prematurely restore (prevents flicker).
    s = resizeSummaryPane(s, SUMMARY_PIN_SHOW_AT - 1)
    expect(s.canPin).toBe(false)
    expect(summaryDisplayMode(s)).toBe('hidden')

    // Pushing right pane narrower past show threshold auto-restores the pinned card.
    s = resizeSummaryPane(s, SUMMARY_PIN_SHOW_AT)
    expect(s.canPin).toBe(true)
    expect(summaryDisplayMode(s)).toBe('pinned')
  })

  it('opens temporary overlay when narrow; outside click preserves pinned intent while trigger clears it', () => {
    // Start pinned, then narrow so it auto-hides.
    let s = toggleSummaryState(initialSummaryState(1200))
    s = resizeSummaryPane(s, 720)
    expect(summaryDisplayMode(s)).toBe('hidden')
    expect(s.pinned).toBe(true)

    // Manually open temporary overlay while narrow.
    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('overlay')

    // Clicking outside closes the temporary overlay without erasing pinned intent.
    s = dismissSummaryOutsideState(s)
    expect(summaryDisplayMode(s)).toBe('hidden')
    expect(s.pinned).toBe(true)

    // Widening again still auto-restores because the user did not manually turn Summary off.
    const restored = resizeSummaryPane(s, 1100)
    expect(summaryDisplayMode(restored)).toBe('pinned')

    // Re-open overlay while narrow, then explicitly close via trigger button.
    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('overlay')
    s = toggleSummaryState(s)
    expect(summaryDisplayMode(s)).toBe('hidden')
    expect(s.pinned).toBe(false)

    // Now widening does NOT auto-reopen.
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

    // User pushes right pane narrower while viewing the overlay -> seamlessly promotes to pinned.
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
