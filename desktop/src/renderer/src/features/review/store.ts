// Code review's state: each checkout's changes (live while the Changes
// panel shows them), its git status and pull request, its commits, the
// git action running, and the review being written.

import { create } from 'zustand'
import type { Workspace } from '@/lib/model'
import { agentsOfWorkspace, client, notify, onConnected, onServiceEvent, sendMessage, useApp } from '@/store/app'
import { type DiffFile, diffFileOf, diffSetOf, errorOf, type LineComment, reviewMessage } from './diff'
import { type Commit, type CommitFile, commitsOf, type GitStatus, gitStatusOf, numstatOf, type PullRequest, pullRequestOf } from './git'

type Json = Record<string, unknown>

export interface Changes {
  loaded: boolean
  files: DiffFile[]
  tooLarge: boolean
  error?: string
}

export interface Loadable<T> {
  loading: boolean
  value?: T
  error?: string
}

export type Dialog =
  | { kind: 'commit'; cwd: string }
  | { kind: 'branch'; cwd: string }
  | { kind: 'confirm'; cwd: string; action: GitAction; title: string; detail: string; confirm: string }

interface ReviewState {
  changes: Record<string, Changes>
  status: Record<string, GitStatus>
  /** `null`: the branch has no pull request; absent: not known yet. */
  prs: Record<string, PullRequest | null>
  /** The git action running in a checkout, by its label. */
  busy: Record<string, string>
  commits: Record<string, Loadable<Commit[]>>
  /** By `cwd\0sha`. */
  commitFiles: Record<string, Loadable<CommitFile[]>>
  /** By `cwd\0sha\0path`. */
  commitDiffs: Record<string, Loadable<DiffFile>>
  /** The review being written, by checkout: its line comments and note. */
  comments: Record<string, LineComment[]>
  notes: Record<string, string>
  dialog: Dialog | null
  /** The checkout whose changes are live now (the Changes panel shows them). */
  watching: string | null
}

export const useReview = create<ReviewState>(() => ({
  changes: {},
  status: {},
  prs: {},
  busy: {},
  commits: {},
  commitFiles: {},
  commitDiffs: {},
  comments: {},
  notes: {},
  dialog: null,
  watching: null,
}))

const set = useReview.setState
const get = useReview.getState

const patch = <T>(key: keyof ReviewState, id: string, value: T) =>
  set((s) => ({ [key]: { ...(s[key] as Record<string, T>), [id]: value } }) as Partial<ReviewState>)

/** A request whose answer may carry `error: {message}` rather than fail. */
async function ask(type: string, body: Json, timeoutMs?: number): Promise<Json> {
  const payload = await client.request(type, body, timeoutMs)
  const error = errorOf(payload)
  if (error) throw new Error(error)
  return payload
}

// ---------------------------------------------------------------------------
// Changes, live

/** The checkout whose changes are watched: one at a time, as the service has it. */
let watched: string | null = null

function setChanges(cwd: string, payload: Json): void {
  const d = diffSetOf(payload)
  patch('changes', cwd, { loaded: true, files: d.files, tooLarge: d.tooLarge, error: d.error })
}

function subscribe(cwd: string): void {
  client
    .request('subscribe_checkout_diff_request', { cwd, compare: { mode: 'uncommitted' } }, 120_000)
    .then((p) => {
      if (watched === cwd) setChanges(cwd, p)
    })
    .catch((error: Error) => {
      if (watched === cwd) patch('changes', cwd, { ...(get().changes[cwd] ?? { files: [], tooLarge: false }), loaded: true, error: error.message })
    })
}

/** Watches `cwd`'s changes until the returned function is called. */
export function watchChanges(cwd: string): () => void {
  watched = cwd
  set({ watching: cwd })
  if (client.state.status === 'open') subscribe(cwd)
  return () => {
    if (watched !== cwd) return
    watched = null
    set({ watching: null })
    client.request('unsubscribe_checkout_diff_request', { subscriptionId: cwd }).catch(() => {})
  }
}

export function reloadChanges(cwd: string): void {
  patch('changes', cwd, { ...(get().changes[cwd] ?? { files: [], tooLarge: false }), loaded: false, error: undefined })
  subscribe(cwd)
}

onServiceEvent('checkout_diff_update', (p) => {
  const cwd = typeof p.cwd === 'string' ? p.cwd : ''
  if (!cwd) return
  setChanges(cwd, p)
  // The tree changed: so may have whether it is dirty.
  refreshStatus(cwd)
})

onConnected(() => {
  if (watched) subscribe(watched)
})

// ---------------------------------------------------------------------------
// Status and pull request

