import { create } from 'zustand'
import type { PullRequestRef, PullRequestTab } from '@aries/core/github'
import {
  createGithubStore,
  createServiceGithubTransport,
  emptyGithubCore,
  type GithubCoreState,
  type GithubReadOptions,
  pruneGithubData,
} from '@aries/core/githubStore'
import {
  checksKey,
  diffKey,
  type GithubAnswer,
  type GithubOp,
  githubOpKey,
  type InboxFilters,
  inboxItems,
  inboxKey,
  type InboxItem,
  narrowed,
  NO_FILTERS,
  type PrAction,
  repoKey,
  shows,
  statesOf,
  unseen,
  viewKey,
} from '@aries/core/pr'
import { client, notify, onConnected, openAgent, setDraft, showNewWorkspace, showPage, useApp } from '@/store/app'
import { closeExplorerTab, EXPLORER_FITS, openPanel } from '@/store/layout'
import { share } from '@/store/share'
import { viewOf } from '../composer/editor'
import { closePane, showPane, usePanes } from '../tabs/store'

export {
  checksKey,
  diffKey,
  githubOpKey as keyOf,
  inboxItems,
  inboxKey,
  narrowed,
  NO_FILTERS,
  repoKey,
  shows,
  statesOf,
  unseen,
  viewKey,
}
export type Filters = InboxFilters
export type Answer = GithubAnswer

export const PR_PANEL = 'pull-request'

export interface OpenPrTarget {
  repo: string
  number: number
  url?: string
  tab?: PullRequestTab
  agentId?: string
  workspaceId?: string
  openedAt: number
}

interface InboxState extends GithubCoreState {
  filters: Filters
  selected: [string, number] | null
  panelPr: OpenPrTarget | null
  panelHistory: OpenPrTarget[]
}

const CACHE = 'aries.github-inbox'
const SEEN = 'aries.github-seen'
const MINE = 'aries.github-mine'
const MAX_HISTORY = 20

export function pruneInboxData(data: Record<string, Answer>, protectedKeys?: Set<string>): Record<string, Answer> {
  return pruneGithubData(data, { kind: 'bucketed' }, protectedKeys)
}

function protectedPrKeys(st: Pick<InboxState, 'selected' | 'panelPr'>): Set<string> {
  const out = new Set<string>()
  const add = (repo: string, number: number) => {
    out.add(viewKey(repo, number))
    out.add(checksKey(repo, number))
    out.add(diffKey(repo, number))
  }
  if (st.selected) add(st.selected[0], st.selected[1])
  if (st.panelPr) add(st.panelPr.repo, st.panelPr.number)
  return out
}

const read = <T>(key: string, fallback: T): T => {
  if (typeof localStorage === 'undefined') return fallback
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T) ?? fallback
  } catch {
    return fallback
  }
}

const write = (key: string, value: unknown): void => {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {}
}

export const useInbox = create<InboxState>(() => ({
  ...emptyGithubCore(),
  filters: NO_FILTERS,
  selected: null,
  panelPr: null,
  panelHistory: [],
}))

const get = useInbox.getState
const set = useInbox.setState

const gh = createGithubStore({
  store: useInbox,
  transport: createServiceGithubTransport(() => (useApp.getState().conn.status === 'open' ? client : null)),
  connectionStatus: () => useApp.getState().conn.status,
  getRoots: () =>
    Object.values(useApp.getState().projects)
      .map((p) => p.rootPath)
      .filter(Boolean),
  notify,
  protectedKeys: () => protectedPrKeys(get()),
  activeInboxStates: () => statesOf(get().filters),
  shouldRefreshRepoKey: () => false,
  cachePolicy: { kind: 'bucketed' },
  storage: {
    loadInitial: () => ({
      data: read<Record<string, Answer>>(CACHE, {}),
      seen: read<Record<string, string>>(SEEN, {}),
      mine: read<boolean>(MINE, false) === true,
    }),
    saveInboxCache: (data) => write(CACHE, data),
    saveSeen: (seen) => write(SEEN, seen),
    saveMine: (mine) => write(MINE, mine),
  },
  postActRefreshDelayMs: 0,
  onClear: () => set({ selected: null, panelPr: null, panelHistory: [] }),
})

share('pull-requests', useInbox, { keys: ['seen', 'mine'] })

onConnected(() => {
  const { replayed } = gh.onConnected({ refreshLoaded: false })
  const view = useApp.getState().view
  if (view.kind === 'page' && view.page === 'inbox' && !replayed.some((key) => key.startsWith('inbox:'))) {
    refreshInbox()
  }
})

