import { describe, expect, it, vi } from 'vitest'
import { agentOf } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { formatElapsed, subscribeTick, workerActivitySummary } from './activity'

describe('orchestration activity helpers', () => {
  it('formats elapsed durations compactly', () => {
    expect(formatElapsed(0)).toBe('0s')
    expect(formatElapsed(14_200)).toBe('14s')
    expect(formatElapsed(75_000)).toBe('1m 15s')
    expect(formatElapsed(120_000)).toBe('2m')
    expect(formatElapsed(3_720_000)).toBe('1h 2m')
  })

  it('summarizes live running tool activity, pending approvals, and completed diffs', () => {
    const running = agentOf({
      id: 'w1',
      parentAgentId: 'p1',
      provider: 'codex',
      cwd: '/tmp/wt',
      status: 'running',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', isolation: 'worktree' },
    })!
    const items: Item[] = [
      {
        kind: 'tool',
        callId: 't1',
        name: 'Bash',
        detailType: 'shell',
        summary: 'Running npm test -- src/cache.test.ts',
        status: 'running',
        detail: {},
      },
    ]
    expect(workerActivitySummary(running, items)).toBe('Running npm test -- src/cache.test.ts')

    const waiting = agentOf({
      id: 'w2',
      parentAgentId: 'p1',
      provider: 'claude',
      cwd: '/tmp/wt',
      status: 'running',
      pendingPermissions: [{ id: 'perm-1', kind: 'tool', name: 'Bash', actions: [] }],
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', isolation: 'worktree' },
    })!
    expect(workerActivitySummary(waiting)).toContain('Run command')

    const done = agentOf({
      id: 'w3',
      parentAgentId: 'p1',
      provider: 'codex',
      cwd: '/tmp/wt',
      status: 'idle',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        diffStat: { additions: 24, deletions: 3, files: ['src/cache.ts'] },
      },
    })!
    expect(workerActivitySummary(done)).toContain('+24 −3')
  })

  it('pauses subscribeTick when document is hidden and immediately fires on visibility return', () => {
    vi.useFakeTimers()
    const listeners = new Set<() => void>()
    let hidden = false
    const prevDoc = globalThis.document
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        get hidden() {
          return hidden
        },
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      },
    })
    const onTick = vi.fn()
    const unsub = subscribeTick(onTick)
    try {
      vi.advanceTimersByTime(3000)
      expect(onTick).toHaveBeenCalledTimes(3)

      hidden = true
      for (const fn of listeners) fn()
      vi.advanceTimersByTime(10_000)
      expect(onTick).toHaveBeenCalledTimes(3)

      hidden = false
      for (const fn of listeners) fn()
      expect(onTick).toHaveBeenCalledTimes(4)
      vi.advanceTimersByTime(2000)
      expect(onTick).toHaveBeenCalledTimes(6)
    } finally {
      unsub()
      vi.useRealTimers()
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
    }
  })
})