const statusAt: Record<string, number> = {}
const statusLater: Record<string, ReturnType<typeof setTimeout>> = {}
const prAt: Record<string, number> = {}

/**
 * Reads `cwd`'s git status again: at most every 2 s unless `force`; one
 * asked for sooner is read when the 2 s are up.
 */
export function refreshStatus(cwd: string, force = false): void {
  const now = Date.now()
  const wait = 2000 - (now - (statusAt[cwd] ?? 0))
  if (!force && wait > 0) {
    statusLater[cwd] ??= setTimeout(() => {
      delete statusLater[cwd]
      refreshStatus(cwd, true)
    }, wait)
    return
  }
  clearTimeout(statusLater[cwd])
  delete statusLater[cwd]
  statusAt[cwd] = now
  ask('checkout_status_request', { cwd })
    .then((p) => patch('status', cwd, gitStatusOf(p)))
    .catch(() => {})
}

/** Asks GitHub about the branch's pull request (at most every 30 s unless `force`). */
export function refreshPr(cwd: string, force = false): void {
  const now = Date.now()
  if (!force && now - (prAt[cwd] ?? 0) < 30_000) return
  prAt[cwd] = now
  ask('checkout_pr_status_request', { cwd }, 60_000)
    .then((p) => patch('prs', cwd, pullRequestOf(p)))
    // No `gh`, no remote, not signed in: no pull request to show.
    .catch(() => patch('prs', cwd, null))
}

export function refreshGit(cwd: string, force = false): void {
  refreshStatus(cwd, force)
  refreshPr(cwd, force)
}

// ---------------------------------------------------------------------------
// Git actions

export type GitAction =
  | { kind: 'commit'; message: string }
  | { kind: 'push' }
  | { kind: 'pull' }
  | { kind: 'switch'; branch: string }
  | { kind: 'stash' }
  | { kind: 'pop' }
  | { kind: 'create-pr' }
  | { kind: 'merge-pr'; method: 'squash' | 'merge' | 'rebase' }
  | { kind: 'merge-base' }

export function actionLabel(a: GitAction): string {
  switch (a.kind) {
    case 'commit':
      return 'Commit'
    case 'push':
      return 'Push'
    case 'pull':
      return 'Pull'
    case 'switch':
      return 'Switch branch'
    case 'stash':
      return 'Stash'
    case 'pop':
      return 'Pop stash'
    case 'create-pr':
      return 'Create pull request'
    case 'merge-pr':
      return a.method === 'squash' ? 'Squash and merge' : 'Merge pull request'
    case 'merge-base':
      return 'Merge into base'
  }
}

/** What is done, said after it is. */
function doneLabel(a: GitAction): string {
  switch (a.kind) {
    case 'commit':
      return 'Committed'
    case 'push':
      return 'Pushed'
    case 'pull':
      return 'Pulled'
    case 'switch':
      return `Switched to ${a.branch}`
    case 'stash':
      return 'Changes stashed'
    case 'pop':
      return 'Stash popped'
    case 'create-pr':
      return 'Pull request created'
    case 'merge-pr':
      return 'Pull request merged'
    case 'merge-base':
      return 'Merged into base'
  }
}

function requestOf(cwd: string, a: GitAction): [string, Json] {
  switch (a.kind) {
    case 'commit':
      return ['checkout_commit_request', { cwd, addAll: true, message: a.message }]
    case 'push':
      return ['checkout_push_request', { cwd }]
    case 'pull':
      return ['checkout_pull_request', { cwd }]
    case 'switch':
      return ['checkout_switch_branch_request', { cwd, branch: a.branch }]
    case 'stash':
      return ['stash_save_request', { cwd }]
    case 'pop':
      return ['stash_pop_request', { cwd, stashIndex: 0 }]
    case 'create-pr':
      return ['checkout_pr_create_request', { cwd }]
    case 'merge-pr':
      return ['checkout_pr_merge_request', { cwd, mergeMethod: a.method }]
    case 'merge-base':
      return ['checkout_merge_request', { cwd, strategy: 'merge' }]
  }
}

export async function runGit(cwd: string, action: GitAction): Promise<boolean> {
  if (get().busy[cwd]) return false
  const label = actionLabel(action)
  patch('busy', cwd, label)
  const [type, body] = requestOf(cwd, action)
  try {
    const p = await ask(type, body, 150_000)
    const url = typeof p.url === 'string' && /^https?:/.test(p.url) ? p.url : undefined
    notify(url ? `${doneLabel(action)}: ${url}` : doneLabel(action))
    return true
  } catch (error) {
    notify(`${label} failed: ${(error as Error).message}`, 'error')
    return false
  } finally {
    set((s) => {
      const { [cwd]: _done, ...busy } = s.busy
      return { busy }
    })
    refreshGit(cwd, true)
    if (get().commits[cwd]) loadCommits(cwd)
    // The changes as they are now, not at the next look the service takes.
    if (watched === cwd) subscribe(cwd)
  }
}

