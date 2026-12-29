import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { ConnState, ServiceClient } from './client'
import {
  createGithubStore,
  createServiceGithubTransport,
  emptyGithubCore,
  GITHUB_ACT_TIMEOUT_MS,
  GITHUB_READ_TIMEOUT_MS,
  type GithubCoreState,
  type GithubTransport,
  pruneGithubData,
  translateGithubError,
} from './githubStore'
import {
  checksKey,
  diffKey,
  type GithubAnswer,
  githubOpKey,
  INBOX_MAX,
  INBOX_PAGE,
  type InboxFilters,
  type InboxItem,
  inboxItems,
  inboxKey,
  localRootOf,
  narrowed,
  NO_FILTERS,
  parseRepoKey,
  repoKey,
  shows,
  STATES,
  statesOf,
  unseen,
  viewKey,
} from './pr'

const mkItem = (over: Partial<InboxItem> = {}): InboxItem => ({
  repo: 'caoxing9/aries',
  number: 1,
  title: 'Ship unified GitHub store',
  url: 'https://github.com/caoxing9/aries/pull/1',
  draft: false,
  author: 'alice',
  updatedAt: '2026-12-20T12:00:00Z',
  createdAt: '2026-12-19T12:00:00Z',
  state: 'open',
  labels: [],
  reviewRequested: false,
  ...over,
})

afterEach(() => {
  vi.useRealTimers()
})

