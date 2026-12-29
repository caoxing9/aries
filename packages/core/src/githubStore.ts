import { createStore, type StoreApi } from 'zustand/vanilla'
import type { ConnState } from './client'
import { t } from './i18n'
import {
  checksKey,
  diffKey,
  type GithubAnswer,
  type GithubOp,
  githubOpKey,
  INBOX_MAX,
  INBOX_PAGE,
  inboxKey,
  type InboxItem,
  localRootOf,
  type ParsedRepoKey,
  parseRepoKey,
  type PrAction,
  repoKey,
  viewKey,
} from './pr'

export const GITHUB_READ_TIMEOUT_MS = 90_000
export const GITHUB_ACT_TIMEOUT_MS = 150_000
const GITHUB_SAFETY_BUFFER_MS = 5_000

export interface GithubBucketLimits {
  diff: number
  view: number
  checks: number
  repo: number
}

export const DEFAULT_BUCKET_LIMITS: GithubBucketLimits = {
  diff: 10,
  view: 60,
  checks: 60,
  repo: 20,
}

export const DEFAULT_LRU_MAX_ENTRIES = 40

export type GithubCachePolicy =
  | { kind: 'bucketed'; limits?: Partial<GithubBucketLimits> }
  | { kind: 'lru'; maxEntries: number }

export type GithubTransport = (op: GithubOp, key: string, timeoutMs?: number) => Promise<GithubAnswer>

export interface ServiceGithubClient {
  request(type: string, body?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>
}

export interface ServiceGithubTransportOptions {
  disconnectedError?: string
}

export interface GithubCoreState {
  data: Record<string, GithubAnswer>
  loading: Record<string, boolean>
  limits: Record<string, number>
  seen: Record<string, string>
  mine: boolean
}

export interface GithubStoreAdapter {
  getState: () => GithubCoreState
  getInitialState?: () => GithubCoreState
  setState: (partial: Partial<GithubCoreState> | ((state: GithubCoreState) => Partial<GithubCoreState>)) => void
  subscribe: (listener: (state: GithubCoreState, prevState: GithubCoreState) => void) => () => void
}

export interface GithubStorage {
  loadInitial?: () => Partial<Pick<GithubCoreState, 'data' | 'seen' | 'mine'>> | null | undefined
  saveInboxCache?: (data: Record<string, GithubAnswer>) => void
  saveSeen?: (seen: Record<string, string>) => void
  loadMineAsync?: () => Promise<boolean | null>
  saveMine?: (mine: boolean) => void | Promise<void>
}

export interface GithubReadOptions {
  keepOnError?: boolean
  notifyOnError?: boolean
  timeoutMs?: number
  validateMine?: boolean
  queueWhenDisconnected?: boolean
  dedupe?: boolean
}

export interface GithubActOptions {
  keepOnError?: boolean
  notifyOnError?: boolean
  timeoutMs?: number
  refreshDelayMs?: number
  onAfterAct?: () => void
}

export interface GithubOnConnectedOptions {
  refreshLoaded?: boolean
  shouldRefreshKey?: (key: string) => boolean
}

export interface GithubResetOptions {
  clearPersisted?: boolean
}

export interface GithubStoreOptions {
  store?: GithubStoreAdapter
  transport?: GithubTransport | null
  cachePolicy?: GithubCachePolicy
  protectedKeys?: () => ReadonlySet<string>
  storage?: GithubStorage
  connectionStatus?: () => ConnState['status']
  getRoots?: () => string[]
  validateMine?: boolean
  postActRefreshDelayMs?: number
  activeInboxStates?: () => readonly string[]
  shouldRefreshRepoKey?: (key: string, parsed: ParsedRepoKey) => boolean
  notify?: (message: string, tone?: 'info' | 'error') => void
  onClear?: () => void
}

interface PendingRead {
  op: GithubOp
  opts: GithubReadOptions
}

export const emptyGithubCore = (): GithubCoreState => ({
  data: {},
  loading: {},
  limits: {},
  seen: {},
  mine: false,
})

export function translateGithubError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/timed out/i.test(message)) return t('GitHub did not answer')
  if (/unsupported service request/i.test(message)) {
    return t('Update Aries on the computer to use GitHub pull requests')
  }
  return message
}

