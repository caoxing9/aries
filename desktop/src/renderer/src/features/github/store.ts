// GitHub pull requests state and navigation: the inbox cache, individual PR
// view/checks/diff cache (stale-while-revalidate), the right explorer's
// dynamic PR panel with PR-to-PR back history, and opening PR links from
// anywhere in the app. Pure state (no React UI imports), so Markdown and
// timeline components can import it without circular dependencies.

import { create } from 'zustand'
import type { PullRequestRef, PullRequestTab } from '@aries/core/github'
import { notify, openAgent, setDraft, showNewWorkspace, showPage, useApp } from '@/store/app'
import { share } from '@/store/share'
import { closeExplorerTab, EXPLORER_FITS, openPanel } from '@/store/layout'
import type { GithubOp } from '../../../../shared/github'
import { viewOf } from '../composer/editor'
import { INBOX_PAGE, inboxOf, type InboxItem, STATES } from '../pages/github'
import { closePane, showPane, usePanes } from '../tabs/store'

type Json = Record<string, unknown>

export const PR_PANEL = 'pull-request'

export interface Filters {
  /** Open, draft, merged, closed. */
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

export type Answer = { ok: true; value: Json } | { ok: false; error: string }

export interface OpenPrTarget {
  repo: string
  number: number
  /** Original clicked URL (preserves `#issuecomment-…` anchors / query params for browser fallback). */
  url?: string
  /** Initial tab inferred from `/files` or `/checks` in the URL. */
  tab?: PullRequestTab
  /** Active conversation id when opened from chat, so Ask / Fix with agent fills its composer. */
  agentId?: string
  /** Active workspace id when opened from a workspace (including a draft conversation). */
  workspaceId?: string
  /** Monotonic stamp so re-clicking the same PR (e.g. with `/files`) still updates tab and refreshes. */
  openedAt: number
}

interface InboxState {
  data: Record<string, Answer>
  loading: Record<string, boolean>
  filters: Filters
  selected: [string, number] | null
  limits: Record<string, number>
  /** `repo#number` → its `updatedAt` when last seen: one updated since is new again. */
  seen: Record<string, string>
  /** The right explorer's list shows only the pull requests the user opened. */
  mine: boolean
  /** The pull request currently shown in the right explorer panel. */
  panelPr: OpenPrTarget | null
  /** Previous PRs viewed in the right explorer panel (for PR-to-PR back navigation). */
  panelHistory: OpenPrTarget[]
}

const CACHE = 'aries.github-inbox'
const SEEN = 'aries.github-seen'
const MINE = 'aries.github-mine'
const MAX_HISTORY = 20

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

/** A project folder's own pull requests, in one state (`open`, `merged`, `closed`, `all`); `mine`: the user's of them. */
export const repoKey = (root: string, state: string, mine = false): string =>
  `repo:${root}#${state}${mine ? ':mine' : ''}`
export const viewKey = (repo: string, number: number): string => `view:${repo}#${number}`
export const checksKey = (repo: string, number: number): string => `checks:${repo}#${number}`
export const diffKey = (repo: string, number: number): string => `diff:${repo}#${number}`

interface FetchOptions {
  /** Preserve an already-loaded `ok` entry if this refresh fails. */
  keepOnError?: boolean
  /** Show an error toast when a refresh fails while keeping cached data. */
  notifyOnError?: boolean
}

export async function fetchOp(op: GithubOp, options: FetchOptions = {}): Promise<boolean> {
  const key = keyOf(op)
  const isRead = op.op === 'inbox' || op.op === 'repo' || op.op === 'view' || op.op === 'checks' || op.op === 'diff'
  if (isRead && get().loading[key]) return false
  set((st) => ({ loading: { ...st.loading, [key]: true } }))
  const answer: Answer =
    typeof window !== 'undefined' && window.aries?.github
      ? await window.aries.github(op)
      : { ok: false, error: 'GitHub is not available here' }
  set((st) => {
    const hadOk = st.data[key]?.ok === true
    const keepCached = !answer.ok && hadOk && (options.keepOnError || op.op === 'act' || op.op === 'comment')
    const data = {
      ...st.data,
      [key]: keepCached ? st.data[key] : answer,
    }
    if (keepCached && (options.notifyOnError || op.op === 'act' || op.op === 'comment')) {
      notify(answer.error, 'error')
    }
    return { data, loading: { ...st.loading, [key]: false } }
  })
  if (key.startsWith('inbox:') && answer.ok) {
    const kept = Object.fromEntries(Object.entries(get().data).filter(([k, v]) => k.startsWith('inbox:') && v.ok))
    write(CACHE, kept)
  }
  return answer.ok
}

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

/**
 * Fetches (or silently refreshes) a PR's metadata and checks.
 * Uses stale-while-revalidate so cached PRs render immediately and update in place.
 */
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

/** Loads a PR's diff on demand (or forces a refresh when `force` is true). */
export function loadPullRequestDiff(repo: string, number: number, force = false): void {
  const key = diffKey(repo, number)
  if (!force && get().data[key]?.ok) return
  void fetchOp({ op: 'diff', repo, number }, { keepOnError: force, notifyOnError: force })
}

export function select(repo: string, number: number): void {
  const now = get().selected
  if (now && now[0] === repo && now[1] === number) return
  set({ selected: [repo, number] })
  refreshPullRequest(repo, number)
}

export function act(repo: string, number: number, action: string): void {
  // What its checks and the inbox say may change with it, once it is done.
  void fetchOp({ op: 'act', repo, number, action }).then((ok) => {
    if (!ok) return
    void fetchOp({ op: 'checks', repo, number }, { keepOnError: true })
    if (STATES.some((s) => get().data[`inbox:${s}`]?.ok)) refreshInbox()
  })
}

export function commentOnPr(repo: string, number: number, body: string): Promise<boolean> {
  return fetchOp({ op: 'comment', repo, number, body })
}

/** The project folder here of `repo`, as the inbox found it. */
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

/**
 * "Fix with agent" and "Ask": when opened from an active conversation, inserts
 * the prompt into that conversation's composer and focuses it; otherwise starts
 * a new conversation in the repository's local project (if known).
 */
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

/** Opens pull request `repo#number` on a page of its own; `agent`: the conversation it was opened from. */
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

/**
 * Opens a GitHub pull request link inside Aries, picking the best container for
 * the current view:
 * - In Inbox: selects it directly when visible in the list, else opens the standalone PR page.
 * - In a workspace: opens in the right Explorer PR panel beside the chat (or updates an active PR tab;
 *   falls back to a workspace tab when the window is too narrow for the Explorer).
 * - Elsewhere (Settings, Release Notes, Home, standalone PR page): opens the standalone PR page.
 */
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

