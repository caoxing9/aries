import { describe, expect, it } from 'vitest'
import { alertsBetween, notificationText, waitingCount } from './attention'
import type { Agent, Permission } from './model'

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  workspaceId: 'w1',
  title: 'Fix the tests',
  provider: 'claude',
  cwd: '/p',
  modes: [],
  createdAt: '',
  updatedAt: '',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
  ...over,
})

const permission = (over: Partial<Permission> = {}): Permission => ({
  id: 'p1',
  kind: 'tool',
  title: 'Bash',
  description: 'rm -rf build',
  actions: [],
  ...over,
})

describe('alertsBetween', () => {
  it('says nothing of agents seen for the first time', () => {
    expect(alertsBetween({}, { a1: agent({ status: 'running' }) })).toEqual([])
  })

  it('finds a turn that finished or failed', () => {
    const running = agent({ status: 'running' })
    expect(alertsBetween({ a1: running }, { a1: agent({ status: 'idle' }) })).toMatchObject([{ kind: 'finished' }])
    expect(alertsBetween({ a1: running }, { a1: agent({ status: 'error' }) })).toMatchObject([{ kind: 'failed' }])
    // Still running, or idle to idle: nothing.
    expect(alertsBetween({ a1: running }, { a1: agent({ status: 'running' }) })).toEqual([])
    expect(alertsBetween({ a1: agent() }, { a1: agent({ title: 'Renamed' }) })).toEqual([])
  })

  it('finds a new request, once', () => {
    const asked = agent({ status: 'running', pending: [permission()] })
    expect(alertsBetween({ a1: agent({ status: 'running' }) }, { a1: asked })).toMatchObject([
      { kind: 'needs-you', permission: { id: 'p1' } },
    ])
    expect(alertsBetween({ a1: asked }, { a1: { ...asked } })).toEqual([])
    // A second request while the first waits.
    const twice = agent({ status: 'running', pending: [permission(), permission({ id: 'p2', kind: 'question' })] })
    expect(alertsBetween({ a1: asked }, { a1: twice })).toMatchObject([{ kind: 'needs-you', permission: { id: 'p2' } }])
  })

  it('leaves sub-agents and archived agents to their parent', () => {
    const before = { a1: agent({ status: 'running', parentId: 'a0' }), a2: agent({ id: 'a2', status: 'running' }) }
    const after = {
      a1: agent({ status: 'idle', parentId: 'a0' }),
      a2: agent({ id: 'a2', status: 'idle', archived: true }),
    }
    expect(alertsBetween(before, after)).toEqual([])
  })
})

describe('notificationText', () => {
  it('words each kind', () => {
    const a = agent()
    expect(notificationText({ kind: 'finished', agent: a }, 'aries')).toEqual({
      title: 'Fix the tests',
      body: 'Finished · aries',
    })
    expect(notificationText({ kind: 'needs-you', agent: a, permission: permission({ kind: 'question' }) }).body).toBe(
      'Has a question for you',
    )
    expect(notificationText({ kind: 'needs-you', agent: a, permission: permission() }).body).toBe(
      'Needs your permission\nBash: rm -rf build',
    )
  })
})

describe('waitingCount', () => {
  it('counts the agents waiting for an answer', () => {
    expect(
      waitingCount({
        a1: agent({ pending: [permission()] }),
        a2: agent({ id: 'a2' }),
        a3: agent({ id: 'a3', pending: [permission()], archived: true }),
      }),
    ).toBe(1)
  })
})
