import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import {
  type Changes,
  type ChangesCoreState,
  createChangesStore,
  DEFAULT_MAX_CHANGES_ENTRIES,
  EMPTY_CHANGES,
  emptyChangesCore,
  pruneChangesMap,
  SUBSCRIBE_DIFF_TIMEOUT_MS,
} from './changesStore'
import type { ConnState } from './client'
import type { Workspace } from './model'
import { emptySession, type Session, type SessionState } from './session'

type Json = Record<string, unknown>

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

const diffPayload = (path: string): Json => ({
  files: [
    {
      path,
      isNew: false,
      isDeleted: false,
      additions: 1,
      deletions: 0,
      hunks: [
        {
          oldStart: 1,
          oldCount: 0,
          newStart: 1,
          newCount: 1,
          lines: [{ type: 'add', content: 'added' }],
        },
      ],
    },
  ],
  diffTooLarge: false,
})

function createMockSession(
  opts: {
    status?: 'open' | 'connecting' | 'closed'
    request?: (type: string, body?: Json, timeoutMs?: number) => Promise<Json>
    workspaces?: Record<string, Workspace>
    emitInitialState?: boolean
  } = {},
) {
  const sessionStore = createStore<SessionState>(() => ({
    ...emptySession(),
    workspaces: opts.workspaces ?? {},
  }))
  const eventListeners = new Set<(type: string, payload: Json) => void>()
  const stateListeners = new Set<(state: ConnState) => void>()
  const stateOf = (status: 'open' | 'connecting' | 'closed'): ConnState =>
    status === 'connecting'
      ? { status: 'connecting', attempt: 1 }
      : status === 'closed'
        ? { status: 'closed', error: 'down', retryInMs: 1000 }
        : { status: 'open', hostname: 'mac', version: '1.0.0' }

  const client = {
    state: stateOf(opts.status ?? 'open'),
    request: vi.fn(opts.request ?? (async () => ({ files: [] }))),
    onEvent: vi.fn((listener: (type: string, payload: Json) => void) => {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    }),
    onState: vi.fn((listener: (state: ConnState) => void) => {
      stateListeners.add(listener)
      if (opts.emitInitialState) listener(client.state)
      return () => {
        stateListeners.delete(listener)
      }
    }),
  }

  const session = {
    store: sessionStore,
    client,
  } as unknown as Session

  const emitEvent = (type: string, payload: Json) => {
    for (const listener of eventListeners) listener(type, payload)
  }

  const setConnStatus = (status: 'open' | 'connecting' | 'closed') => {
    client.state = stateOf(status)
    for (const listener of stateListeners) listener(client.state)
  }

  return {
    session,
    sessionStore,
    client,
    request: client.request,
    eventListeners,
    stateListeners,
    emitEvent,
    setConnStatus,
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  vi.useRealTimers()
})

describe('pruneChangesMap', () => {
  const mk = (): Changes => ({ loaded: true, files: [], tooLarge: false })

  it('prunes to cap while preserving active watched cwd', () => {
    const all: Record<string, Changes> = {
      '/w0': mk(),
      '/w1': mk(),
      '/w2': mk(),
      '/w3': mk(),
    }
    const pruned = pruneChangesMap(all, '/w0', 2)
    expect(Object.keys(pruned)).toEqual(['/w0', '/w3'])
  })

  it('returns the same reference when within capacity', () => {
    const all: Record<string, Changes> = { '/w0': mk(), '/w1': mk() }
    expect(pruneChangesMap(all, null, DEFAULT_MAX_CHANGES_ENTRIES)).toBe(all)
  })
})

