import { create } from 'zustand'
import type { PullRequestRef, PullRequestTab } from '@aries/core/github'
import { client, notify, onConnected, openAgent, setDraft, showNewWorkspace, showPage, useApp } from '@/store/app'
import { share } from '@/store/share'
import { closeExplorerTab, EXPLORER_FITS, openPanel } from '@/store/layout'
import { viewOf } from '../composer/editor'
import {
  type GithubAnswer,
  type GithubOp,
  INBOX_PAGE,
  inboxOf,
  type InboxItem,
  type PrAction,
  STATES,
} from '@aries/core/pr'
import { closePane, showPane, usePanes } from '../tabs/store'

export const PR_PANEL = 'pull-request'

export interface Filters {
  status: [boolean, boolean, boolean, boolean]
  hidden: string[]
  time: 'all' | 'day' | 'week' | 'month'
  reviewOnly: boolean
  query: string
}

export const NO_FILTERS: Filters = {
  status: [false, false, false, false],
  hidden: [],
  time: 'all',
  reviewOnly: false,
  query: '',
}

export const narrowed = (f: Filters): boolean =>
  f.status.some(Boolean) || f.hidden.length > 0 || f.time !== 'all' || f.reviewOnly

export function statesOf(f: Filters): string[] {
  const [open, draft, merged, closed] = f.status
  if (!(open || draft || merged || closed)) return [...STATES]
  return [...(open || draft ? ['open'] : []), ...(merged ? ['merged'] : []), ...(closed ? ['closed'] : [])]
}

export function shows(f: Filters, item: InboxItem, now = Date.now()): boolean {
  const [open, draft, merged, closed] = f.status
  if (open || draft || merged || closed) {
    const ok = item.state === 'merged' ? merged : item.state === 'closed' ? closed : item.draft ? draft : open
    if (!ok) return false
  }
  if (f.hidden.some((r) => r.toLowerCase() === item.repo.toLowerCase()) || (f.reviewOnly && !item.reviewRequested))
    return false
  const span = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000, all: 0 }[f.time]
  const at = Date.parse(item.updatedAt)
  if (span && Number.isFinite(at) && now - at > span) return false
  const q = f.query.trim().toLowerCase()
  return (
    !q ||
    item.title.toLowerCase().includes(q) ||
    item.repo.toLowerCase().includes(q) ||
    `#${item.number}`.includes(q) ||
    item.author.toLowerCase().includes(q)
  )
}

export type Answer = GithubAnswer

export interface OpenPrTarget {
  repo: string
  number: number
  url?: string
  tab?: PullRequestTab
  agentId?: string
  workspaceId?: string
  openedAt: number
}

interface InboxState {
  data: Record<string, Answer>
  loading: Record<string, boolean>
  filters: Filters
  selected: [string, number] | null
  limits: Record<string, number>
  seen: Record<string, string>
  mine: boolean
  panelPr: OpenPrTarget | null
  panelHistory: OpenPrTarget[]
}

const CACHE = 'aries.github-inbox'
const SEEN = 'aries.github-seen'
const MINE = 'aries.github-mine'
const MAX_HISTORY = 20
const MAX_DIFF_ENTRIES = 10
const MAX_VIEW_ENTRIES = 60
const MAX_CHECKS_ENTRIES = 60
const MAX_REPO_ENTRIES = 20

const BUCKET_LIMITS: [string, number][] = [
  ['diff:', MAX_DIFF_ENTRIES],
  ['view:', MAX_VIEW_ENTRIES],
  ['checks:', MAX_CHECKS_ENTRIES],
  ['repo:', MAX_REPO_ENTRIES],
]