describe('pr filter, inbox, and key helpers', () => {
  it('evaluates NO_FILTERS, narrowed, and statesOf', () => {
    expect(narrowed(NO_FILTERS)).toBe(false)
    expect(narrowed({ ...NO_FILTERS, query: 'search-only' })).toBe(false)
    expect(narrowed({ ...NO_FILTERS, status: [true, false, false, false] })).toBe(true)
    expect(narrowed({ ...NO_FILTERS, hidden: ['a/b'] })).toBe(true)
    expect(narrowed({ ...NO_FILTERS, time: 'week' })).toBe(true)
    expect(narrowed({ ...NO_FILTERS, reviewOnly: true })).toBe(true)

    expect(statesOf(NO_FILTERS)).toEqual([...STATES])
    expect(statesOf({ ...NO_FILTERS, status: [true, false, false, false] })).toEqual(['open'])
    expect(statesOf({ ...NO_FILTERS, status: [false, true, false, false] })).toEqual(['open'])
    expect(statesOf({ ...NO_FILTERS, status: [true, true, false, false] })).toEqual(['open'])
    expect(statesOf({ ...NO_FILTERS, status: [false, true, true, false] })).toEqual(['open', 'merged'])
    expect(statesOf({ ...NO_FILTERS, status: [false, false, false, true] })).toEqual(['closed'])
  })

  it('filters inbox items with shows across status, hidden repos, reviewOnly, time, and query', () => {
    const now = Date.parse('2026-12-21T12:00:00Z')
    const openPr = mkItem({ number: 10, updatedAt: '2026-12-21T06:00:00Z', author: 'bob', reviewRequested: true })
    const draftPr = mkItem({ number: 11, draft: true, updatedAt: '2026-12-18T00:00:00Z' })
    const mergedPr = mkItem({
      repo: 'org/other',
      number: 12,
      state: 'merged',
      title: 'Fix parser',
      updatedAt: '2026-12-01T00:00:00Z',
    })
    const closedPr = mkItem({ number: 13, state: 'closed', updatedAt: '2026-10-01T00:00:00Z' })

    expect(shows(NO_FILTERS, openPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, status: [true, false, false, false] }, openPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, status: [true, false, false, false] }, draftPr, now)).toBe(false)
    expect(shows({ ...NO_FILTERS, status: [false, true, false, false] }, draftPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, status: [false, false, true, false] }, mergedPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, status: [false, false, false, true] }, closedPr, now)).toBe(true)

    expect(shows({ ...NO_FILTERS, hidden: ['ORG/OTHER'] }, mergedPr, now)).toBe(false)
    expect(shows({ ...NO_FILTERS, reviewOnly: true }, openPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, reviewOnly: true }, draftPr, now)).toBe(false)

    expect(shows({ ...NO_FILTERS, time: 'day' }, openPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, time: 'day' }, draftPr, now)).toBe(false)
    expect(shows({ ...NO_FILTERS, time: 'week' }, draftPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, time: 'week' }, mergedPr, now)).toBe(false)
    expect(shows({ ...NO_FILTERS, time: 'month' }, mergedPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, time: 'month' }, closedPr, now)).toBe(false)

    expect(shows({ ...NO_FILTERS, query: 'parser' }, mergedPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, query: '#10' }, openPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, query: 'BOB' }, openPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, query: 'org/other' }, mergedPr, now)).toBe(true)
    expect(shows({ ...NO_FILTERS, query: 'nomatch' }, openPr, now)).toBe(false)
  })

  it('merges, deduplicates, backfills state, and sorts inboxItems descending by updatedAt', () => {
    const data: Record<string, GithubAnswer> = {
      [inboxKey('open')]: {
        ok: true,
        value: {
          items: [
            { repo: 'a/b', number: 1, title: 'Old', updatedAt: '2026-12-01T00:00:00Z' },
            { repo: 'a/b', number: 2, title: 'New', updatedAt: '2026-12-05T00:00:00Z', state: 'open' },
          ],
          local: { 'a/b': '/work/b' },
        },
      },
      [inboxKey('merged')]: {
        ok: true,
        value: {
          items: [
            { repo: 'a/b', number: 2, title: 'Dup', updatedAt: '2026-12-06T00:00:00Z', state: 'merged' },
            { repo: 'c/d', number: 3, title: 'Mid', updatedAt: '2026-12-03T00:00:00Z' },
          ],
          local: {},
        },
      },
      [inboxKey('closed')]: { ok: false, error: 'failed' },
    }

    const items = inboxItems({ data })
    expect(items.map((i) => [i.repo, i.number, i.state])).toEqual([
      ['a/b', 2, 'open'],
      ['c/d', 3, 'merged'],
      ['a/b', 1, 'open'],
    ])

    const mergedOnly: InboxFilters = { ...NO_FILTERS, status: [false, false, true, false] }
    expect(inboxItems({ data, filters: mergedOnly }).map((i) => i.number)).toEqual([2, 3])
    expect(localRootOf(data, 'A/B')).toBe('/work/b')
    expect(localRootOf(data, 'missing/repo')).toBeUndefined()
  })

  it('computes unseen status from seen timestamps', () => {
    const item = mkItem({ repo: 'a/b', number: 5, updatedAt: '2026-12-20T10:00:00Z' })
    expect(unseen({}, item)).toBe(true)
    expect(unseen({ 'a/b#5': '2026-12-20T09:59:59Z' }, item)).toBe(true)
    expect(unseen({ 'a/b#5': '2026-12-20T10:00:00Z' }, item)).toBe(false)
    expect(unseen({ 'a/b#5': '2026-12-20T11:00:00Z' }, item)).toBe(false)
  })

  it('builds and parses unified cache keys via githubOpKey and helpers', () => {
    expect(inboxKey('open')).toBe('inbox:open')
    expect(repoKey('/Users/me/aries', 'open')).toBe('repo:/Users/me/aries#open')
    expect(repoKey('/Users/me/aries', 'open', true)).toBe('repo:/Users/me/aries#open:mine')
    expect(viewKey('a/b', 7)).toBe('view:a/b#7')
    expect(checksKey('a/b', 7)).toBe('checks:a/b#7')
    expect(diffKey('a/b', 7)).toBe('diff:a/b#7')

    expect(githubOpKey({ op: 'inbox', roots: [], state: 'merged', limit: 80 })).toBe('inbox:merged')
    expect(githubOpKey({ op: 'repo', root: '/r', state: 'open', limit: 80 })).toBe('repo:/r#open')
    expect(githubOpKey({ op: 'repo', root: '/r', state: 'open', limit: 80, mine: true })).toBe('repo:/r#open:mine')
    expect(githubOpKey({ op: 'view', repo: 'a/b', number: 9 })).toBe('view:a/b#9')
    expect(githubOpKey({ op: 'checks', repo: 'a/b', number: 9 })).toBe('checks:a/b#9')
    expect(githubOpKey({ op: 'diff', repo: 'a/b', number: 9 })).toBe('diff:a/b#9')
    expect(githubOpKey({ op: 'act', repo: 'a/b', number: 9, action: 'merge' })).toBe('view:a/b#9')
    expect(githubOpKey({ op: 'comment', repo: 'a/b', number: 9, body: 'lgtm' })).toBe('view:a/b#9')

    expect(parseRepoKey('repo:/Users/me/aries#open')).toEqual({
      root: '/Users/me/aries',
      state: 'open',
      mine: false,
    })
    expect(parseRepoKey('repo:C:\\work\\repo#closed:mine')).toEqual({
      root: 'C:\\work\\repo',
      state: 'closed',
      mine: true,
    })
    expect(parseRepoKey('inbox:open')).toBeNull()
    expect(parseRepoKey('repo:bad')).toBeNull()
  })
})

