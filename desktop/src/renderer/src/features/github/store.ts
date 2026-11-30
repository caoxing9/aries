// GitHub's answers by their op's key (as the NSH app's `store.rs` keeps
// them: `inbox:<state>`, `view:<repo>#<n>`, `diff:…`, `checks:…`), the ones
// being asked for, the inbox's filters, the pull request picked, the ones
// seen, and what the pages do: ask, act, comment, fix with an agent.

import { create } from 'zustand'
import type { GithubOp } from '../../../../shared/bridge'
import { notify, setDraft, showNewWorkspace, showPage, openAgent, useApp } from '@/store/app'
import {
  type Action,
  type DeskInbox,
  deskItems,
  INBOX_MAX,
  INBOX_PAGE,
  type Inbox,
  inboxOf,
  type InboxItem,
  localOf,
  noFilters,
  seenKey,
  type State,
  STATES,
  statesOf,
} from './model'

export type Answer = { ok: true; value: Record<string, unknown> } | { ok: false; error: string }

interface GithubState {
  data: Record<string, Answer>
  loading: Record<string, true>
  filters: DeskInbox
  /** How many of each state the inbox asks for ("Load more"). */
  limits: Partial<Record<State, number>>
  /** The pull request picked in the inbox, shown beside its list. */
  selected: { repo: string; number: number } | null
  /** `repo#number` → its `updatedAt` when last seen; `null` until read. */
  seen: Record<string, string> | null
}

export const useGithub = create<GithubState>(() => ({ data: {}, loading: {}, filters: noFilters(), limits: {}, selected: null, seen: null }))

const set = useGithub.setState
const get = useGithub.getState

/** Where an op's answer is kept (an action's and a comment's: the pull request as it is after). */
export function keyOf(op: GithubOp): string {
  switch (op.op) {
    case 'inbox':
      return `inbox:${op.state}`
    case 'view':
    case 'act':
    case 'comment':
      return `view:${op.repo}#${op.number}`
    case 'diff':
      return `diff:${op.repo}#${op.number}`
    case 'checks':
      return `checks:${op.repo}#${op.number}`
    case 'repo_prs':
      return `repo_prs:${op.cwd}`
  }
}

/** Asks GitHub for `op` with this Mac's `gh`. */
export async function fetchOp(op: GithubOp): Promise<void> {
  const key = keyOf(op)
  set((s) => ({ loading: { ...s.loading, [key]: true } }))
  let answer: Answer
  try {
    answer = await window.sophon.github.run(op)
  } catch (error) {
    answer = { ok: false, error: (error as Error).message }
  }
  set((s) => {
    const { [key]: _, ...loading } = s.loading
    // An action that failed keeps the pull request shown: its error is said, the pull request as it was stays.
    if (!answer.ok && s.data[key]?.ok) {
      notify(answer.error, 'error')
      return { loading }
    }
    return { loading, data: { ...s.data, [key]: answer } }
  })
}

const projectRoots = (): string[] =>
  Object.values(useApp.getState().projects)
    .map((p) => p.rootPath)
    .filter(Boolean)

const limitOf = (state: State): number => get().limits[state] ?? INBOX_PAGE

function fetchInbox(state: State): void {
  void fetchOp({ op: 'inbox', roots: projectRoots(), state, limit: limitOf(state) })
}

/** The inbox's answer for `state`, when there is one. */
export function inboxAnswer(data: Record<string, Answer>, state: State): Inbox | undefined {
  const a = data[`inbox:${state}`]
  return a?.ok ? inboxOf(a.value) : undefined
}

/** The pull requests the filters ask for, the latest first. */
export function deskInboxItems(s: Pick<GithubState, 'data' | 'filters'>): InboxItem[] {
  const answers = Object.fromEntries(STATES.map((st) => [st, inboxAnswer(s.data, st)]))
  return deskItems(answers, statesOf(s.filters))
}

/** The project folder here of `repo`, as the inbox found it. */
export function localRoot(repo: string): string | undefined {
  for (const state of STATES) {
    const inbox = inboxAnswer(get().data, state)
    const root = inbox && localOf(inbox, repo)
    if (root) return root
  }
  return undefined
}

let prefetched = false

/** The inbox opened: what was kept shows at once, its states are asked for again. */
export async function inboxOpened(): Promise<void> {
  await loadSeen()
  if (!Object.keys(get().data).some((k) => k.startsWith('inbox:'))) {
    const kept = await window.sophon.github.cachedInbox().catch(() => ({}) as Record<string, unknown>)
    set((s) => {
      const data = { ...s.data }
      for (const [k, v] of Object.entries(kept)) if (k.startsWith('inbox:') && !data[k]) data[k] = { ok: true, value: v as Record<string, unknown> }
      return { data }
    })
  }
  fetchInbox('open')
  // Once a run, the other states too, so a filter's switch shows them at once.
  if (!prefetched) {
    prefetched = true
    for (const state of STATES) if (state !== 'open') fetchInbox(state)
  } else refreshDeskInbox()
}

