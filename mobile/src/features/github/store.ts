import * as SecureStore from 'expo-secure-store'
import { create } from 'zustand'
import { createGithubStore, emptyGithubCore, type GithubCoreState, type GithubTransport } from '@aries/core/githubStore'
import {
  checksKey,
  diffKey,
  type GithubAnswer,
  type GithubOp,
  inboxKey,
  type PrAction,
  repoKey,
  viewKey,
} from '@aries/core/pr'
import { session } from '@/lib/app'
import { notify } from '@/lib/notice'

export { checksKey, diffKey, inboxKey, viewKey }
export type { GithubOp, GithubTransport }

export type Answer = GithubAnswer

export type InboxState = 'open' | 'merged' | 'closed'

export interface InboxFilter {
  state: InboxState
  drafts: boolean
}

interface GitHub extends GithubCoreState {
  filter: InboxFilter
}

export const useGitHub = create<GitHub>(() => ({
  ...emptyGithubCore(),
  filter: { state: 'open', drafts: false },
}))

export const MAX_GITHUB_ENTRIES = 40

const MINE_KEY = 'aries.githubMine'
const get = useGitHub.getState

const getRoots = (): string[] =>
  Object.values(session()?.store.getState().projects ?? {})
    .map((p) => p.rootPath)
    .filter(Boolean)

const gh = createGithubStore({
  store: useGitHub,
  getRoots,
  notify,
  validateMine: true,
  cachePolicy: { kind: 'lru', maxEntries: MAX_GITHUB_ENTRIES },
  storage: {
    loadMineAsync: async () => (await SecureStore.getItemAsync(MINE_KEY)) === 'true',
    saveMine: (mine) => {
      SecureStore.setItemAsync(MINE_KEY, String(mine)).catch(() => {})
    },
  },
  postActRefreshDelayMs: 4000,
  activeInboxStates: () => [get().filter.state],
  shouldRefreshRepoKey: (_key, parsed) => parsed.state === get().filter.state && parsed.mine === get().mine,
})

export const setGithubTransport = (next: GithubTransport | null): void => gh.setTransport(next)
export const clearGitHubCache = (): void => gh.reset()

export const listKey = (state: InboxState, root?: string, mine = false): string =>
  root ? repoKey(root, state, mine) : inboxKey(state)

const shownKey = (state: InboxState, root?: string): string => listKey(state, root, get().mine)

export const inboxLimit = (state: InboxState, root?: string): number => gh.limitFor(shownKey(state, root))

const fetchState = (state: InboxState, root?: string): Promise<boolean> =>
  root ? gh.loadRepo(root, state) : gh.loadInbox(state)

export function inboxOpened(root?: string): void {
  if (root) void gh.ensureMineLoaded().then(() => fetchState(get().filter.state, root))
  else void fetchState(get().filter.state)
}

export function setMine(mine: boolean, root: string): void {
  gh.setMine(mine, () => {
    const { state } = get().filter
    const key = shownKey(state, root)
    if (!get().data[key]?.ok && !get().loading[key]) void fetchState(state, root)
  })
}

export const refreshInbox = (root?: string): void => {
  void fetchState(get().filter.state, root)
}

export function setInboxFilter(filter: InboxFilter, root?: string): void {
  useGitHub.setState({ filter })
  const key = shownKey(filter.state, root)
  if (!get().data[key] && !get().loading[key]) void fetchState(filter.state, root)
}

export function inboxLoadMore(root?: string): void {
  const { state } = get().filter
  const { mine } = get()
  const key = listKey(state, root, mine)
  void gh.loadMore(key, (limit) =>
    root ? { op: 'repo', root, state, limit, mine } : { op: 'inbox', roots: getRoots(), state, limit },
  )
}

export function refreshPullRequest(repo: string, number: number): void {
  void gh.loadPullRequest(repo, number, { keepOnError: true })
  void gh.loadChecks(repo, number, { keepOnError: true })
}

export const loadDiff = (repo: string, number: number, again = false): void => {
  void gh.loadDiff(repo, number, again)
}

export async function pullRequestAct(repo: string, number: number, action: PrAction): Promise<void> {
  await gh.act(repo, number, action)
}

export const commentOnPr = (repo: string, number: number, body: string): Promise<boolean> =>
  gh.comment(repo, number, body)
