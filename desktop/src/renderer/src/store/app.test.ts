import { describe, expect, it } from 'vitest'
import type { Agent } from '@aries/core/model'
import { evictTimelines, type Timeline } from './app'

const mkTimeline = (): Timeline => ({ items: [], hasOlder: false, loading: false, loadingOlder: false })
const mkAgent = (id: string, status: Agent['status'] = 'idle'): Agent => ({
  id,
  workspaceId: 'w1',
  title: id,
  provider: 'claude',
  cwd: '/repo',
  modes: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  status,
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
})

describe('evictTimelines', () => {
  it('evicts oldest idle timelines beyond max while keeping protected and running timelines', () => {
    const timelines: Record<string, Timeline> = {}
    const agents: Record<string, Agent> = {}
    const order = new Set<string>()
    for (let i = 0; i < 35; i++) {
      const id = `a${i}`
      timelines[id] = mkTimeline()
      agents[id] = mkAgent(id, i === 1 ? 'running' : 'idle')
      order.add(id)
    }

    const result = evictTimelines(timelines, agents, order, new Set(['a0']), 30)
    expect(Object.keys(result)).toHaveLength(30)
    // Protected a0 and running a1 survive; oldest idle a2..a6 are evicted.
    expect('a0' in result).toBe(true)
    expect('a1' in result).toBe(true)
    expect('a2' in result).toBe(false)
    expect('a6' in result).toBe(false)
    expect('a7' in result).toBe(true)
    expect('a34' in result).toBe(true)
  })
})