    // If a PR tab is already open in the workspace main area, navigate it in place.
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

/** Promotes the right Explorer's PR panel into a full-width workspace tab. */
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

/** Moves a workspace PR tab back into the right Explorer panel beside the conversation. */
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

/** Refreshes the pull requests of the GitHub repository project folder `root` pushes to. */
export function refreshRepoPrs(root: string, state: string, mine = false): void {
  void fetchOp({ op: 'repo', root, state, limit: INBOX_PAGE, mine }, { keepOnError: true })
}

/** Whether the right Explorer lists only the user's own pull requests; kept for every folder and the next launch. */
export function setMine(mine: boolean): void {
  set({ mine })
  write(MINE, mine)
}

/** Shows pull request `repo#number` in the right Explorer panel, picked from its list. */
export function showPrInPanel(
  pr: { repo: string; number: number; url?: string },
  opts: { agentId?: string; workspaceId?: string } = {},
): void {
  set({ panelPr: { ...pr, ...opts, openedAt: Date.now() }, panelHistory: [] })
  refreshPullRequest(pr.repo, pr.number)
}

/** Back from a PR in the right Explorer panel to the folder's list. */
export function closePrInPanel(): void {
  set({ panelPr: null, panelHistory: [] })
}

/** Navigates back to the previous PR viewed in the right Explorer panel. */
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

/** Whether a pull request in the inbox changed since it was seen (the sidebar's More dot). */
export function useInboxUnseen(): boolean {
  return useInbox((st) => inboxItems(st).some((i) => unseen(st.seen, i)))
}
