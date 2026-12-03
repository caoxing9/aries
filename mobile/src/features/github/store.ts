// GitHub's answers, kept by their op's key while the app runs (shown at
// once the next time a page opens, while they are asked for again), the
// keys being asked for, the inbox's filter and how many of each state it
// asks for. A list is the inbox (those that involve the user, everywhere) or
// one project's (`root`: its folder, the repository it pushes to). As
// `src/store.rs`'s GitHub part. GitHub is asked once per list shown, never
// ahead: `gh`'s search is rate-limited.

import * as SecureStore from 'expo-secure-store'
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
  /** A project's list shows only the pull requests the user opened. */
  mine: boolean
  /** How many of a list's state it asks for, by `listKey`. */
  limits: Record<string, number>
}

export const useGitHub = create<GitHub>(() => ({
  data: {},
  loading: {},
  filter: { state: 'open', drafts: false },
  mine: false,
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
/** The inbox's list in `state`, or with `root` that project's (`mine`: the user's of them). */
export const listKey = (state: InboxState, root?: string, mine = false): string =>
  root ? `repo:${root}:${state}${mine ? ':mine' : ''}` : inboxKey(state)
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

/** The key of the list shown: with `mine` as it is now. */
const shownKey = (state: InboxState, root?: string): string => listKey(state, root, get().mine)

export const inboxLimit = (state: InboxState, root?: string): number =>
  get().limits[shownKey(state, root)] ?? INBOX_PAGE

function fetchState(state: InboxState, root?: string): Promise<boolean> {
  const limit = inboxLimit(state, root)
  const { mine } = get()
  return fetchInto(shownKey(state, root), () =>
    root ? fetchRepoPulls(state, limit, root, mine) : fetchInbox(state, limit, roots()),
  )
}

const MINE_KEY = 'aries.githubMine'

let mineRead: Promise<void> | null = null

/** `mine` as it was left, read once. */
function loadMine(): Promise<void> {
  mineRead ??= SecureStore.getItemAsync(MINE_KEY)
    .then((saved) => {
      if (saved === 'true') set({ mine: true })
    })
    .catch(() => {})
  return mineRead
}

/** A list opened: its state asked for again (the others when switched to: `gh` is rate-limited). */
export function inboxOpened(root?: string): void {
  if (root) void loadMine().then(() => fetchState(get().filter.state, root))
  else void fetchState(get().filter.state)
}

/** Whether a project's list shows only the user's own; kept for every project and the next launch. */
export function setMine(mine: boolean, root: string): void {
  set({ mine })
  SecureStore.setItemAsync(MINE_KEY, String(mine)).catch(() => {})
  const { state } = get().filter
  const key = shownKey(state, root)
  if (!get().data[key]?.ok && !get().loading[key]) void fetchState(state, root)
}

export function refreshInbox(root?: string): void {
  void fetchState(get().filter.state, root)
}

export function setInboxFilter(filter: InboxFilter, root?: string): void {
  set({ filter })
  const key = shownKey(filter.state, root)
  if (!get().data[key] && !get().loading[key]) void fetchState(filter.state, root)
}

/** The next page of the filter's state. */
export function inboxLoadMore(root?: string): void {
  const state = get().filter.state
  const key = shownKey(state, root)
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
    // The projects' lists open this run, in the state shown (and whose).
    for (const key of Object.keys(get().data)) {
      const m = /^repo:(.*):(open|merged|closed)(:mine)?$/.exec(key)
      if (m && key === shownKey(state, m[1])) refreshInbox(m[1])
    }
  }, 4000)
}

/** Comments `body` on the pull request; true once it is there. */
export function commentOnPr(repo: string, number: number, body: string): Promise<boolean> {
  return fetchInto(viewKey(repo, number), () => commentOnPullRequest(repo, number, body), { keepOnError: true })
}