export function resetInboxCache(persistCache = true): void {
  gh.reset(persistCache)
}

export function fetchOp(op: GithubOp, options: GithubReadOptions = {}): Promise<boolean> {
  return gh.fetchOp(op, options)
}

export function refreshInbox(): void {
  for (const state of statesOf(get().filters)) {
    void gh.loadInbox(state, { keepOnError: true, notifyOnError: false })
  }
}

export function setFilters(f: (old: Filters) => Filters): void {
  set((st) => ({ filters: f(st.filters) }))
  for (const state of statesOf(get().filters)) {
    const key = inboxKey(state)
    if (!get().data[key] && !get().loading[key]) void gh.loadInbox(state)
  }
}

export function setInboxQuery(query: string): void {
  set((st) => ({ filters: { ...st.filters, query } }))
}

export function markSeen(items: InboxItem[]): void {
  gh.markSeenItems(items)
}

export function refreshPullRequest(
  repo: string,
  number: number,
  options: { diff?: boolean; notifyOnError?: boolean } = {},
): void {
  const notifyOnError = options.notifyOnError ?? false
  void gh.loadPullRequest(repo, number, { keepOnError: true, notifyOnError })
  void gh.loadChecks(repo, number, { keepOnError: true, notifyOnError: false })
  if (options.diff) {
    void gh.loadDiff(repo, number, true, { keepOnError: true, notifyOnError })
  }
}

export function loadPullRequestDiff(repo: string, number: number, force = false): void {
  void gh.loadDiff(repo, number, force)
}

export function select(repo: string, number: number): void {
  const now = get().selected
  if (now && now[0] === repo && now[1] === number) return
  set({ selected: [repo, number] })
  refreshPullRequest(repo, number)
}

export function act(repo: string, number: number, action: PrAction): void {
  void gh.act(repo, number, action)
}

export function commentOnPr(repo: string, number: number, body: string): Promise<boolean> {
  return gh.comment(repo, number, body)
}

export function localRoot(repo: string): string | undefined {
  return gh.localRoot(repo)
}

export function refreshRepoPrs(root: string, state: string, mine = false): void {
  void gh.loadRepo(root, state, { mine, keepOnError: true, notifyOnError: false })
}

export function setMine(mine: boolean): void {
  gh.setMine(mine)
}

export function sendPrPromptToAgent(
  prompt: string,
  repo: string,
  opts: { agentId?: string; workspaceId?: string } = {},
): void {
  const app = useApp.getState()
  if (opts.agentId && app.agents[opts.agentId]) {
    const existing = app.drafts[opts.agentId] ?? ''
    const next = existing.trim() ? `${existing.trimEnd()}\n\n${prompt}` : prompt
    setDraft(opts.agentId, next)
    const agent = app.agents[opts.agentId]
    const cwd = agent.workspaceId ? app.workspaces[agent.workspaceId]?.directory : undefined
    if (app.view.kind === 'workspace' && app.view.agentId === opts.agentId) {
      if (cwd) closePane(cwd)
    } else {
      openAgent(opts.agentId)
      if (cwd) closePane(cwd)
    }
    setTimeout(() => viewOf(opts.agentId!)?.focus(), 0)
    return
  }
  if (opts.workspaceId && app.workspaces[opts.workspaceId]) {
    const key = `new:${opts.workspaceId}`
    const existing = app.drafts[key] ?? ''
    const next = existing.trim() ? `${existing.trimEnd()}\n\n${prompt}` : prompt
    setDraft(key, next)
    const cwd = app.workspaces[opts.workspaceId]?.directory
    if (cwd) closePane(cwd)
    setTimeout(() => viewOf(key)?.focus(), 0)
    return
  }
  const root = localRoot(repo)
  const project = root ? Object.values(app.projects).find((p) => p.rootPath === root) : undefined
  setDraft('new', prompt)
  showNewWorkspace(project?.id)
}

export function openPullRequest(
  repo: string,
  number: number,
  agent?: string,
  extra?: { tab?: PullRequestTab; url?: string; from?: string },
): void {
  showPage('pull-request', {
    repo,
    number: String(number),
    ...(agent ? { agent } : {}),
    ...(extra?.tab ? { tab: extra.tab } : {}),
    ...(extra?.url ? { url: extra.url } : {}),
    ...(extra?.from ? { from: extra.from } : {}),
  })
}

const samePr = (a: { repo: string; number: number } | null | undefined, b: { repo: string; number: number }): boolean =>
  !!a && a.repo.toLowerCase() === b.repo.toLowerCase() && a.number === b.number

