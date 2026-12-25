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
  prs: Record<string, PullRequest | null>
  busy: Record<string, string>
  comments: Record<string, LineComment[]>
  notes: Record<string, string>
  dialog: Dialog | null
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

async function ask(type: string, body: Json, timeoutMs?: number): Promise<Json> {
  const payload = await client.request(type, body, timeoutMs)
  const error = errorOf(payload)
  if (error) throw new Error(error)
  return payload
}

let watched: string | null = null
let watchers = 0
const MAX_CHANGES_CWDS = 6
const UNWATCHED_EVICT_MS = 60_000
const evictTimers = new Map<string, ReturnType<typeof setTimeout>>()

export function pruneReviewChanges(
  changes: Record<string, Changes>,
  activeCwd: string | null,
  max = MAX_CHANGES_CWDS,
): Record<string, Changes> {
  const keys = Object.keys(changes)
  if (keys.length <= max) return changes
  let excess = keys.length - max
  const next = { ...changes }
  for (const k of keys) {
    if (excess <= 0) break
    if (activeCwd && k === activeCwd) continue
    delete next[k]
    excess -= 1
  }
  return next
}

export function evictChanges(cwd: string): void {
  const timer = evictTimers.get(cwd)
  if (timer) {
    clearTimeout(timer)
    evictTimers.delete(cwd)
  }
  set((s) => {
    if (!(cwd in s.changes)) return s
    const { [cwd]: _gone, ...changes } = s.changes
    return { changes }
  })
}

function storeChanges(cwd: string, value: Changes): void {
  set((s) => {
    const { [cwd]: _old, ...rest } = s.changes
    return { changes: pruneReviewChanges({ ...rest, [cwd]: value }, watched, MAX_CHANGES_CWDS) }
  })
}

function setChanges(cwd: string, payload: Json): void {
  const d = diffSetOf(payload)
  storeChanges(cwd, { loaded: true, files: d.files, tooLarge: d.tooLarge, error: d.error })
}

function subscribe(cwd: string): void {
  client
    .request('subscribe_checkout_diff_request', { cwd, compare: { mode: 'uncommitted' } }, 120_000)
    .then((p) => {
      if (watched === cwd) setChanges(cwd, p)
    })
    .catch((error: Error) => {
      if (watched === cwd)
        storeChanges(cwd, {
          ...(get().changes[cwd] ?? { files: [], tooLarge: false }),
          loaded: true,
          error: error.message,
        })
    })
}

function scheduleEvict(cwd: string): void {
  const prev = evictTimers.get(cwd)
  if (prev) clearTimeout(prev)
  evictTimers.set(
    cwd,
    setTimeout(() => {
      evictTimers.delete(cwd)
      if (watched !== cwd) evictChanges(cwd)
    }, UNWATCHED_EVICT_MS),
  )
}

export function watchChanges(cwd: string): () => void {
  const pending = evictTimers.get(cwd)
  if (pending) {
    clearTimeout(pending)
    evictTimers.delete(cwd)
  }
  if (watched === cwd) watchers++
  else {
    const previous = watched
    if (previous) scheduleEvict(previous)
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
    scheduleEvict(cwd)
  }
}

useApp.subscribe((s, prev) => {
  if (s.workspaces === prev.workspaces) return
  const liveDirs = new Set(Object.values(s.workspaces).map((w) => w.directory))
  const removedDirs = new Set<string>()
  for (const w of Object.values(prev.workspaces)) {
    if (!liveDirs.has(w.directory)) removedDirs.add(w.directory)
  }
  if (removedDirs.size === 0) return
  const st = get()
  let changes = st.changes
  let changesChanged = false
  let status = st.status
  let statusChanged = false
  let prs = st.prs
  let prsChanged = false
  for (const dir of removedDirs) {
    if (dir === watched) continue
    const timer = evictTimers.get(dir)
    if (timer) {
      clearTimeout(timer)
      evictTimers.delete(dir)
    }
    if (dir in changes) {
      if (!changesChanged) {
        changes = { ...changes }
        changesChanged = true
      }
      delete changes[dir]
    }
    if (dir in status) {
      if (!statusChanged) {
        status = { ...status }
        statusChanged = true
      }
      delete status[dir]
    }
    if (dir in prs) {
      if (!prsChanged) {
        prs = { ...prs }
        prsChanged = true
      }
      delete prs[dir]
    }
  }
  if (!changesChanged && !statusChanged && !prsChanged) return
  set({
    ...(changesChanged ? { changes } : {}),
    ...(statusChanged ? { status } : {}),
    ...(prsChanged ? { prs } : {}),
  })
})

export function reloadChanges(cwd: string): void {
  storeChanges(cwd, { ...(get().changes[cwd] ?? { files: [], tooLarge: false }), loaded: false, error: undefined })
  subscribe(cwd)
}

onServiceEvent('checkout_diff_update', (p) => {
  const cwd = typeof p.cwd === 'string' ? p.cwd : ''
  if (!cwd) return
  setChanges(cwd, p)
  refreshStatus(cwd)
})

onConnected(() => {
  if (watched) subscribe(watched)
})

const statusAt: Record<string, number> = {}
const statusLater: Record<string, ReturnType<typeof setTimeout>> = {}
const prAt: Record<string, number> = {}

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

export function refreshPr(cwd: string, force = false): void {
  const now = Date.now()
  if (!force && now - (prAt[cwd] ?? 0) < 30_000) return
  prAt[cwd] = now
  ask('checkout_pr_status_request', { cwd }, 60_000)
    .then((p) => patch('prs', cwd, pullRequestOf(p)))
    .catch(() => patch('prs', cwd, null))
}

export function refreshGit(cwd: string, force = false): void {
  refreshStatus(cwd, force)
  refreshPr(cwd, force)
}

export type GitAction =
  | { kind: 'commit'; message: string }
  | { kind: 'push' }
  | { kind: 'pull' }
  | { kind: 'switch'; branch: string }
  | { kind: 'stash' }
  | { kind: 'pop' }
  | { kind: 'create-pr' }
  | { kind: 'merge-pr'; method: 'squash' | 'merge' | 'rebase' }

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

export const noteKey = (cwd: string, path: string | null): string => `${cwd}\0${path ?? ''}`

export function setNote(cwd: string, path: string | null, note: string): void {
  patch('notes', noteKey(cwd, path), note)
}

export function commentsFor(cwd: string, path: string | null): LineComment[] {
  const all = get().comments[cwd] ?? []
  return path ? all.filter((c) => c.path === path) : all
}

export function reviewTarget(workspace: Workspace): string | undefined {
  const { view, agents } = useApp.getState()
  if (view.kind === 'workspace' && view.workspaceId === workspace.id && view.agentId && agents[view.agentId])
    return view.agentId
  const list = agentsOfWorkspace(agents, workspace.id)
  return [...list].sort((a, b) =>
    (b.lastUserMessageAt || b.updatedAt).localeCompare(a.lastUserMessageAt || a.updatedAt),
  )[0]?.id
}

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
