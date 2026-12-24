import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/app', () => ({ useActive: {}, useSessions: {} }))
vi.mock('@/lib/hosts', () => ({ allShown: () => true, switchHost: () => {}, useHosts: {} }))

import type { Agent } from '@aries/core/model'
import type { Listed } from '@aries/core/sessions'
import { chatsOf } from './computers'

const agent = (id: string, updatedAt: string, more: Partial<Agent> = {}) =>
  ({ id, title: id, updatedAt, createdAt: updatedAt, pending: [], ...more }) as unknown as Agent
const listed = (...agents: Agent[]) =>
  ({
    lists: {
      projects: {},
      workspaces: {},
      sidebarGroups: [],
      agents: Object.fromEntries(agents.map((a) => [a.id, a])),
    },
  }) as unknown as Listed

describe('chatsOf', () => {
  const both = {
    book: listed(agent('garden', '2026-12-03'), agent('old', '2026-12-01', { archived: true })),
    mini: listed(agent('roses', '2026-12-04'), agent('hedge', '2026-12-02')),
  }
  const names = { book: 'MacBook', mini: 'Mac mini' }

  it('puts every computer’s in one list, the latest first', () => {
    expect(chatsOf(both, names, '').map((c) => c.key)).toEqual(['mini/roses', 'book/garden', 'mini/hedge'])
  })

  it('finds by title and by computer', () => {
    expect(chatsOf(both, names, 'gard').map((c) => c.key)).toEqual(['book/garden'])
    expect(chatsOf(both, names, 'MINI').map((c) => c.key)).toEqual(['mini/roses', 'mini/hedge'])
  })
})