export function openPullRequestInApp(ref: PullRequestRef, opts: { agentId?: string; workspaceId?: string } = {}): void {
  const app = useApp.getState()
  const { view, workspaces, drafting } = app
  const openedAt = Date.now()
  const hasDiff = !!get().data[diffKey(ref.repo, ref.number)]?.ok

  if (view.kind === 'page' && view.page === 'inbox') {
    const visible = inboxItems(get()).some(
      (i) => shows(get().filters, i) && i.repo.toLowerCase() === ref.repo.toLowerCase() && i.number === ref.number,
    )
    if (visible) {
      select(ref.repo, ref.number)
      return
    }
    openPullRequest(ref.repo, ref.number, undefined, { tab: ref.tab, url: ref.url, from: 'inbox' })
    refreshPullRequest(ref.repo, ref.number, { diff: hasDiff })
    return
  }

  if (view.kind === 'workspace') {
    const workspace = workspaces[view.workspaceId]
    const cwd = workspace?.directory
    const agentId = opts.agentId ?? (drafting === view.workspaceId ? undefined : view.agentId)
    const workspaceId = opts.workspaceId ?? view.workspaceId
    const target: OpenPrTarget = {
      repo: ref.repo,
      number: ref.number,
      url: ref.url,
      tab: ref.tab,
      agentId,
      workspaceId,
      openedAt,
    }

    if (cwd && usePanes.getState().shown[cwd]?.kind === 'pr') {
      showPane(cwd, { kind: 'pr', repo: ref.repo, number: ref.number, url: ref.url, tab: ref.tab, openedAt })
      refreshPullRequest(ref.repo, ref.number, { diff: hasDiff })
      return
    }

    const explorerFits = typeof window === 'undefined' || window.innerWidth >= EXPLORER_FITS
    if (explorerFits) {
      set((st) => {
        const nextHistory =
          st.panelPr && !samePr(st.panelPr, target)
            ? [...st.panelHistory.slice(-(MAX_HISTORY - 1)), st.panelPr]
            : st.panelHistory
        return { panelPr: target, panelHistory: nextHistory }
      })
      openPanel(PR_PANEL, 'right')
      refreshPullRequest(ref.repo, ref.number, { diff: hasDiff })
      return
    }

    if (cwd) {
      showPane(cwd, { kind: 'pr', repo: ref.repo, number: ref.number, url: ref.url, tab: ref.tab, openedAt })
      refreshPullRequest(ref.repo, ref.number, { diff: hasDiff })
      return
    }

    openPullRequest(ref.repo, ref.number, agentId, { tab: ref.tab, url: ref.url })
    refreshPullRequest(ref.repo, ref.number, { diff: hasDiff })
    return
  }

  openPullRequest(ref.repo, ref.number, opts.agentId, { tab: ref.tab, url: ref.url })
  refreshPullRequest(ref.repo, ref.number, { diff: hasDiff })
}

export function promotePrToTab(cwd: string, activeTab?: PullRequestTab): void {
  const pr = get().panelPr
  if (!pr) return
  showPane(cwd, {
    kind: 'pr',
    repo: pr.repo,
    number: pr.number,
    url: pr.url,
    tab: activeTab ?? pr.tab,
    openedAt: Date.now(),
  })
  closeExplorerTab(PR_PANEL)
}

export function dockPrToPanel(
  pr: { repo: string; number: number; url?: string; tab?: PullRequestTab },
  cwd: string,
  opts: { agentId?: string; workspaceId?: string } = {},
): void {
  set({
    panelPr: {
      repo: pr.repo,
      number: pr.number,
      url: pr.url,
      tab: pr.tab,
      agentId: opts.agentId,
      workspaceId: opts.workspaceId,
      openedAt: Date.now(),
    },
  })
  openPanel(PR_PANEL, 'right')
  closePane(cwd)
}

export function showPrInPanel(
  pr: { repo: string; number: number; url?: string },
  opts: { agentId?: string; workspaceId?: string } = {},
): void {
  set({ panelPr: { ...pr, ...opts, openedAt: Date.now() }, panelHistory: [] })
  refreshPullRequest(pr.repo, pr.number)
}

export function closePrInPanel(): void {
  set({ panelPr: null, panelHistory: [] })
}

export function popPrHistory(): void {
  const history = get().panelHistory
  if (!history.length) return
  const prev = history[history.length - 1]
  set({
    panelPr: { ...prev, openedAt: Date.now() },
    panelHistory: history.slice(0, -1),
  })
  refreshPullRequest(prev.repo, prev.number)
}

export function useInboxUnseen(): boolean {
  return useInbox((st) => inboxItems(st).some((i) => unseen(st.seen, i)))
}