export function pruneInboxData(data: Record<string, Answer>, protectedKeys?: Set<string>): Record<string, Answer> {
  const keys = Object.keys(data)
  let next: Record<string, Answer> | null = null
  for (const [prefix, limit] of BUCKET_LIMITS) {
    const matched = keys.filter((k) => k.startsWith(prefix))
    let excess = matched.length - limit
    if (excess <= 0) continue
    for (const k of matched) {
      if (excess <= 0) break
      if (protectedKeys?.has(k)) continue
      if (!next) next = { ...data }
      delete next[k]
      excess -= 1
    }
  }
  return next ?? data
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

function touchDataKey(key: string): void {
  set((st) => {
    if (!(key in st.data)) return st
    const { [key]: value, ...rest } = st.data
    return { data: { ...rest, [key]: value } }
  })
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
  data: read<Record<string, Answer>>(CACHE, {}),
  loading: {},
  filters: NO_FILTERS,
  selected: null,
  limits: {},
  seen: read<Record<string, string>>(SEEN, {}),
  mine: read<boolean>(MINE, false) === true,
  panelPr: null,
  panelHistory: [],
}))

const get = useInbox.getState
const set = useInbox.setState

share('pull-requests', useInbox, { keys: ['seen', 'mine'] })

export const keyOf = (op: GithubOp): string =>
  op.op === 'inbox'
    ? `inbox:${op.state}`
    : op.op === 'repo'
      ? repoKey(op.root, op.state, op.mine)
      : `${op.op === 'act' || op.op === 'comment' ? 'view' : op.op}:${op.repo}#${op.number}`

export const repoKey = (root: string, state: string, mine = false): string =>
  `repo:${root}#${state}${mine ? ':mine' : ''}`
export const viewKey = (repo: string, number: number): string => `view:${repo}#${number}`
export const checksKey = (repo: string, number: number): string => `checks:${repo}#${number}`
export const diffKey = (repo: string, number: number): string => `diff:${repo}#${number}`

interface FetchOptions {
  keepOnError?: boolean
  notifyOnError?: boolean
}

let generation = 0
let persistInboxCache = true
const pendingReads = new Map<string, { op: GithubOp; options: FetchOptions }>()

export function resetInboxCache(persistCache = true): void {
  generation += 1
  persistInboxCache = persistCache
  pendingReads.clear()
  set({
    data: {},
    loading: {},
    selected: null,
    limits: {},
    panelPr: null,
    panelHistory: [],
  })
}