describe('createServiceGithubTransport', () => {
  it('returns ok payload on success and forwards op and default timeouts', async () => {
    const request = vi.fn(async () => ({ items: [1, 2], local: {} }))
    const transport = createServiceGithubTransport(() => ({ request }))

    const readOp = { op: 'view' as const, repo: 'a/b', number: 4 }
    const res = await transport(readOp, viewKey('a/b', 4))
    expect(res).toEqual({ ok: true, value: { items: [1, 2], local: {} } })
    expect(request).toHaveBeenCalledWith('github.run.request', readOp, GITHUB_READ_TIMEOUT_MS)

    const actOp = { op: 'act' as const, repo: 'a/b', number: 4, action: 'merge' as const }
    await transport(actOp, viewKey('a/b', 4))
    expect(request).toHaveBeenLastCalledWith('github.run.request', actOp, GITHUB_ACT_TIMEOUT_MS)
  })

  it('returns error on error payloads and rejected promises', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ error: 'gh auth required' })
      .mockRejectedValueOnce(new Error('network down'))
    const transport = createServiceGithubTransport(() => ({ request }))

    expect(await transport({ op: 'view', repo: 'a/b', number: 1 }, 'view:a/b#1')).toEqual({
      ok: false,
      error: 'gh auth required',
    })
    expect(await transport({ op: 'view', repo: 'a/b', number: 2 }, 'view:a/b#2')).toEqual({
      ok: false,
      error: 'network down',
    })
  })

  it('translates timeout errors, safety timer expiry, and unsupported RPC errors', async () => {
    vi.useFakeTimers()
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('github.run.request timed out'))
      .mockRejectedValueOnce(new Error('unsupported service request: github.run.request'))
      .mockImplementationOnce(() => new Promise(() => {}))
    const transport = createServiceGithubTransport(() => ({ request }))

    expect(await transport({ op: 'view', repo: 'a/b', number: 1 }, 'view:a/b#1')).toEqual({
      ok: false,
      error: 'GitHub did not answer',
    })
    expect(await transport({ op: 'view', repo: 'a/b', number: 2 }, 'view:a/b#2')).toEqual({
      ok: false,
      error: 'Update Aries on the computer to use GitHub pull requests',
    })

    const hanging = transport({ op: 'view', repo: 'a/b', number: 3 }, 'view:a/b#3', 10_000)
    vi.advanceTimersByTime(14_999)
    let resolved = false
    void hanging.then(() => {
      resolved = true
    })
    await Promise.resolve()
    expect(resolved).toBe(false)

    vi.advanceTimersByTime(1)
    expect(await hanging).toEqual({ ok: false, error: 'GitHub did not answer' })
    expect(translateGithubError('Timed Out')).toBe('GitHub did not answer')
  })

  it('returns disconnected error when client is null', async () => {
    const getServiceClient = (): ServiceClient | null => null
    const defaultTransport = createServiceGithubTransport(getServiceClient)
    expect(await defaultTransport({ op: 'view', repo: 'a/b', number: 1 }, 'view:a/b#1')).toEqual({
      ok: false,
      error: 'Not connected',
    })

    const customTransport = createServiceGithubTransport(() => null, {
      disconnectedError: 'GitHub through the computer is not available yet',
    })
    expect(await customTransport({ op: 'view', repo: 'a/b', number: 1 }, 'view:a/b#1')).toEqual({
      ok: false,
      error: 'GitHub through the computer is not available yet',
    })
  })
})