export function createServiceGithubTransport(
  getClient: () => ServiceGithubClient | null,
  options: ServiceGithubTransportOptions = {},
): GithubTransport {
  return (op, _key, timeoutMs) => {
    const client = getClient()
    if (!client) {
      return Promise.resolve({
        ok: false,
        error: options.disconnectedError ?? t('Not connected'),
      })
    }
    const ms = timeoutMs ?? (op.op === 'act' ? GITHUB_ACT_TIMEOUT_MS : GITHUB_READ_TIMEOUT_MS)
    return new Promise<GithubAnswer>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve({ ok: false, error: t('GitHub did not answer') })
      }, ms + GITHUB_SAFETY_BUFFER_MS)
      let pending: Promise<Record<string, unknown>>
      try {
        pending = client.request('github.run.request', op, ms)
      } catch (error) {
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, error: translateGithubError(error) })
        return
      }
      pending.then(
        (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (value && typeof value.error === 'string' && value.error.length > 0) {
            resolve({ ok: false, error: translateGithubError(value.error) })
            return
          }
          resolve({ ok: true, value })
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ ok: false, error: translateGithubError(error) })
        },
      )
    })
  }
}

function evictOldest(
  source: Record<string, GithubAnswer>,
  current: Record<string, GithubAnswer> | null,
  candidates: readonly string[],
  limit: number,
  protectedKeys?: ReadonlySet<string>,
): Record<string, GithubAnswer> | null {
  let excess = candidates.length - Math.max(0, limit)
  if (excess <= 0) return current
  let next = current
  for (const k of candidates) {
    if (excess <= 0) break
    if (protectedKeys?.has(k)) continue
    if (!next) next = { ...source }
    delete next[k]
    excess -= 1
  }
  return next
}

export function pruneGithubData(
  data: Record<string, GithubAnswer>,
  policy: GithubCachePolicy = { kind: 'bucketed' },
  protectedKeys?: ReadonlySet<string>,
): Record<string, GithubAnswer> {
  const keys = Object.keys(data)
  if (policy.kind === 'lru') {
    return evictOldest(data, null, keys, policy.maxEntries, protectedKeys) ?? data
  }

  const limits: GithubBucketLimits = { ...DEFAULT_BUCKET_LIMITS, ...policy.limits }
  const buckets: readonly [string, number][] = [
    ['diff:', limits.diff],
    ['view:', limits.view],
    ['checks:', limits.checks],
    ['repo:', limits.repo],
  ]
  let next: Record<string, GithubAnswer> | null = null
  for (const [prefix, limit] of buckets) {
    const matched = keys.filter((k) => k.startsWith(prefix))
    next = evictOldest(data, next, matched, limit, protectedKeys)
  }
  return next ?? data
}

function withoutLoading(loading: Record<string, boolean>, key: string): Record<string, boolean> {
  if (!(key in loading)) return loading
  const { [key]: _gone, ...rest } = loading
  return rest
}

const isReadOp = (op: GithubOp): boolean => op.op !== 'act' && op.op !== 'comment'

export type GithubStore = ReturnType<typeof createGithubStore>