async function requestOp(op: GithubOp): Promise<Answer> {
  if (useApp.getState().conn.status !== 'open') return { ok: false, error: 'Not connected' }
  try {
    const value = await client.request('github.run.request', op, op.op === 'act' ? 150_000 : 90_000)
    return { ok: true, value }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

export async function fetchOp(op: GithubOp, options: FetchOptions = {}): Promise<boolean> {
  const key = keyOf(op)
  const isRead = op.op === 'inbox' || op.op === 'repo' || op.op === 'view' || op.op === 'checks' || op.op === 'diff'
  if (isRead && useApp.getState().conn.status === 'connecting') {
    pendingReads.set(key, { op, options })
    return false
  }
  if (isRead && get().loading[key]) return false
  const gen = generation
  set((st) => ({ loading: { ...st.loading, [key]: true } }))
  const answer = await requestOp(op)
  if (gen !== generation) return false
  set((st) => {
    const hadOk = st.data[key]?.ok === true
    const keepCached = !answer.ok && hadOk && (options.keepOnError || op.op === 'act' || op.op === 'comment')
    const { [key]: existing, ...rest } = st.data
    const merged = {
      ...rest,
      [key]: keepCached && existing ? existing : answer,
    }
    const data = pruneInboxData(merged, protectedPrKeys(st))
    if (keepCached && (options.notifyOnError || op.op === 'act' || op.op === 'comment')) {
      notify(answer.error, 'error')
    }
    return { data, loading: { ...st.loading, [key]: false } }
  })
  if (persistInboxCache && key.startsWith('inbox:') && answer.ok) {
    const kept = Object.fromEntries(Object.entries(get().data).filter(([k, v]) => k.startsWith('inbox:') && v.ok))
    write(CACHE, kept)
  }
  return answer.ok
}

onConnected(() => {
  const queued = [...pendingReads.values()]
  pendingReads.clear()
  for (const { op, options } of queued) void fetchOp(op, options)
  const view = useApp.getState().view
  if (view.kind === 'page' && view.page === 'inbox' && !queued.some(({ op }) => op.op === 'inbox')) {
    refreshInbox()
  }
})

const roots = () => Object.values(useApp.getState().projects).map((p) => p.rootPath)

export function refreshInbox(): void {
  for (const state of statesOf(get().filters))
    void fetchOp(
      { op: 'inbox', roots: roots(), state, limit: get().limits[state] ?? INBOX_PAGE },
      { keepOnError: true },
    )
}

export function setFilters(f: (old: Filters) => Filters): void {
  set((st) => ({ filters: f(st.filters) }))
  for (const state of statesOf(get().filters)) {
    const key = `inbox:${state}`
    if (!get().data[key] && !get().loading[key])
      void fetchOp({ op: 'inbox', roots: roots(), state, limit: get().limits[state] ?? INBOX_PAGE })
  }
}

export function setInboxQuery(query: string): void {
  set((st) => ({ filters: { ...st.filters, query } }))
}

export function inboxItems(st: Pick<InboxState, 'data' | 'filters'> = get()): InboxItem[] {
  const out: InboxItem[] = []
  for (const state of statesOf(st.filters)) {
    const a = st.data[`inbox:${state}`]
    if (!a?.ok) continue
    for (const item of inboxOf(a.value).items) {
      const it = item.state ? item : { ...item, state }
      if (!out.some((i) => i.repo === it.repo && i.number === it.number)) out.push(it)
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export const unseen = (seen: Record<string, string>, item: InboxItem): boolean => {
  const at = seen[`${item.repo}#${item.number}`]
  return !at || at < item.updatedAt
}

export function markSeen(items: InboxItem[]): void {
  set((st) => {
    const seen = { ...st.seen }
    for (const i of items) seen[`${i.repo}#${i.number}`] = i.updatedAt
    write(SEEN, seen)
    return { seen }
  })
}

export function refreshPullRequest(
  repo: string,
  number: number,
  options: { diff?: boolean; notifyOnError?: boolean } = {},
): void {
  void fetchOp({ op: 'view', repo, number }, { keepOnError: true, notifyOnError: options.notifyOnError })
  void fetchOp({ op: 'checks', repo, number }, { keepOnError: true })
  if (options.diff) {
    void fetchOp({ op: 'diff', repo, number }, { keepOnError: true, notifyOnError: options.notifyOnError })
  }
}

export function loadPullRequestDiff(repo: string, number: number, force = false): void {
  const key = diffKey(repo, number)
  if (!force && get().data[key]?.ok) {
    touchDataKey(key)
    return
  }
  void fetchOp({ op: 'diff', repo, number }, { keepOnError: force, notifyOnError: force })
}

export function select(repo: string, number: number): void {
  const now = get().selected
  if (now && now[0] === repo && now[1] === number) return
  set({ selected: [repo, number] })
  refreshPullRequest(repo, number)
}

export function act(repo: string, number: number, action: PrAction): void {
  void fetchOp({ op: 'act', repo, number, action }).then((ok) => {
    if (!ok) return
    void fetchOp({ op: 'checks', repo, number }, { keepOnError: true })
    if (STATES.some((s) => get().data[`inbox:${s}`]?.ok)) refreshInbox()
  })
}

export function commentOnPr(repo: string, number: number, body: string): Promise<boolean> {
  return fetchOp({ op: 'comment', repo, number, body })
}

export function localRoot(repo: string): string | undefined {
  for (const state of STATES) {
    const a = get().data[`inbox:${state}`]
    if (!a?.ok) continue
    const { local } = inboxOf(a.value)
    const found = Object.entries(local).find(([r]) => r.toLowerCase() === repo.toLowerCase())
    if (found) return found[1]
  }
  return undefined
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

export function refreshRepoPrs(root: string, state: string, mine = false): void {
  void fetchOp({ op: 'repo', root, state, limit: INBOX_PAGE, mine }, { keepOnError: true })
}

export function setMine(mine: boolean): void {
  set({ mine })
  write(MINE, mine)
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