describe('createGithubStore', () => {
  it('prunes bucketed cache while protecting inbox and protectedKeys', async () => {
    const ok: GithubAnswer = { ok: true, value: { files: [] } }
    const data: Record<string, GithubAnswer> = { [inboxKey('open')]: ok }
    for (let i = 1; i <= 14; i++) data[diffKey('org/repo', i)] = ok
    const protectedKeys = new Set([diffKey('org/repo', 1)])
    const pruned = pruneGithubData(data, { kind: 'bucketed' }, protectedKeys)

    expect(inboxKey('open') in pruned).toBe(true)
    expect(diffKey('org/repo', 1) in pruned).toBe(true)
    expect(diffKey('org/repo', 2) in pruned).toBe(false)
    expect(diffKey('org/repo', 5) in pruned).toBe(false)
    expect(diffKey('org/repo', 6) in pruned).toBe(true)
    expect(diffKey('org/repo', 14) in pruned).toBe(true)

    const gh = createGithubStore({
      cachePolicy: { kind: 'bucketed', limits: { diff: 2 } },
      protectedKeys: () => new Set([diffKey('org/repo', 1)]),
      transport: async (op) => ({ ok: true, value: { op } }),
    })
    await gh.loadInbox('open', { roots: ['/r'] })
    await gh.loadDiff('org/repo', 1)
    await gh.loadDiff('org/repo', 2)
    await gh.loadDiff('org/repo', 3)

    const stored = gh.store.getState().data
    expect(inboxKey('open') in stored).toBe(true)
    expect(diffKey('org/repo', 1) in stored).toBe(true)
    expect(diffKey('org/repo', 2) in stored).toBe(false)
    expect(diffKey('org/repo', 3) in stored).toBe(true)
  })

  it('prunes LRU cache, cleans evicted limits, and preserves touched entries on loadDiff cache hit', async () => {
    const transport = vi.fn<GithubTransport>(async (op) => ({ ok: true, value: { op } }))
    const gh = createGithubStore({
      cachePolicy: { kind: 'lru', maxEntries: 3 },
      transport,
    })

    const repoA = repoKey('/a', 'open')
    await gh.loadMore(repoA, (limit) => ({ op: 'repo', root: '/a', state: 'open', limit, mine: false }))
    expect(gh.store.getState().limits[repoA]).toBe(INBOX_PAGE * 2)

    await gh.loadDiff('org/repo', 1)
    await gh.loadDiff('org/repo', 2)
    expect(Object.keys(gh.store.getState().data)).toEqual([repoA, diffKey('org/repo', 1), diffKey('org/repo', 2)])

    const callsBeforeHit = transport.mock.calls.length
    expect(await gh.loadDiff('org/repo', 1)).toBe(true)
    expect(transport.mock.calls.length).toBe(callsBeforeHit)
    expect(Object.keys(gh.store.getState().data)).toEqual([repoA, diffKey('org/repo', 2), diffKey('org/repo', 1)])

    await gh.loadDiff('org/repo', 3)
    const state = gh.store.getState()
    expect(Object.keys(state.data)).toEqual([diffKey('org/repo', 2), diffKey('org/repo', 1), diffKey('org/repo', 3)])
    expect(state.limits[repoA]).toBeUndefined()

    expect(await gh.loadDiff('org/repo', 1, true)).toBe(true)
    expect(transport.mock.calls.length).toBe(callsBeforeHit + 2)
  })

  it('caps loadMore limit at INBOX_MAX', async () => {
    const limitsSeen: number[] = []
    const gh = createGithubStore({
      transport: async (op) => {
        if (op.op === 'inbox') limitsSeen.push(op.limit)
        return { ok: true, value: { items: [], local: {} } }
      },
    })
    const key = inboxKey('open')
    gh.store.setState({ limits: { [key]: INBOX_MAX - 10 } })
    await gh.loadMore(key, (limit) => ({ op: 'inbox', roots: [], state: 'open', limit }))
    expect(limitsSeen).toEqual([INBOX_MAX])
    expect(gh.limitFor(key)).toBe(INBOX_MAX)
  })

  it('guards in-flight responses with generation on reset and gates inbox persistence', async () => {
    let resolvePending!: (answer: GithubAnswer) => void
    const saveInboxCache = vi.fn()
    const onClear = vi.fn()
    const gh = createGithubStore({
      transport: () =>
        new Promise<GithubAnswer>((resolve) => {
          resolvePending = resolve
        }),
      storage: { saveInboxCache },
      onClear,
    })

    const inFlight = gh.loadPullRequest('a/b', 10)
    expect(gh.store.getState().loading[viewKey('a/b', 10)]).toBe(true)

    gh.reset(false)
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(gh.store.getState().loading).toEqual({})

    resolvePending({ ok: true, value: { number: 10, title: 'Old host' } })
    expect(await inFlight).toBe(false)
    expect(gh.store.getState().data[viewKey('a/b', 10)]).toBeUndefined()

    gh.setTransport(async () => ({ ok: true, value: { items: [], local: {} } }))
    await gh.loadInbox('open', { roots: ['/remote'] })
    expect(saveInboxCache).not.toHaveBeenCalled()

    gh.reset(true, { clearPersisted: true })
    expect(saveInboxCache).toHaveBeenCalledWith({})
    await gh.loadInbox('open', { roots: ['/local'] })
    expect(saveInboxCache).toHaveBeenLastCalledWith({
      [inboxKey('open')]: { ok: true, value: { items: [], local: {} } },
    })
  })

  it('queues pendingReads while connecting or when queueWhenDisconnected is set and replays on onConnected', async () => {
    let status: ConnState['status'] = 'connecting'
    let roots = ['/initial']
    const ops: { key: string; op: Record<string, unknown> }[] = []
    const gh = createGithubStore({
      connectionStatus: () => status,
      getRoots: () => roots,
      transport: async (op, key) => {
        ops.push({ key, op: { ...op } })
        if (status !== 'open') return { ok: false, error: 'Not connected' }
        return { ok: true, value: { items: [], local: {} } }
      },
    })

    expect(await gh.loadInbox('open', { roots: [] })).toBe(false)
    expect(await gh.loadPullRequest('a/b', 5)).toBe(false)
    expect(ops).toHaveLength(0)

    status = 'closed'
    expect(await gh.loadChecks('a/b', 5)).toBe(false)
    expect(gh.store.getState().data[checksKey('a/b', 5)]).toEqual({ ok: false, error: 'Not connected' })
    expect(
      await gh.read(diffKey('a/b', 5), { op: 'diff', repo: 'a/b', number: 5 }, { queueWhenDisconnected: true }),
    ).toBe(false)

    gh.store.setState((st) => ({
      data: {
        ...st.data,
        [inboxKey('merged')]: { ok: true, value: { items: [], local: {} } },
        [repoKey('/work/app', 'open', true)]: { ok: true, value: { items: [], local: {}, mine: true } },
      },
    }))

    ops.length = 0
    status = 'open'
    roots = ['/hydrated']
    const { replayed } = gh.onConnected()
    await vi.waitFor(() => expect(ops).toHaveLength(5))

    expect(replayed).toEqual([inboxKey('open'), viewKey('a/b', 5), diffKey('a/b', 5)])
    expect(ops.map((o) => o.key)).toEqual([
      inboxKey('open'),
      viewKey('a/b', 5),
      diffKey('a/b', 5),
      inboxKey('merged'),
      repoKey('/work/app', 'open', true),
    ])
    expect(ops[0].op).toMatchObject({ op: 'inbox', roots: ['/hydrated'], state: 'open' })
  })

  it('loads mine asynchronously without clobbering explicit setMine and validates mine !== true upgrade error', async () => {
    let resolveSavedMine!: (v: boolean | null) => void
    const saveMine = vi.fn(async () => {})
    const onAfter = vi.fn()
    let computerSupportsMine = false

    const gh = createGithubStore({
      validateMine: true,
      storage: {
        loadMineAsync: () =>
          new Promise<boolean | null>((resolve) => {
            resolveSavedMine = resolve
          }),
        saveMine,
      },
      transport: async (op) => {
        const mine = computerSupportsMine && op.op === 'repo' && op.mine === true
        return { ok: true, value: { items: mine ? ['mine'] : ['all'], local: {}, ...(mine ? { mine } : {}) } }
      },
    })

    const loadA = gh.ensureMineLoaded()
    const loadB = gh.ensureMineLoaded()
    expect(loadA).toBe(loadB)
    resolveSavedMine(true)
    expect(await loadA).toBe(true)
    expect(gh.store.getState().mine).toBe(true)

    expect(await gh.loadRepo('/r', 'open')).toBe(false)
    expect(gh.store.getState().data[repoKey('/r', 'open', true)]).toEqual({
      ok: false,
      error: 'Update Aries on the computer to see only your pull requests',
    })

    computerSupportsMine = true
    expect(await gh.loadRepo('/r', 'open')).toBe(true)
    expect(gh.store.getState().data[repoKey('/r', 'open', true)]).toEqual({
      ok: true,
      value: { items: ['mine'], local: {}, mine: true },
    })

    gh.setMine(false, onAfter)
    expect(gh.store.getState().mine).toBe(false)
    expect(saveMine).toHaveBeenCalledWith(false)
    expect(onAfter).toHaveBeenCalledWith(false)

    let resolveLateMine!: (v: boolean | null) => void
    const ghRace = createGithubStore({
      storage: {
        loadMineAsync: () =>
          new Promise<boolean | null>((resolve) => {
            resolveLateMine = resolve
          }),
      },
    })
    const raceLoad = ghRace.ensureMineLoaded()
    ghRace.setMine(false)
    resolveLateMine(true)
    expect(await raceLoad).toBe(false)
    expect(ghRace.store.getState().mine).toBe(false)
  })

  it('handles keepOnError toast vs silent SWR vs cache error write', async () => {
    const notify = vi.fn()
    let fail = false
    const gh = createGithubStore({
      notify,
      transport: async () => (fail ? { ok: false, error: 'offline' } : { ok: true, value: { title: 'Cached' } }),
    })

    const key = viewKey('a/b', 1)
    await gh.loadPullRequest('a/b', 1)
    expect(gh.store.getState().data[key]).toEqual({ ok: true, value: { title: 'Cached' } })

    fail = true
    expect(await gh.loadPullRequest('a/b', 1, { keepOnError: true })).toBe(false)
    expect(gh.store.getState().data[key]).toEqual({ ok: true, value: { title: 'Cached' } })
    expect(notify).toHaveBeenCalledWith('offline', 'error')

    notify.mockClear()
    expect(await gh.loadPullRequest('a/b', 1, { keepOnError: true, notifyOnError: false })).toBe(false)
    expect(gh.store.getState().data[key]).toEqual({ ok: true, value: { title: 'Cached' } })
    expect(notify).not.toHaveBeenCalled()

    expect(await gh.loadPullRequest('a/b', 1, { keepOnError: false })).toBe(false)
    expect(gh.store.getState().data[key]).toEqual({ ok: false, error: 'offline' })
    expect(notify).not.toHaveBeenCalled()

    expect(await gh.loadPullRequest('a/b', 2, { keepOnError: true })).toBe(false)
    expect(gh.store.getState().data[viewKey('a/b', 2)]).toEqual({ ok: false, error: 'offline' })
    expect(notify).not.toHaveBeenCalled()
  })

  it('runs post-act refresh immediately or after postActRefreshDelayMs and cancels on reset', async () => {
    vi.useFakeTimers()
    const callsImmediate: { key: string; timeoutMs?: number }[] = []
    const ghImmediate = createGithubStore({
      postActRefreshDelayMs: 0,
      transport: async (_op, key, timeoutMs) => {
        callsImmediate.push({ key, timeoutMs })
        return { ok: true, value: { items: [], local: {} } }
      },
    })
    await ghImmediate.loadInbox('open', { roots: ['/r'] })
    await ghImmediate.loadRepo('/r', 'open', { mine: false })
    callsImmediate.length = 0

    expect(await ghImmediate.act('a/b', 7, 'merge')).toBe(true)
    await Promise.resolve()
    expect(callsImmediate).toEqual([
      { key: viewKey('a/b', 7), timeoutMs: GITHUB_ACT_TIMEOUT_MS },
      { key: checksKey('a/b', 7), timeoutMs: GITHUB_READ_TIMEOUT_MS },
      { key: inboxKey('open'), timeoutMs: GITHUB_READ_TIMEOUT_MS },
      { key: repoKey('/r', 'open', false), timeoutMs: GITHUB_READ_TIMEOUT_MS },
    ])

    const callsDelayed: string[] = []
    const ghDelayed = createGithubStore({
      postActRefreshDelayMs: 4000,
      transport: async (_op, key) => {
        callsDelayed.push(key)
        return { ok: true, value: { items: [], local: {} } }
      },
    })
    await ghDelayed.loadInbox('open', { roots: ['/r'] })
    callsDelayed.length = 0

    expect(await ghDelayed.act('a/b', 8, 'squash')).toBe(true)
    expect(callsDelayed).toEqual([viewKey('a/b', 8)])

    vi.advanceTimersByTime(3999)
    expect(callsDelayed).toEqual([viewKey('a/b', 8)])

    vi.advanceTimersByTime(1)
    await Promise.resolve()
    expect(callsDelayed).toEqual([viewKey('a/b', 8), checksKey('a/b', 8), inboxKey('open')])

    callsDelayed.length = 0
    expect(await ghDelayed.act('a/b', 9, 'close')).toBe(true)
    ghDelayed.reset()
    vi.advanceTimersByTime(5000)
    await Promise.resolve()
    expect(callsDelayed).toEqual([viewKey('a/b', 9)])
  })

  it('comments, marks seen with persistence, supports external adapter, and reports missing transport', async () => {
    const saveSeen = vi.fn()
    const notify = vi.fn()
    interface HostState extends GithubCoreState {
      selected: [string, number] | null
    }
    const hostStore = createStore<HostState>(() => ({
      ...emptyGithubCore(),
      selected: ['a/b', 1],
    }))

    const gh = createGithubStore({
      store: hostStore,
      notify,
      storage: {
        loadInitial: () => ({ seen: { 'a/b#1': '2026-12-01T00:00:00Z' } }),
        saveSeen,
      },
    })

    expect(hostStore.getState().seen).toEqual({ 'a/b#1': '2026-12-01T00:00:00Z' })
    expect(await gh.loadPullRequest('a/b', 1)).toBe(false)
    expect(hostStore.getState().data[viewKey('a/b', 1)]).toEqual({
      ok: false,
      error: 'GitHub through the computer is not available yet',
    })

    gh.setTransport(async (op) =>
      op.op === 'comment' && op.body === 'fail'
        ? { ok: false, error: 'comment rejected' }
        : { ok: true, value: { number: 1, title: 'Updated' } },
    )
    expect(await gh.loadPullRequest('a/b', 1)).toBe(true)
    expect(await gh.comment('a/b', 1, 'fail')).toBe(false)
    expect(notify).toHaveBeenCalledWith('comment rejected', 'error')
    expect(hostStore.getState().data[viewKey('a/b', 1)]).toEqual({
      ok: true,
      value: { number: 1, title: 'Updated' },
    })

    gh.markSeen('a/b', 1, '2026-12-01T00:00:00Z')
    expect(saveSeen).not.toHaveBeenCalled()

    gh.markSeen('a/b', 1, '2026-12-02T00:00:00Z')
    expect(hostStore.getState().seen['a/b#1']).toBe('2026-12-02T00:00:00Z')
    expect(saveSeen).toHaveBeenCalledWith({ 'a/b#1': '2026-12-02T00:00:00Z' })

    gh.markSeenItems([
      { repo: 'a/b', number: 2, updatedAt: '2026-12-03T00:00:00Z' },
      { repo: 'c/d', number: 3, updatedAt: '2026-12-04T00:00:00Z' },
    ])
    expect(hostStore.getState().seen).toEqual({
      'a/b#1': '2026-12-02T00:00:00Z',
      'a/b#2': '2026-12-03T00:00:00Z',
      'c/d#3': '2026-12-04T00:00:00Z',
    })
  })

  it('prevents stale overlapping reads from overwriting a newer mutation on the same key', async () => {
    let resolveRead!: (a: GithubAnswer) => void
    let resolveAct!: (a: GithubAnswer) => void
    const gh = createGithubStore({
      transport: (op) =>
        new Promise<GithubAnswer>((resolve) => {
          if (op.op === 'view') resolveRead = resolve
          else if (op.op === 'act') resolveAct = resolve
          else resolve({ ok: true, value: {} })
        }),
    })

    const readP = gh.loadPullRequest('a/b', 42)
    const actP = gh.act('a/b', 42, 'ready')

    resolveAct({ ok: true, value: { number: 42, draft: false } })
    expect(await actP).toBe(true)
    expect(gh.store.getState().data[viewKey('a/b', 42)]).toEqual({ ok: true, value: { number: 42, draft: false } })
    expect(gh.store.getState().loading[viewKey('a/b', 42)]).toBe(true)

    resolveRead({ ok: true, value: { number: 42, draft: true } })
    expect(await readP).toBe(false)
    expect(gh.store.getState().data[viewKey('a/b', 42)]).toEqual({ ok: true, value: { number: 42, draft: false } })
    expect(gh.store.getState().loading[viewKey('a/b', 42)]).toBeUndefined()
  })
})