export async function searchBranches(cwd: string, query: string): Promise<string[]> {
  const p = await ask('branch_suggestions_request', { cwd, query, limit: 60 })
  return Array.isArray(p.branches) ? p.branches.filter((b): b is string => typeof b === 'string') : []
}

export function openDialog(dialog: Dialog | null): void {
  set({ dialog })
}

// ---------------------------------------------------------------------------
// Commits

export function loadCommits(cwd: string): void {
  patch('commits', cwd, { ...(get().commits[cwd] ?? {}), loading: true, error: undefined })
  ask('checkout.commits.list.request', { cwd })
    .then((p) => {
      const list = commitsOf(p)
      patch('commits', cwd, { loading: false, value: list })
      // Files the list already names need no asking.
      for (const c of list) if (c.files) patch('commitFiles', `${cwd}\0${c.sha}`, { loading: false, value: c.files })
    })
    .catch((error: Error) => patch('commits', cwd, { loading: false, error: error.message }))
}

export function loadCommitFiles(cwd: string, sha: string): void {
  const key = `${cwd}\0${sha}`
  if (get().commitFiles[key]?.value) return
  patch('commitFiles', key, { loading: true })
  window.sophon.review
    .commitFiles(cwd, sha)
    .then((r) =>
      patch('commitFiles', key, r.ok ? { loading: false, value: numstatOf(r.numstat) } : { loading: false, error: r.error }),
    )
    .catch((error: Error) => patch('commitFiles', key, { loading: false, error: error.message }))
}

export function loadCommitDiff(cwd: string, sha: string, path: string): void {
  const key = `${cwd}\0${sha}\0${path}`
  if (get().commitDiffs[key]?.value) return
  patch('commitDiffs', key, { loading: true })
  ask('checkout.commits.file_diff.request', { cwd, sha, path }, 60_000)
    .then((p) => {
      const file = diffFileOf(p.file)
      patch('commitDiffs', key, file ? { loading: false, value: file } : { loading: false, error: 'No diff for this file' })
    })
    .catch((error: Error) => patch('commitDiffs', key, { loading: false, error: error.message }))
}

// ---------------------------------------------------------------------------
// The review

export function addComment(cwd: string, comment: Omit<LineComment, 'id'>): void {
  const list = get().comments[cwd] ?? []
  patch('comments', cwd, [...list, { ...comment, id: crypto.randomUUID() }])
}

export function removeComment(cwd: string, id: string): void {
  patch('comments', cwd, (get().comments[cwd] ?? []).filter((c) => c.id !== id))
}

export function editComment(cwd: string, id: string, text: string): void {
  patch('comments', cwd, (get().comments[cwd] ?? []).map((c) => (c.id === id ? { ...c, text } : c)))
}

export function setNote(cwd: string, note: string): void {
  patch('notes', cwd, note)
}

export function clearReview(cwd: string): void {
  patch('comments', cwd, [])
  patch('notes', cwd, '')
}

/** The conversation a review goes to: the one open, else the last spoken to. */
export function reviewTarget(workspace: Workspace): string | undefined {
  const { view, agents } = useApp.getState()
  if (view.kind === 'workspace' && view.workspaceId === workspace.id && view.agentId && agents[view.agentId]) return view.agentId
  const list = agentsOfWorkspace(agents, workspace.id)
  return [...list].sort((a, b) => (b.lastUserMessageAt || b.updatedAt).localeCompare(a.lastUserMessageAt || a.updatedAt))[0]?.id
}

/** Sends the comments and note as one message; `true` once sent. */
export async function sendReview(workspace: Workspace): Promise<boolean> {
  const cwd = workspace.directory
  const comments = get().comments[cwd] ?? []
  const note = get().notes[cwd] ?? ''
  if (!comments.length && !note.trim()) return false
  const agentId = reviewTarget(workspace)
  if (!agentId) {
    notify('Start a conversation in this workspace to send it a review', 'error')
    return false
  }
  const sent = await sendMessage(agentId, reviewMessage(comments, note))
  if (sent) {
    clearReview(cwd)
    notify(`Review sent to “${useApp.getState().agents[agentId]?.title ?? 'the agent'}”`)
  }
  return sent
}