export function createGithubStore(options: GithubStoreOptions = {}) {
  const cachePolicy: GithubCachePolicy = options.cachePolicy ?? { kind: 'bucketed' }
  const initial = options.storage?.loadInitial?.() ?? null

  const store: StoreApi<GithubCoreState> = options.store
    ? (() => {
        const initialSnapshot = options.store.getState()
        return {
          getState: options.store.getState,
          getInitialState: options.store.getInitialState ?? (() => initialSnapshot),
          setState: options.store.setState as StoreApi<GithubCoreState>['setState'],
          subscribe: options.store.subscribe,
        }
      })()
    : createStore<GithubCoreState>(() => ({
        ...emptyGithubCore(),
        ...(initial?.data !== undefined ? { data: initial.data } : {}),
        ...(initial?.seen !== undefined ? { seen: initial.seen } : {}),
        ...(initial?.mine !== undefined ? { mine: initial.mine } : {}),
      }))

  if (options.store && initial) {
    const patch: Partial<GithubCoreState> = {}
    if (initial.data !== undefined) patch.data = initial.data
    if (initial.seen !== undefined) patch.seen = initial.seen
    if (initial.mine !== undefined) patch.mine = initial.mine
    if (Object.keys(patch).length > 0) store.setState(patch)
  }

  const get = store.getState
  const set = store.setState

  let transport: GithubTransport | null = options.transport ?? null
  let generation = 0
  let persistInboxCache = true
  let mineLoaded: Promise<boolean> | null = null
  let mineTouched = false

  const pendingReads = new Map<string, PendingRead>()
  const lastInboxRoots = new Map<string, string[]>()
  const inFlightCounts = new Map<string, number>()
  const keySeq = new Map<string, number>()
  const postActTimers = new Set<ReturnType<typeof setTimeout>>()

  function setTransport(next: GithubTransport | null): void {
    transport = next
  }

  function touchDataKey(key: string): void {
    set((st) => {
      if (!(key in st.data)) return st
      const keys = Object.keys(st.data)
      if (keys[keys.length - 1] === key) return st
      const { [key]: value, ...rest } = st.data
      return { data: { ...rest, [key]: value } }
    })
  }

  function shouldQueueRead(opts: GithubReadOptions): boolean {
    const status = options.connectionStatus?.()
    if (status === undefined || status === 'open') return false
    if (opts.queueWhenDisconnected === true) return true
    if (opts.queueWhenDisconnected === false) return false
    return status === 'connecting'
  }

  async function read(key: string, op: GithubOp, opts: GithubReadOptions = {}): Promise<boolean> {
    const readable = isReadOp(op)
    if (op.op === 'inbox' && op.roots.length > 0) {
      lastInboxRoots.set(key, op.roots)
    }
    if (readable && shouldQueueRead(opts)) {
      pendingReads.set(key, { op, opts })
      return false
    }
    if (readable && opts.dedupe !== false && get().loading[key]) return false

    const gen = generation
    const seq = (keySeq.get(key) ?? 0) + 1
    keySeq.set(key, seq)
    inFlightCounts.set(key, (inFlightCounts.get(key) ?? 0) + 1)
    set((st) => ({ loading: { ...st.loading, [key]: true } }))

    const timeoutMs = opts.timeoutMs ?? (op.op === 'act' ? GITHUB_ACT_TIMEOUT_MS : GITHUB_READ_TIMEOUT_MS)
    let pending: Promise<GithubAnswer>
    if (!transport) {
      pending = Promise.resolve({
        ok: false,
        error: t('GitHub through the computer is not available yet'),
      })
    } else {
      try {
        pending = transport(op, key, timeoutMs)
      } catch (error) {
        pending = Promise.resolve({ ok: false, error: translateGithubError(error) })
      }
    }

    let answer: GithubAnswer
    try {
      answer = await pending
    } catch (error) {
      answer = { ok: false, error: translateGithubError(error) }
    }

    if (gen !== generation) return false

    const remaining = (inFlightCounts.get(key) ?? 1) - 1
    if (remaining <= 0) inFlightCounts.delete(key)
    else inFlightCounts.set(key, remaining)

    if (keySeq.get(key) !== seq) {
      if (remaining <= 0) {
        set((st) => {
          const nextLoading = withoutLoading(st.loading, key)
          return nextLoading === st.loading ? st : { loading: nextLoading }
        })
      }
      return false
    }

    const shouldValidateMine = opts.validateMine ?? options.validateMine ?? false
    if (answer.ok && shouldValidateMine && op.op === 'repo' && op.mine === true && answer.value.mine !== true) {
      answer = {
        ok: false,
        error: t('Update Aries on the computer to see only your pull requests'),
      }
    }

    const keepOnError = opts.keepOnError ?? !readable
    const notifyOnError = opts.notifyOnError ?? keepOnError
    const finalAnswer = answer
    let notifyError: string | null = null

    set((st) => {
      const nextLoading = remaining <= 0 ? withoutLoading(st.loading, key) : st.loading
      const hadOk = st.data[key]?.ok === true
      if (!finalAnswer.ok && hadOk && keepOnError) {
        if (notifyOnError) notifyError = finalAnswer.error
        return nextLoading === st.loading ? st : { loading: nextLoading }
      }
      const { [key]: _existing, ...rest } = st.data
      const merged = { ...rest, [key]: finalAnswer }
      const data = pruneGithubData(merged, cachePolicy, options.protectedKeys?.())
      let limits = st.limits
      if (data !== merged) {
        for (const k of Object.keys(merged)) {
          if (!(k in data) && k in limits) {
            if (limits === st.limits) limits = { ...st.limits }
            delete limits[k]
          }
        }
      }
      return limits === st.limits ? { data, loading: nextLoading } : { data, loading: nextLoading, limits }
    })

    if (notifyError !== null) options.notify?.(notifyError, 'error')

    if (persistInboxCache && key.startsWith('inbox:') && finalAnswer.ok) {
      const save = options.storage?.saveInboxCache
      if (save) {
        const kept = Object.fromEntries(Object.entries(get().data).filter(([k, v]) => k.startsWith('inbox:') && v.ok))
        save(kept)
      }
    }

    return finalAnswer.ok
  }

  function fetchOp(op: GithubOp, opts: GithubReadOptions = {}): Promise<boolean> {
    return read(githubOpKey(op), op, opts)
  }

  function limitFor(key: string): number {
    return get().limits[key] ?? INBOX_PAGE
  }

  function loadInbox(
    state: string,
    opts: GithubReadOptions & { roots?: string[]; limit?: number } = {},
  ): Promise<boolean> {
    const key = inboxKey(state)
    const roots = opts.roots ?? options.getRoots?.() ?? lastInboxRoots.get(key) ?? []
    const limit = opts.limit ?? limitFor(key)
    return read(key, { op: 'inbox', roots, state, limit }, opts)
  }

  function loadRepo(
    root: string,
    state: string,
    opts: GithubReadOptions & { mine?: boolean; limit?: number } = {},
  ): Promise<boolean> {
    const mine = opts.mine ?? get().mine
    const key = repoKey(root, state, mine)
    const limit = opts.limit ?? limitFor(key)
    return read(key, { op: 'repo', root, state, limit, mine }, opts)
  }

  function loadMore(
    key: string,
    opBuilder: (limit: number) => GithubOp,
    opts: GithubReadOptions = {},
  ): Promise<boolean> {
    const nextLimit = Math.min(limitFor(key) + INBOX_PAGE, INBOX_MAX)
    set((st) => ({ limits: { ...st.limits, [key]: nextLimit } }))
    return read(key, opBuilder(nextLimit), opts)
  }

  function loadPullRequest(repo: string, number: number, opts: GithubReadOptions = {}): Promise<boolean> {
    return read(viewKey(repo, number), { op: 'view', repo, number }, opts)
  }

  function loadChecks(repo: string, number: number, opts: GithubReadOptions = {}): Promise<boolean> {
    return read(checksKey(repo, number), { op: 'checks', repo, number }, opts)
  }

  function loadDiff(repo: string, number: number, again = false, opts: GithubReadOptions = {}): Promise<boolean> {
    const key = diffKey(repo, number)
    if (!again && get().data[key]?.ok) {
      touchDataKey(key)
      return Promise.resolve(true)
    }
    return read(key, { op: 'diff', repo, number }, { keepOnError: again, notifyOnError: again, ...opts })
  }

  function refreshOpenLists(): void {
    const data = get().data
    const keys = Object.keys(data)
    const loadedInboxKeys = keys.filter((k) => k.startsWith('inbox:') && data[k]?.ok)
    if (loadedInboxKeys.length > 0) {
      const states = options.activeInboxStates
        ? options.activeInboxStates()
        : loadedInboxKeys.map((k) => k.slice('inbox:'.length))
      for (const state of states) {
        void loadInbox(state, { keepOnError: true, notifyOnError: false })
      }
    }
    for (const key of keys) {
      if (!key.startsWith('repo:')) continue
      const parsed = parseRepoKey(key)
      if (!parsed) continue
      if (options.shouldRefreshRepoKey && !options.shouldRefreshRepoKey(key, parsed)) continue
      if (!data[key]?.ok && !options.shouldRefreshRepoKey) continue
      void loadRepo(parsed.root, parsed.state, {
        mine: parsed.mine,
        keepOnError: true,
        notifyOnError: false,
      })
    }
  }

  async function act(repo: string, number: number, action: PrAction, opts: GithubActOptions = {}): Promise<boolean> {
    const ok = await read(
      viewKey(repo, number),
      { op: 'act', repo, number, action },
      {
        timeoutMs: opts.timeoutMs ?? GITHUB_ACT_TIMEOUT_MS,
        keepOnError: opts.keepOnError ?? true,
        notifyOnError: opts.notifyOnError ?? true,
      },
    )
    if (!ok) return false

    const postActGen = generation
    const runRefresh = () => {
      if (postActGen !== generation) return
      void loadChecks(repo, number, { keepOnError: true, notifyOnError: false })
      if (opts.onAfterAct) opts.onAfterAct()
      else refreshOpenLists()
    }

    const delay = opts.refreshDelayMs ?? options.postActRefreshDelayMs ?? 0
    if (delay > 0) {
      const timer = setTimeout(() => {
        postActTimers.delete(timer)
        runRefresh()
      }, delay)
      postActTimers.add(timer)
    } else {
      runRefresh()
    }
    return true
  }

  function comment(repo: string, number: number, body: string, opts: GithubReadOptions = {}): Promise<boolean> {
    return read(
      viewKey(repo, number),
      { op: 'comment', repo, number, body },
      { keepOnError: true, notifyOnError: true, ...opts },
    )
  }

  function markSeenItems(items: readonly Pick<InboxItem, 'repo' | 'number' | 'updatedAt'>[]): void {
    if (items.length === 0) return
    let nextSeen: Record<string, string> | null = null
    set((st) => {
      const seen = { ...st.seen }
      let changed = false
      for (const item of items) {
        const key = `${item.repo}#${item.number}`
        if (seen[key] !== item.updatedAt) {
          seen[key] = item.updatedAt
          changed = true
        }
      }
      if (!changed) return st
      nextSeen = seen
      return { seen }
    })
    if (nextSeen) options.storage?.saveSeen?.(nextSeen)
  }

  function markSeen(repo: string, number: number, updatedAt: string): void {
    markSeenItems([{ repo, number, updatedAt }])
  }

  function ensureMineLoaded(): Promise<boolean> {
    if (mineLoaded) return mineLoaded
    const loader = options.storage?.loadMineAsync
    if (!loader) {
      mineLoaded = Promise.resolve(get().mine)
      return mineLoaded
    }
    mineLoaded = loader()
      .then((saved) => {
        if (!mineTouched && typeof saved === 'boolean') {
          set({ mine: saved })
        }
        return get().mine
      })
      .catch(() => get().mine)
    return mineLoaded
  }

  function setMine(mine: boolean, onAfter?: (mine: boolean) => void): void {
    mineTouched = true
    mineLoaded = Promise.resolve(mine)
    set({ mine })
    const saved = options.storage?.saveMine?.(mine)
    if (saved && typeof (saved as Promise<unknown>).catch === 'function') {
      void (saved as Promise<unknown>).catch(() => {})
    }
    onAfter?.(mine)
  }

  function localRoot(repo: string): string | undefined {
    return localRootOf(get().data, repo)
  }

  function onConnected(opts: GithubOnConnectedOptions = {}): { replayed: string[] } {
    const queued = [...pendingReads.entries()]
    pendingReads.clear()
    const replayed: string[] = []
    const replayedSet = new Set<string>()
    for (const [key, entry] of queued) {
      replayed.push(key)
      replayedSet.add(key)
      const op =
        entry.op.op === 'inbox' && entry.op.roots.length === 0 && options.getRoots
          ? { ...entry.op, roots: options.getRoots() }
          : entry.op
      void read(key, op, entry.opts)
    }
    if (opts.refreshLoaded !== false) {
      for (const key of Object.keys(get().data)) {
        if (replayedSet.has(key)) continue
        if (opts.shouldRefreshKey && !opts.shouldRefreshKey(key)) continue
        if (key.startsWith('inbox:')) {
          const state = key.slice('inbox:'.length)
          void loadInbox(state, { keepOnError: true, notifyOnError: false })
        } else if (key.startsWith('repo:')) {
          const parsed = parseRepoKey(key)
          if (parsed) {
            void loadRepo(parsed.root, parsed.state, {
              mine: parsed.mine,
              keepOnError: true,
              notifyOnError: false,
            })
          }
        }
      }
    }
    return { replayed }
  }

  function reset(persistCache = true, opts: GithubResetOptions = {}): void {
    generation += 1
    persistInboxCache = persistCache
    pendingReads.clear()
    lastInboxRoots.clear()
    inFlightCounts.clear()
    keySeq.clear()
    for (const timer of postActTimers) clearTimeout(timer)
    postActTimers.clear()
    set({ data: {}, loading: {}, limits: {} })
    options.onClear?.()
    if (opts.clearPersisted) {
      options.storage?.saveInboxCache?.({})
    }
  }

  return {
    store,
    setTransport,
    touchDataKey,
    read,
    fetchOp,
    limitFor,
    loadInbox,
    loadRepo,
    loadMore,
    loadPullRequest,
    loadChecks,
    loadDiff,
    act,
    comment,
    markSeen,
    markSeenItems,
    setMine,
    ensureMineLoaded,
    localRoot,
    onConnected,
    reset,
  }
}
