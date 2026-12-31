import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Upstream, Via } from './host'
import { type Attempt, firstUpstream } from './race'

function upstream(via: Via): Upstream {
  return { via, send() {}, onFrame() {}, close: vi.fn(), closed: new Promise(() => {}) }
}

const after = (ms: number, found: Upstream | null): Attempt =>
  vi.fn(() => new Promise<Upstream | null>((resolve) => setTimeout(() => resolve(found), ms)))

describe('the first path to answer', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('is the preferred one alone when it answers within its head start', async () => {
    const p2p = upstream('p2p')
    const relay = after(10, upstream('relay'))
    const found = firstUpstream([after(1000, p2p), relay], 2500)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await found).toBe(p2p)
    expect(relay).not.toHaveBeenCalled()
  })

  it('is the other one, without waiting out a preferred path that hangs; the late one is closed', async () => {
    const p2p = upstream('p2p')
    const relay = upstream('relay')
    const found = firstUpstream([after(8000, p2p), after(300, relay)], 2500)
    await vi.advanceTimersByTimeAsync(2800)
    expect(await found).toBe(relay)
    expect(p2p.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(6000)
    expect(p2p.close).toHaveBeenCalled()
    expect(relay.close).not.toHaveBeenCalled()
  })

  it('moves on at once when the preferred path fails', async () => {
    const relay = upstream('relay')
    const found = firstUpstream([after(100, null), after(300, relay)], 2500)
    await vi.advanceTimersByTimeAsync(400)
    expect(await found).toBe(relay)
  })

  it('is none once every path failed', async () => {
    const found = firstUpstream([after(5000, null), after(100, null)], 2500)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await found).toBeNull()
  })
})
