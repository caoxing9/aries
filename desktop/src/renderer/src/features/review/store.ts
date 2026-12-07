// Code review's state: each checkout's changes (live while the Changes
// page or a diff tab shows them), its git status and pull request, the git
// action running, and the review being written.

import { create } from 'zustand'
import { parsePullRequestUrl } from '@aries/core/github'
import type { Workspace } from '@aries/core/model'
import { t, tf } from '@/i18n'
import { agentsOfWorkspace, client, notify, onConnected, onServiceEvent, sendMessage, useApp } from '@/store/app'
import { openPullRequestInApp } from '../github/store'
import { quoteInComposer } from '../conversation/MessageActions'
import { viewOf } from '../composer/editor'
import { type DiffFile, diffSetOf, errorOf, type LineComment, reviewMessage, type Side } from './diff'
import { type GitStatus, gitStatusOf, type PullRequest, pullRequestOf } from './git'

type Json = Record<string, unknown>

export interface Changes {
  loaded: boolean
  files: DiffFile[]
  tooLarge: boolean
  error?: string
}

export type Dialog = { kind: 'commit'; cwd: string } | { kind: 'branch'; cwd: string }

interface ReviewState {
  changes: Record<string, Changes>
  status: Record<string, GitStatus>
  /** `null`: the branch has no pull request; absent: not known yet. */
  prs: Record<string, PullRequest | null>
  /** The git action running in a checkout, by its label. */
  busy: Record<string, string>
  /** The review being written, by checkout: its line comments. */
  comments: Record<string, LineComment[]>
  /** The note with it, by `noteKey` (a diff tab's own). */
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
/** How many views watch it (the Changes page and a diff tab may both). */
let watchers = 0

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
      if (watched === cwd)
        patch('changes', cwd, {
          ...(get().changes[cwd] ?? { files: [], tooLarge: false }),
          loaded: true,
          error: error.message,
        })
    })
}

/** Watches `cwd`'s changes until the returned function is called. */
export function watchChanges(cwd: string): () => void {
  if (watched === cwd) watchers++
  else {
    watched = cwd
    watchers = 1
    set({ watching: cwd })
    if (client.state.status === 'open') subscribe(cwd)
  }
  return () => {
    if (watched !== cwd || --watchers > 0) return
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

/** The action's name (English: `t` it to show it). */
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
      return 'Merge pull request'
  }
}

function requestOf(cwd: string, a: GitAction): [string, Json] {
  switch (a.kind) {
    case 'commit':
      // Without a message, the service writes one.
      return [
        'checkout_commit_request',
        a.message.trim() ? { cwd, addAll: true, message: a.message } : { cwd, addAll: true },
      ]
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
    const pr = url ? parsePullRequestUrl(url) : null
    if (pr) {
      notify(tf('Pull request created: {}', url!), 'info', {
        label: 'Open',
        run: () => openPullRequestInApp(pr),
      })
    } else if (typeof p.autoArchivedWorkspaceId === 'string' && p.autoArchivedWorkspaceId) {
      notify(t('Merged · workspace archived'))
    } else {
      notify(url ? tf('Pull request created: {}', url) : tf('{} done', t(label)))
    }
    return true
  } catch (error) {
    notify(tf('{} failed: {}', t(label), (error as Error).message), 'error')
    return false
  } finally {
    set((s) => {
      const { [cwd]: _done, ...busy } = s.busy
      return { busy }
    })
    refreshGit(cwd, true)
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
// The review

export function addComment(cwd: string, comment: Omit<LineComment, 'id'>): void {
  const list = get().comments[cwd] ?? []
  patch('comments', cwd, [...list, { ...comment, id: crypto.randomUUID() }])
}

export function removeComment(cwd: string, id: string): void {
  patch(
    'comments',
    cwd,
    (get().comments[cwd] ?? []).filter((c) => c.id !== id),
  )
}

export function editComment(cwd: string, id: string, text: string): void {
  patch(
    'comments',
    cwd,
    (get().comments[cwd] ?? []).map((c) => (c.id === id ? { ...c, text } : c)),
  )
}

/** Where a note is kept: a diff tab's own, of one file or of all (`null`). */
export const noteKey = (cwd: string, path: string | null): string => `${cwd}\0${path ?? ''}`

export function setNote(cwd: string, path: string | null, note: string): void {
  patch('notes', noteKey(cwd, path), note)
}

/** The comments a diff tab sends: on its file, or all of them. */
export function commentsFor(cwd: string, path: string | null): LineComment[] {
  const all = get().comments[cwd] ?? []
  return path ? all.filter((c) => c.path === path) : all
}

/** The conversation a review goes to: the one open, else the last spoken to. */
export function reviewTarget(workspace: Workspace): string | undefined {
  const { view, agents } = useApp.getState()
  if (view.kind === 'workspace' && view.workspaceId === workspace.id && view.agentId && agents[view.agentId])
    return view.agentId
  const list = agentsOfWorkspace(agents, workspace.id)
  return [...list].sort((a, b) =>
    (b.lastUserMessageAt || b.updatedAt).localeCompare(a.lastUserMessageAt || a.updatedAt),
  )[0]?.id
}

/**
 * Words selected in a diff, quoted at the start of the conversation's
 * composer under where they are from: `` `src/a.ts:12-14` ``.
 */
export function quoteDiff(
  workspace: Workspace,
  path: string,
  range: { side: Side; start: number; end: number },
  words: string,
): void {
  const agentId = reviewTarget(workspace)
  if (!agentId) {
    notify(t('Start an agent in this workspace to quote in it'), 'error')
    return
  }
  const lines = range.start === range.end ? `${range.start}` : `${range.start}-${range.end}`
  quoteInComposer(agentId, words, `\`${path}:${lines}\`${range.side === 'old' ? ' (old)' : ''}`)
  const { view, agents } = useApp.getState()
  if (view.kind === 'workspace' && view.agentId === agentId) viewOf(agentId)?.focus()
  else notify(tf('Quoted in “{}”', agents[agentId]?.title ?? ''))
}

/** Sends a diff tab's comments and note as one message (steering a turn underway); `true` once sent. */
export async function sendReview(workspace: Workspace, path: string | null): Promise<boolean> {
  const cwd = workspace.directory
  const comments = commentsFor(cwd, path)
  const note = get().notes[noteKey(cwd, path)] ?? ''
  if (!comments.length && !note.trim()) return false
  const agentId = reviewTarget(workspace)
  if (!agentId) {
    notify(t('Start an agent in this workspace to send it a review'), 'error')
    return false
  }
  const sent = await sendMessage(agentId, reviewMessage(comments, note, path))
  if (sent) {
    const gone = new Set(comments.map((c) => c.id))
    patch(
      'comments',
      cwd,
      (get().comments[cwd] ?? []).filter((c) => !gone.has(c.id)),
    )
    patch('notes', noteKey(cwd, path), '')
    notify(tf('Review sent to “{}”', useApp.getState().agents[agentId]?.title ?? ''))
  }
  return sent
}