/** Asks for the states the filters show again. */
export function refreshDeskInbox(): void {
  for (const state of statesOf(get().filters)) fetchInbox(state)
}

/** Changes the inbox's filters; the states not known yet are asked for. */
export function setFilters(change: (f: DeskInbox) => DeskInbox): void {
  set((s) => ({ filters: change(s.filters) }))
  const { data, loading } = get()
  for (const state of statesOf(get().filters)) if (!data[`inbox:${state}`] && !loading[`inbox:${state}`]) fetchInbox(state)
}

/** One more page of each state shown. */
export function loadMore(): void {
  set((s) => {
    const limits = { ...s.limits }
    for (const state of statesOf(s.filters)) limits[state] = Math.min((limits[state] ?? INBOX_PAGE) + INBOX_PAGE, INBOX_MAX)
    return { limits }
  })
  refreshDeskInbox()
}

// ------------------------------------------------------------------ seen

async function loadSeen(): Promise<void> {
  if (get().seen) return
  const seen = await window.sophon.github.seen().catch(() => ({}))
  if (!get().seen) set({ seen })
}

/** The user saw `items`, as they are now. */
export function markSeen(items: InboxItem[]): void {
  const seen = { ...(get().seen ?? {}) }
  for (const item of items) seen[seenKey(item)] = item.updatedAt
  set({ seen })
  void window.sophon.github.setSeen(seen)
}

// ------------------------------------------------------------ a pull request

/** Asks for pull request `repo#number` and its checks again (its diff when its Code opens). */
export function refreshPullRequest(repo: string, number: number): void {
  void fetchOp({ op: 'view', repo, number })
  void fetchOp({ op: 'checks', repo, number })
}

/** Shows `repo#number` beside the inbox's list (asked for the first time). */
export function selectInbox(repo: string, number: number): void {
  const s = get().selected
  if (s?.repo === repo && s.number === number) return
  set({ selected: { repo, number } })
  if (!get().data[`view:${repo}#${number}`]) refreshPullRequest(repo, number)
}

/** The diff, asked for the first time Code opens. */
export function loadDiff(repo: string, number: number): void {
  const key = `diff:${repo}#${number}`
  if (!get().data[key] && !get().loading[key]) void fetchOp({ op: 'diff', repo, number })
}

/** Does `action` to the pull request; its page shows it as it is after. */
export function act(repo: string, number: number, action: Action): void {
  void fetchOp({ op: 'act', repo, number, action })
  // What its checks and the inbox say may change with it.
  setTimeout(() => {
    void fetchOp({ op: 'checks', repo, number })
    if (Object.keys(get().data).some((k) => k.startsWith('inbox:'))) refreshDeskInbox()
  }, 4000)
}

/** Comments `body` on the pull request, as the signed-in user. */
export function comment(repo: string, number: number, body: string): void {
  void fetchOp({ op: 'comment', repo, number, body })
}

/**
 * "Fix with agent" (and "Ask"): the prompt goes into the composer of the
 * conversation the pull request was opened from, or of a new conversation
 * in the project of `root`, to read and send.
 */
export function fixWithAgent(prompt: string, agent?: string, root?: string): void {
  const app = useApp.getState()
  if (agent && app.agents[agent]) {
    setDraft(agent, prompt)
    openAgent(agent)
    return
  }
  const project = root ? Object.values(app.projects).find((p) => p.rootPath === root) : undefined
  setDraft('new', prompt)
  showNewWorkspace(project?.id)
}

/** The inbox. */
export function openInbox(): void {
  showPage('inbox')
}

/** One pull request's page; `agent`: the conversation it was opened from ("Fix with agent" writes there). */
export function openPullRequest(repo: string, number: number, agent?: string): void {
  showPage('pull-request', agent ? { repo, number: String(number), agent } : { repo, number: String(number) })
  refreshPullRequest(repo, number)
}

/** Whether a pull request of the inbox changed since it was seen: the sidebar's "…" shows a dot. */
export function useInboxUnseen(): boolean {
  return useGithub((s) => !!s.seen && deskInboxItems(s).some((i) => !(seenKey(i) in s.seen!) || s.seen![seenKey(i)] < i.updatedAt))
}
