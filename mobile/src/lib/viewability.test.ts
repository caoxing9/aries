import { describe, expect, it, vi } from 'vitest'

vi.mock('@/components/WorkingMark', () => ({
  MarkVisibility: 'MarkVisibility',
}))

const { createViewabilityTracker } = await import('./viewability')

describe('createViewabilityTracker', () => {
  it('defaults to visible before the first update and tracks visibility changes', () => {
    const tracker = createViewabilityTracker()
    const aCb = vi.fn()
    const bCb = vi.fn()
    const unsubA = tracker.subscribe('a', aCb)
    const unsubB = tracker.subscribe('b', bCb)

    expect(tracker.isVisible('a')).toBe(true)
    expect(tracker.isVisible('b')).toBe(true)

    tracker.update(['a'])
    expect(tracker.isVisible('a')).toBe(true)
    expect(tracker.isVisible('b')).toBe(false)
    expect(aCb).toHaveBeenCalledTimes(0)
    expect(bCb).toHaveBeenCalledTimes(1)

    unsubA()
    unsubB()
  })

  it('resets visibility to null and wakes previously hidden subscribers without needing a scroll', () => {
    const tracker = createViewabilityTracker()
    const aCb = vi.fn()
    const bCb = vi.fn()
    tracker.subscribe('a', aCb)
    tracker.subscribe('b', bCb)

    tracker.update(['a'])
    expect(tracker.isVisible('b')).toBe(false)
    expect(tracker.isVisible('c')).toBe(false)
    expect(bCb).toHaveBeenCalledTimes(1)

    tracker.reset()
    expect(tracker.isVisible('a')).toBe(true)
    expect(tracker.isVisible('b')).toBe(true)
    expect(tracker.isVisible('c')).toBe(true)
    expect(aCb).toHaveBeenCalledTimes(0)
    expect(bCb).toHaveBeenCalledTimes(2)

    tracker.reset()
    expect(bCb).toHaveBeenCalledTimes(2)
  })
})
