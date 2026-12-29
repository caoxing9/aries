import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { Workspace } from '@aries/core/model'
import { emptySession, type Session, type SessionState } from '@aries/core/session'

vi.mock('@/lib/app', () => ({
  useActive: () => null,
}))

const { MAX_CHANGES_ENTRIES, bindChangesSession, clearChangesCache, reloadChanges, useChanges } =
  await import('./store')

const mkWorkspace = (id: string, directory: string): Workspace => ({
  id,
  projectId: 'p1',
  projectName: 'proj',
  projectRoot: directory,
  name: id,
  directory,
  kind: 'git',
  status: 'ready',
  additions: 0,
  deletions: 0,
  activityAt: '2026-01-01T00:00:00Z',
  pinned: false,
  archiving: false,
  scripts: [],
})

function createMockSession(workspaces: Record<string, Workspace> = {}) {
  const store = createStore<SessionState>(() => ({
    ...emptySession(),
    workspaces,
  }))
  const request = vi.fn(async () => ({ files: [] }))
  const offEvent = vi.fn()
  const offState = vi.fn()
  const session = {
    store,
    client: {
      state: { status: 'open' as const, hostname: 'mac', version: '1.0.0' },
      request,
      onEvent: vi.fn(() => offEvent),
      onState: vi.fn(() => offState),
    },
  } as unknown as Session
  return { session, store, request, offEvent, offState }
}

beforeEach(() => {
  bindChangesSession(null)
})

describe('useChanges mobile adapter', () => {
  it('evicts least-recently-used workspaces beyond MAX_CHANGES_ENTRIES and clears on switch', () => {
    const mock = createMockSession()
    bindChangesSession(mock.session)

    for (let i = 0; i < MAX_CHANGES_ENTRIES + 4; i++) {
      reloadChanges(`/repo-${i}`)
    }

    const state = useChanges.getState()
    expect(Object.keys(state)).toHaveLength(MAX_CHANGES_ENTRIES)
    expect(state['/repo-0']).toBeUndefined()
    expect(state['/repo-3']).toBeUndefined()
    expect(state['/repo-4']).toBeDefined()
    expect(state[`/repo-${MAX_CHANGES_ENTRIES + 3}`]).toBeDefined()
    expect(mock.request).toHaveBeenCalledTimes(MAX_CHANGES_ENTRIES + 4)

    clearChangesCache()
    expect(Object.keys(useChanges.getState())).toHaveLength(0)

    reloadChanges('/repo-after')
    expect(useChanges.getState()['/repo-after']).toBeDefined()

    bindChangesSession(null)
    expect(Object.keys(useChanges.getState())).toHaveLength(0)
    expect(mock.offEvent).toHaveBeenCalledTimes(1)
    expect(mock.offState).toHaveBeenCalledTimes(1)
  })

  it('evicts cached changes when a bound session removes a workspace', () => {
    const mock = createMockSession({
      w1: mkWorkspace('w1', '/gone'),
      w2: mkWorkspace('w2', '/kept'),
    })
    bindChangesSession(mock.session)
    reloadChanges('/gone')
    reloadChanges('/kept')

    mock.store.setState({ workspaces: { w2: mkWorkspace('w2', '/kept') } })

    expect(useChanges.getState()['/gone']).toBeUndefined()
    expect(useChanges.getState()['/kept']).toBeDefined()
  })
})
