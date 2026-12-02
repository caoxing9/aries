// GitHub's answers, kept by their op's key while the app runs (shown at
// once the next time a page opens, while they are asked for again), the
// keys being asked for, the inbox's filter and how many of each state it
// asks for. A list is the inbox (those that involve the user, everywhere) or
// one project's (`root`: its folder, the repository it pushes to). As
// `src/store.rs`'s GitHub part. GitHub is asked once per list shown, never
// ahead: `gh`'s search is rate-limited.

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
  fetchRepoPulls,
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
  /** How many of a list's state it asks for, by `listKey`. */
  limits: Record<string, number>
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
/** The inbox's list in `state`, or with `root` that project's. */
export const listKey = (state: InboxState, root?: string): string => (root ? `repo:${root}:${state}` : inboxKey(state))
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

export const inboxLimit = (state: InboxState, root?: string): number => get().limits[listKey(state, root)] ?? INBOX_PAGE

function fetchState(state: InboxState, root?: string): Promise<boolean> {
  const limit = inboxLimit(state, root)
  return fetchInto(listKey(state, root), () =>
    root ? fetchRepoPulls(state, limit, root) : fetchInbox(state, limit, roots()),
  )
}

/** A list opened: its state asked for again (the others when switched to: `gh` is rate-limited). */
export function inboxOpened(root?: string): void {
  void fetchState(get().filter.state, root)
}

export function refreshInbox(root?: string): void {
  void fetchState(get().filter.state, root)
}

export function setInboxFilter(filter: InboxFilter, root?: string): void {
  set({ filter })
  const key = listKey(filter.state, root)
  if (!get().data[key] && !get().loading[key]) void fetchState(filter.state, root)
}

/** The next page of the filter's state. */
export function inboxLoadMore(root?: string): void {
  const state = get().filter.state
  const key = listKey(state, root)
  set((s) => ({ limits: { ...s.limits, [key]: Math.min(inboxLimit(state, root) + INBOX_PAGE, INBOX_MAX) } }))
  void fetchState(state, root)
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
    const state = get().filter.state
    if (Object.keys(get().data).some((k) => k.startsWith('inbox:'))) refreshInbox()
    // The projects' lists open this run, in the state shown.
    for (const key of Object.keys(get().data)) {
      const m = /^repo:(.*):(open|merged|closed)$/.exec(key)
      if (m && m[2] === state) refreshInbox(m[1])
    }
  }, 4000)
}

/** Comments `body` on the pull request; true once it is there. */
export function commentOnPr(repo: string, number: number, body: string): Promise<boolean> {
  return fetchInto(viewKey(repo, number), () => commentOnPullRequest(repo, number, body), { keepOnError: true })
}
