// GitHub's answers, kept by their op's key while the app runs (shown at
// once the next time a page opens, while they are asked for again), the
// keys being asked for, the inbox's filter and how many of each state it
// asks for. As `src/store.rs`'s GitHub part.

import { create } from 'zustand'
import { session } from '@/lib/app'
import { notify } from '@/lib/notice'
import {
  actOnPullRequest,
  commentOnPullRequest,
  fetchChecks,
  fetchDiff,
  fetchInbox,
  fetchPullRequest,
  type PrAction,
} from './api'
import { INBOX_MAX, INBOX_PAGE } from './model'

type Json = Record<string, unknown>

export type Answer = { ok: true; data: Json } | { ok: false; error: string }

export type InboxState = 'open' | 'merged' | 'closed'

export interface InboxFilter {
  state: InboxState
  /** The open ones that are drafts, alone. */
  drafts: boolean
}

interface GitHub {
  data: Record<string, Answer>
  loading: Record<string, boolean>
  filter: InboxFilter
  limits: Partial<Record<InboxState, number>>
}

export const useGitHub = create<GitHub>(() => ({
  data: {},
  loading: {},
  filter: { state: 'open', drafts: false },
  limits: {},
}))

const get = useGitHub.getState
const set = useGitHub.setState

async function fetchInto(key: string, asked: () => Promise<Json>, { keepOnError = false } = {}): Promise<boolean> {
  set((s) => ({ loading: { ...s.loading, [key]: true } }))
  try {
    const data = await asked()
    set((s) => ({ data: { ...s.data, [key]: { ok: true, data } } }))
    return true
  } catch (error) {
    const message = (error as Error).message
    // An action that failed keeps the pull request shown: its error is said.
    if (keepOnError && get().data[key]?.ok) notify(message, 'error')
    else set((s) => ({ data: { ...s.data, [key]: { ok: false, error: message } } }))
    return false
  } finally {
    set((s) => ({ loading: { ...s.loading, [key]: false } }))
  }
}

export const inboxKey = (state: InboxState): string => `inbox:${state}`
export const viewKey = (repo: string, number: number): string => `view:${repo}#${number}`
export const checksKey = (repo: string, number: number): string => `checks:${repo}#${number}`
export const diffKey = (repo: string, number: number): string => `diff:${repo}#${number}`

/** The project folders on the computer, for the inbox to match to repositories. */
function roots(): string[] {
  const projects = session()?.store.getState().projects ?? {}
  return Object.values(projects)
    .map((p) => p.rootPath)
    .filter(Boolean)
}

export const inboxLimit = (state: InboxState): number => get().limits[state] ?? INBOX_PAGE

function fetchState(state: InboxState): Promise<boolean> {
  return fetchInto(inboxKey(state), () => fetchInbox(state, inboxLimit(state), roots()))
}

let prefetched = false

/** The inbox opened: its state asked for again, then (once a run) the others, so a switch shows them at once. */
export function inboxOpened(): void {
  const current = get().filter.state
  void fetchState(current)
  if (!prefetched) {
    prefetched = true
    for (const state of ['open', 'merged', 'closed'] as const) if (state !== current) void fetchState(state)
  }
}

export function refreshInbox(): void {
  void fetchState(get().filter.state)
}

export function setInboxFilter(filter: InboxFilter): void {
  set({ filter })
  if (!get().data[inboxKey(filter.state)] && !get().loading[inboxKey(filter.state)]) void fetchState(filter.state)
}

/** The next page of the filter's state. */
export function inboxLoadMore(): void {
  const state = get().filter.state
  set((s) => ({ limits: { ...s.limits, [state]: Math.min(inboxLimit(state) + INBOX_PAGE, INBOX_MAX) } }))
  void fetchState(state)
}

/** Asks for the pull request and its checks again (its diff when its Code is opened). */
export function refreshPullRequest(repo: string, number: number): void {
  void fetchInto(viewKey(repo, number), () => fetchPullRequest(repo, number), { keepOnError: true })
  void fetchInto(checksKey(repo, number), () => fetchChecks(repo, number), { keepOnError: true })
}

export function loadDiff(repo: string, number: number, again = false): void {
  const key = diffKey(repo, number)
  if (!again && (get().data[key] || get().loading[key])) return
  void fetchInto(key, () => fetchDiff(repo, number))
}

/** Does `action` to the pull request; its page shows it as it is after. */
export async function pullRequestAct(repo: string, number: number, action: PrAction): Promise<void> {
  const ok = await fetchInto(viewKey(repo, number), () => actOnPullRequest(repo, number, action), { keepOnError: true })
  if (!ok) return
  // What its checks and the inbox say may change with it.
  setTimeout(() => {
    void fetchInto(checksKey(repo, number), () => fetchChecks(repo, number), { keepOnError: true })
    if (Object.keys(get().data).some((k) => k.startsWith('inbox:'))) refreshInbox()
  }, 4000)
}

/** Comments `body` on the pull request; true once it is there. */
export function commentOnPr(repo: string, number: number, body: string): Promise<boolean> {
  return fetchInto(viewKey(repo, number), () => commentOnPullRequest(repo, number, body), { keepOnError: true })
}