describe('createChangesStore', () => {
  it('ref-counts watchChanges, ignores duplicate unmounts, and unsubscribes on final release', async () => {
    const mock = createMockSession({ request: async () => diffPayload('a.ts') })
    const ctrl = createChangesStore()
    ctrl.bindSession(mock.session)

    const stop1 = ctrl.watchChanges('/repo')
    const stop2 = ctrl.watchChanges('/repo')

    expect(ctrl.store.getState().watching).toBe('/repo')
    expect(mock.request).toHaveBeenCalledTimes(1)
    expect(mock.request).toHaveBeenCalledWith(
      'subscribe_checkout_diff_request',
      { cwd: '/repo', compare: { mode: 'uncommitted' } },
      SUBSCRIBE_DIFF_TIMEOUT_MS,
    )

    await flush()
    expect(ctrl.store.getState().changes['/repo']?.loaded).toBe(true)
    expect(ctrl.store.getState().changes['/repo']?.files.map((f) => f.path)).toEqual(['a.ts'])

    stop1()
    stop1()
    expect(ctrl.store.getState().watching).toBe('/repo')
    expect(mock.request).toHaveBeenCalledTimes(1)

    stop2()
    expect(ctrl.store.getState().watching).toBeNull()
    expect(mock.request).toHaveBeenLastCalledWith('unsubscribe_checkout_diff_request', { subscriptionId: '/repo' })
  })

  it('unsubscribes previous cwd when switching watched cwd and ignores stale unmount and response', async () => {
    let resolveA!: (value: Json) => void
    let resolveB!: (value: Json) => void
    const mock = createMockSession({
      request: (type, body) => {
        if (type === 'subscribe_checkout_diff_request' && body?.cwd === '/a') {
          return new Promise<Json>((resolve) => {
            resolveA = resolve
          })
        }
        if (type === 'subscribe_checkout_diff_request' && body?.cwd === '/b') {
          return new Promise<Json>((resolve) => {
            resolveB = resolve
          })
        }
        return Promise.resolve({})
      },
    })
    const ctrl = createChangesStore()
    ctrl.bindSession(mock.session)

    const stopA = ctrl.watchChanges('/a')
    const stopB = ctrl.watchChanges('/b')

    expect(ctrl.store.getState().watching).toBe('/b')
    expect(mock.request).toHaveBeenCalledWith('unsubscribe_checkout_diff_request', { subscriptionId: '/a' })

    stopA()
    expect(ctrl.store.getState().watching).toBe('/b')

    resolveA(diffPayload('stale-a.ts'))
    resolveB(diffPayload('fresh-b.ts'))
    await flush()

    expect(ctrl.store.getState().changes['/a']).toBeUndefined()
    expect(ctrl.store.getState().changes['/b']?.files.map((f) => f.path)).toEqual(['fresh-b.ts'])

    stopB()
    expect(ctrl.store.getState().watching).toBeNull()
  })

  it('evicts unwatched cwds after unwatchedEvictMs and cancels eviction on re-watch', async () => {
    vi.useFakeTimers()
    const mock = createMockSession({ request: async () => diffPayload('a.ts') })
    const ctrl = createChangesStore({ unwatchedEvictMs: 60_000 })
    ctrl.bindSession(mock.session)

    const stop1 = ctrl.watchChanges('/repo')
    await Promise.resolve()
    await Promise.resolve()
    expect(ctrl.store.getState().changes['/repo']?.loaded).toBe(true)

    stop1()
    vi.advanceTimersByTime(30_000)
    expect(ctrl.store.getState().changes['/repo']).toBeDefined()

    const stop2 = ctrl.watchChanges('/repo')
    vi.advanceTimersByTime(60_000)
    expect(ctrl.store.getState().changes['/repo']).toBeDefined()

    stop2()
    vi.advanceTimersByTime(59_999)
    expect(ctrl.store.getState().changes['/repo']).toBeDefined()

    vi.advanceTimersByTime(1)
    expect(ctrl.store.getState().changes['/repo']).toBeUndefined()
  })

  it('schedules eviction for previous cwd when switching watched cwd', async () => {
    vi.useFakeTimers()
    const mock = createMockSession({ request: async () => diffPayload('x.ts') })
    const ctrl = createChangesStore({ unwatchedEvictMs: 10_000 })
    ctrl.bindSession(mock.session)

    ctrl.watchChanges('/a')
    await Promise.resolve()
    await Promise.resolve()
    expect(ctrl.store.getState().changes['/a']).toBeDefined()

    const stopB = ctrl.watchChanges('/b')
    await Promise.resolve()
    await Promise.resolve()
    vi.advanceTimersByTime(10_000)

    expect(ctrl.store.getState().changes['/a']).toBeUndefined()
    expect(ctrl.store.getState().changes['/b']).toBeDefined()
    stopB()
  })

  it('enforces LRU maxEntries while protecting active watched cwd', () => {
    const mock = createMockSession()
    const ctrl = createChangesStore({ maxEntries: 12 })
    ctrl.bindSession(mock.session)

    const stop = ctrl.watchChanges('/repo-0')
    for (let i = 0; i < 16; i++) {
      mock.emitEvent('checkout_diff_update', { cwd: `/repo-${i}`, files: [] })
    }

    const changes = ctrl.store.getState().changes
    expect(Object.keys(changes)).toHaveLength(12)
    expect(changes['/repo-0']).toBeDefined()
    expect(changes['/repo-1']).toBeUndefined()
    expect(changes['/repo-4']).toBeUndefined()
    expect(changes['/repo-5']).toBeDefined()
    expect(changes['/repo-15']).toBeDefined()

    stop()
    ctrl.clearCache()
    expect(Object.keys(ctrl.store.getState().changes)).toHaveLength(0)
  })

  it('handles checkout_diff_update, calls onDiffUpdate, and ignores unrelated or empty-cwd events', () => {
    const onDiffUpdate = vi.fn()
    const mock = createMockSession()
    const ctrl = createChangesStore({ onDiffUpdate })
    ctrl.bindSession(mock.session)

    mock.emitEvent('other_event', { cwd: '/repo', files: [] })
    mock.emitEvent('checkout_diff_update', { cwd: '', files: [] })
    expect(onDiffUpdate).not.toHaveBeenCalled()
    expect(ctrl.store.getState().changes).toEqual({})

    mock.emitEvent('checkout_diff_update', { cwd: '/repo', ...diffPayload('updated.ts') })
    expect(onDiffUpdate).toHaveBeenCalledWith('/repo')
    expect(ctrl.store.getState().changes['/repo']?.files.map((f) => f.path)).toEqual(['updated.ts'])
  })

  it('resubscribes active watched cwd on reconnect transition to open without double-subscribing', () => {
    const mock = createMockSession({ status: 'connecting', emitInitialState: true })
    const ctrl = createChangesStore()
    ctrl.bindSession(mock.session)

    const stop = ctrl.watchChanges('/repo')
    expect(mock.request).not.toHaveBeenCalled()

    mock.setConnStatus('open')
    expect(mock.request).toHaveBeenCalledTimes(1)

    mock.setConnStatus('open')
    expect(mock.request).toHaveBeenCalledTimes(1)

    mock.setConnStatus('closed')
    mock.setConnStatus('open')
    expect(mock.request).toHaveBeenCalledTimes(2)

    stop()
  })

  it('records subscribe errors, reloads with loaded false, and refreshes watched cwd in place', async () => {
    let fail = true
    const mock = createMockSession({
      request: async () => {
        if (fail) throw new Error('git failed')
        return diffPayload('ok.ts')
      },
    })
    const ctrl = createChangesStore()
    ctrl.bindSession(mock.session)

    const stop = ctrl.watchChanges('/repo')
    await flush()
    expect(ctrl.store.getState().changes['/repo']).toEqual({
      ...EMPTY_CHANGES,
      loaded: true,
      error: 'git failed',
    })

    fail = false
    ctrl.reloadChanges('/repo')
    expect(ctrl.store.getState().changes['/repo']?.loaded).toBe(false)
    expect(ctrl.store.getState().changes['/repo']?.error).toBeUndefined()
    await flush()
    expect(ctrl.store.getState().changes['/repo']?.loaded).toBe(true)
    expect(ctrl.store.getState().changes['/repo']?.files.map((f) => f.path)).toEqual(['ok.ts'])

    const callsBefore = mock.request.mock.calls.length
    ctrl.refreshChanges('/other')
    expect(mock.request).toHaveBeenCalledTimes(callsBefore)

    ctrl.refreshChanges('/repo')
    expect(ctrl.store.getState().changes['/repo']?.loaded).toBe(true)
    expect(mock.request).toHaveBeenCalledTimes(callsBefore + 1)

    stop()
  })

  it('drops in-flight subscribe responses across clearCache generation bumps and cancels eviction timers', async () => {
    vi.useFakeTimers()
    let resolveFirst!: (value: Json) => void
    let resolveSecond!: (value: Json) => void
    let count = 0
    const mock = createMockSession({
      request: () =>
        new Promise<Json>((resolve) => {
          count += 1
          if (count === 1) resolveFirst = resolve
          else resolveSecond = resolve
        }),
    })
    const ctrl = createChangesStore({ unwatchedEvictMs: 5_000 })
    ctrl.bindSession(mock.session)

    const stop1 = ctrl.watchChanges('/repo')
    ctrl.clearCache()
    expect(ctrl.store.getState()).toEqual(emptyChangesCore())

    const stop2 = ctrl.watchChanges('/repo')
    resolveFirst(diffPayload('old-host.ts'))
    await Promise.resolve()
    await Promise.resolve()
    expect(ctrl.store.getState().changes['/repo']).toBeUndefined()

    stop1()
    expect(ctrl.store.getState().watching).toBe('/repo')

    resolveSecond(diffPayload('new-host.ts'))
    await Promise.resolve()
    await Promise.resolve()
    expect(ctrl.store.getState().changes['/repo']?.files.map((f) => f.path)).toEqual(['new-host.ts'])

    stop2()
    ctrl.clearCache()
    vi.advanceTimersByTime(10_000)
    expect(ctrl.store.getState()).toEqual(emptyChangesCore())
  })

  it('prunes removed workspace directories while protecting shared directories and active watched cwd', () => {
    vi.useFakeTimers()
    const onWorkspacesRemoved = vi.fn()
    const mock = createMockSession({
      workspaces: {
        w1: mkWorkspace('w1', '/gone'),
        w2: mkWorkspace('w2', '/shared'),
        w3: mkWorkspace('w3', '/shared'),
        w4: mkWorkspace('w4', '/watched'),
      },
    })
    const ctrl = createChangesStore({ unwatchedEvictMs: 60_000, onWorkspacesRemoved })
    ctrl.bindSession(mock.session)

    const stopWatched = ctrl.watchChanges('/watched')
    mock.emitEvent('checkout_diff_update', { cwd: '/gone', ...diffPayload('g.ts') })
    mock.emitEvent('checkout_diff_update', { cwd: '/shared', ...diffPayload('s.ts') })
    mock.emitEvent('checkout_diff_update', { cwd: '/watched', ...diffPayload('w.ts') })

    mock.sessionStore.setState({
      workspaces: {
        w3: mkWorkspace('w3', '/shared'),
      },
    })

    expect(ctrl.store.getState().changes['/gone']).toBeUndefined()
    expect(ctrl.store.getState().changes['/shared']).toBeDefined()
    expect(ctrl.store.getState().changes['/watched']).toBeDefined()
    expect(onWorkspacesRemoved).toHaveBeenCalledTimes(1)
    expect([...onWorkspacesRemoved.mock.calls[0][0]]).toEqual(['/gone'])

    stopWatched()
  })

  it('embeds cleanly in an external Zustand store adapter and unbinds cleanly on bindSession(null)', () => {
    interface HostState extends ChangesCoreState {
      extra: string
    }
    const hostStore = createStore<HostState>(() => ({
      ...emptyChangesCore(),
      extra: 'kept',
    }))
    const mock = createMockSession()
    const ctrl = createChangesStore({ store: hostStore })
    ctrl.bindSession(mock.session)

    expect(ctrl.getSession()).toBe(mock.session)
    mock.emitEvent('checkout_diff_update', { cwd: '/repo', ...diffPayload('embedded.ts') })
    expect(hostStore.getState().extra).toBe('kept')
    expect(hostStore.getState().changes['/repo']?.files.map((f) => f.path)).toEqual(['embedded.ts'])

    ctrl.evictChanges('/missing')
    expect(hostStore.getState().changes['/repo']).toBeDefined()
    ctrl.evictChanges('/repo')
    expect(hostStore.getState().changes['/repo']).toBeUndefined()

    ctrl.bindSession(null)
    expect(ctrl.getSession()).toBeNull()
    expect(mock.eventListeners.size).toBe(0)
    expect(mock.stateListeners.size).toBe(0)
  })

  it('unsubscribes active checkout diff on the previous session when bindSession switches hosts', () => {
    const mock1 = createMockSession()
    const mock2 = createMockSession()
    const ctrl = createChangesStore()
    ctrl.bindSession(mock1.session)

    const stop = ctrl.watchChanges('/repo-a')
    expect(mock1.request).toHaveBeenCalledWith(
      'subscribe_checkout_diff_request',
      { cwd: '/repo-a', compare: { mode: 'uncommitted' } },
      120_000,
    )

    ctrl.bindSession(mock2.session)
    expect(mock1.request).toHaveBeenCalledWith('unsubscribe_checkout_diff_request', { subscriptionId: '/repo-a' })
    expect(ctrl.store.getState().watching).toBeNull()

    stop()
    expect(mock2.request).not.toHaveBeenCalled()
  })
})
