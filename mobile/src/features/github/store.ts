import * as SecureStore from 'expo-secure-store'
import { create } from 'zustand'
import { session } from '@/lib/app'
import { notify } from '@/lib/notice'
import { INBOX_MAX, INBOX_PAGE, type PrAction } from '@aries/core/pr'
import {
  actOnPullRequest,
  commentOnPullRequest,
  fetchChecks,
  fetchDiff,
  fetchInbox,
  fetchPullRequest,
  fetchRepoPulls,
} from './api'

type Json = Record<string, unknown>

export type Answer = { ok: true; data: Json } | { ok: false; error: string }

export type InboxState = 'open' | 'merged' | 'closed'

export interface InboxFilter {
  state: InboxState
  drafts: boolean
}

interface GitHub {
  data: Record<string, Answer>
  loading: Record<string, boolean>
  filter: InboxFilter
  mine: boolean
  limits: Record<string, number>
}

export const useGitHub = create<GitHub>(() => ({
  data: {},
  loading: {},
  filter: { state: 'open', drafts: false },
  mine: false,
  limits: {},
}))

export const MAX_GITHUB_ENTRIES = 40

const get = useGitHub.getState
const set = useGitHub.setState
const dataOrder = new Set<string>()
let generation = 0

function touchData(key: string): void {
  dataOrder.delete(key)
  dataOrder.add(key)
}

function writeData(key: string, answer: Answer): void {
  touchData(key)
  set((s) => {
    const data = { ...s.data, [key]: answer }
    let limits = s.limits
    while (dataOrder.size > MAX_GITHUB_ENTRIES) {
      const oldest = dataOrder.values().next().value
      if (oldest === undefined) break
      dataOrder.delete(oldest)
      delete data[oldest]
      if (oldest in limits) {
        if (limits === s.limits) limits = { ...s.limits }
        delete limits[oldest]
      }
    }
    return limits === s.limits ? { data } : { data, limits }
  })
}

export function clearGitHubCache(): void {
  generation += 1
  dataOrder.clear()
  set({ data: {}, loading: {}, limits: {} })
}

async function fetchInto(key: string, asked: () => Promise<Json>, { keepOnError = false } = {}): Promise<boolean> {
  const gen = generation
  set((s) => ({ loading: { ...s.loading, [key]: true } }))
  try {
    const data = await asked()
    if (gen !== generation) return false
    writeData(key, { ok: true, data })
    return true
  } catch (error) {
    if (gen !== generation) return false
    const message = (error as Error).message
    if (keepOnError && get().data[key]?.ok) notify(message, 'error')
    else writeData(key, { ok: false, error: message })
    return false
  } finally {
    if (gen === generation) {
      set((s) => {
        if (!(key in s.loading)) return s
        const { [key]: _gone, ...loading } = s.loading
        return { loading }
      })
    }
  }
}

export const inboxKey = (state: InboxState): string => `inbox:${state}`
export const listKey = (state: InboxState, root?: string, mine = false): string =>
  root ? `repo:${root}:${state}${mine ? ':mine' : ''}` : inboxKey(state)
export const viewKey = (repo: string, number: number): string => `view:${repo}#${number}`
export const checksKey = (repo: string, number: number): string => `checks:${repo}#${number}`
export const diffKey = (repo: string, number: number): string => `diff:${repo}#${number}`

function roots(): string[] {
  const projects = session()?.store.getState().projects ?? {}
  return Object.values(projects)
    .map((p) => p.rootPath)
    .filter(Boolean)
}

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

function loadMine(): Promise<void> {
  mineRead ??= SecureStore.getItemAsync(MINE_KEY)
    .then((saved) => {
      if (saved === 'true') set({ mine: true })
    })
    .catch(() => {})
  return mineRead
}

export function inboxOpened(root?: string): void {
  if (root) void loadMine().then(() => fetchState(get().filter.state, root))
  else void fetchState(get().filter.state)
}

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

export function inboxLoadMore(root?: string): void {
  const state = get().filter.state
  const key = shownKey(state, root)
  set((s) => ({ limits: { ...s.limits, [key]: Math.min(inboxLimit(state, root) + INBOX_PAGE, INBOX_MAX) } }))
  void fetchState(state, root)
}

export function refreshPullRequest(repo: string, number: number): void {
  void fetchInto(viewKey(repo, number), () => fetchPullRequest(repo, number), { keepOnError: true })
  void fetchInto(checksKey(repo, number), () => fetchChecks(repo, number), { keepOnError: true })
}

export function loadDiff(repo: string, number: number, again = false): void {
  const key = diffKey(repo, number)
  if (!again && get().data[key]) {
    touchData(key)
    return
  }
  if (!again && get().loading[key]) return
  void fetchInto(key, () => fetchDiff(repo, number))
}

export async function pullRequestAct(repo: string, number: number, action: PrAction): Promise<void> {
  const ok = await fetchInto(viewKey(repo, number), () => actOnPullRequest(repo, number, action), { keepOnError: true })
  if (!ok) return
  setTimeout(() => {
    void fetchInto(checksKey(repo, number), () => fetchChecks(repo, number), { keepOnError: true })
    const state = get().filter.state
    if (Object.keys(get().data).some((k) => k.startsWith('inbox:'))) refreshInbox()
    for (const key of Object.keys(get().data)) {
      const m = /^repo:(.*):(open|merged|closed)(:mine)?$/.exec(key)
      if (m && key === shownKey(state, m[1])) refreshInbox(m[1])
    }
  }, 4000)
}

export function commentOnPr(repo: string, number: number, body: string): Promise<boolean> {
  return fetchInto(viewKey(repo, number), () => commentOnPullRequest(repo, number, body), { keepOnError: true })
}
