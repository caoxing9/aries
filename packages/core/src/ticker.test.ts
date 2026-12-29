import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTicker, type TickerSource } from './ticker'

function createMockSource(initialActive = true) {
  let active = initialActive
  const listeners = new Set<(next: boolean) => void>()
  const subscribeActive = vi.fn((onChange: (next: boolean) => void) => {
    listeners.add(onChange)
    return () => {
      listeners.delete(onChange)
    }
  })
  const source: TickerSource = {
    isActive: () => active,
    subscribeActive,
  }
  const setActive = (next: boolean) => {
    active = next
    for (const fn of [...listeners]) fn(next)
  }
  return { source, subscribeActive, setActive, activeSubscriberCount: () => listeners.size }
}

describe('createTicker', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts lazily on first subscriber, shares one interval, and detaches when last subscriber leaves', () => {
    vi.useFakeTimers()
    const { source, subscribeActive, activeSubscriberCount } = createMockSource(true)
    const ticker = createTicker(source, 500)

    expect(subscribeActive).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    const cb1 = vi.fn()
    const cb2 = vi.fn()
    const unsub1 = ticker.subscribe(cb1)
    expect(subscribeActive).toHaveBeenCalledTimes(1)
    expect(activeSubscriberCount()).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    const unsub2 = ticker.subscribe(cb2)
    expect(subscribeActive).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(1500)
    expect(cb1).toHaveBeenCalledTimes(3)
    expect(cb2).toHaveBeenCalledTimes(3)

    unsub1()
    unsub1()
    expect(activeSubscriberCount()).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(500)
    expect(cb1).toHaveBeenCalledTimes(3)
    expect(cb2).toHaveBeenCalledTimes(4)

    unsub2()
    expect(activeSubscriberCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    const cb3 = vi.fn()
    const unsub3 = ticker.subscribe(cb3)
    expect(subscribeActive).toHaveBeenCalledTimes(2)
    expect(activeSubscriberCount()).toBe(1)
    vi.advanceTimersByTime(500)
    expect(cb3).toHaveBeenCalledTimes(1)
    unsub3()
    expect(activeSubscriberCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pauses while inactive and fires immediately plus resumes interval on active transition', () => {
    vi.useFakeTimers()
    const { source, setActive } = createMockSource(true)
    const ticker = createTicker(source)
    const cb = vi.fn()
    const unsub = ticker.subscribe(cb)

    vi.advanceTimersByTime(2000)
    expect(cb).toHaveBeenCalledTimes(2)

    setActive(false)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(5000)
    expect(cb).toHaveBeenCalledTimes(2)

    setActive(false)
    expect(cb).toHaveBeenCalledTimes(2)

    setActive(true)
    expect(cb).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(1)

    setActive(true)
    expect(cb).toHaveBeenCalledTimes(3)

    vi.advanceTimersByTime(1000)
    expect(cb).toHaveBeenCalledTimes(4)

    unsub()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not start interval while initially inactive and begins on activation', () => {
    vi.useFakeTimers()
    const { source, setActive, activeSubscriberCount } = createMockSource(false)
    const ticker = createTicker(source)
    const cb = vi.fn()
    const unsub = ticker.subscribe(cb)

    expect(activeSubscriberCount()).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(4000)
    expect(cb).not.toHaveBeenCalled()

    setActive(true)
    expect(cb).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(1000)
    expect(cb).toHaveBeenCalledTimes(2)

    unsub()
    expect(activeSubscriberCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('isolates throwing listeners so remaining listeners and future ticks continue unaffected', () => {
    vi.useFakeTimers()
    const { source, setActive } = createMockSource(false)
    const ticker = createTicker(source)
    const bad = vi.fn(() => {
      throw new Error('boom')
    })
    const good = vi.fn()

    const unsubBad = ticker.subscribe(bad)
    const unsubGood = ticker.subscribe(good)

    setActive(true)
    expect(bad).toHaveBeenCalledTimes(1)
    expect(good).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(1000)
    expect(bad).toHaveBeenCalledTimes(2)
    expect(good).toHaveBeenCalledTimes(2)

    unsubBad()
    unsubGood()
  })

  it('handles listeners unsubscribing themselves or peers and subscribing new listeners during a tick', () => {
    vi.useFakeTimers()
    const { source, setActive, activeSubscriberCount } = createMockSource(true)
    const ticker = createTicker(source)

    const addedDuringTick = vi.fn()
    const peer = vi.fn()
    const refs: { peer?: () => void; added?: () => void; self?: () => void } = {}

    const first = vi.fn(() => {
      refs.peer?.()
      refs.self?.()
      refs.added = ticker.subscribe(addedDuringTick)
    })

    refs.self = ticker.subscribe(first)
    refs.peer = ticker.subscribe(peer)

    vi.advanceTimersByTime(1000)
    expect(first).toHaveBeenCalledTimes(1)
    expect(peer).not.toHaveBeenCalled()
    expect(addedDuringTick).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1000)
    expect(addedDuringTick).toHaveBeenCalledTimes(1)
    refs.added?.()
    expect(activeSubscriberCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    setActive(false)
    const catchupRef: { off?: () => void } = {}
    const selfRemoving = vi.fn(() => {
      catchupRef.off?.()
    })
    catchupRef.off = ticker.subscribe(selfRemoving)
    setActive(true)
    expect(selfRemoving).toHaveBeenCalledTimes(1)
    expect(activeSubscriberCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores synchronous same-state notifications and stale callbacks after detach', () => {
    vi.useFakeTimers()
    const captured: { onChange?: (active: boolean) => void } = {}
    const offSpy = vi.fn()
    const source: TickerSource = {
      isActive: () => true,
      subscribeActive: (onChange) => {
        captured.onChange = onChange
        onChange(true)
        return offSpy
      },
    }
    const ticker = createTicker(source)
    const cb = vi.fn()
    const unsub = ticker.subscribe(cb)
    expect(cb).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)

    unsub()
    expect(offSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)

    captured.onChange?.(false)
    captured.onChange?.(true)
    expect(cb).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
