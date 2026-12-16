// Live Follow-ups ("待办") store connected to `todo/*` RPCs and `todo_update` events.

import { create } from 'zustand'
import { client, failed, notify, onConnected, onServiceEvent, setDraft, showNewWorkspace, useApp } from '@/store/app'
import { setConfig } from '../pages/store'
import { pathWithinRoot } from './lib'
import type { PreparedAction, TodoItem } from './types'

export interface TodoUndoEntry {
  label: string
  undoToken: string
}

interface TodosState {
  enabled: boolean
  items: TodoItem[]
  loaded: boolean
  loading: boolean
  checkingIds: Record<string, boolean>
  batchChecking: boolean
  undoEntry: TodoUndoEntry | null
}

export const useTodos = create<TodosState>(() => ({
  enabled: false,
  items: [],
  loaded: false,
  loading: false,
  checkingIds: {},
  batchChecking: false,
  undoEntry: null,
}))

let subscribed = false
let undoTimer: ReturnType<typeof setTimeout> | null = null
let todoUpdateTimer: ReturnType<typeof setTimeout> | null = null
let loadSeq = 0

const TODO_UPDATE_DEBOUNCE_MS = 150
const CHECK_TIMEOUT_MS = 35_000
const ACTION_TIMEOUT_MS = 85_000
const BATCH_CHECK_TIMEOUT_MS = 180_000

/** Reuses unchanged TodoItem references across list refreshes so inline cards don't re-render needlessly. */
export function reconcileTodoItems(prev: TodoItem[], next: TodoItem[]): TodoItem[] {
  if (prev.length === 0) return next
  const byId = new Map<string, TodoItem>()
  for (const it of prev) byId.set(it.id, it)
  let allSame = next.length === prev.length
  const out = next.map((item, idx) => {
    const existing = byId.get(item.id)
    if (
      existing &&
      existing.updatedAt === item.updatedAt &&
      existing.revision === item.revision &&
      existing.status === item.status
    ) {
      if (allSame && prev[idx] !== existing) allSame = false
      return existing
    }
    allSame = false
    return item
  })
  return allSame ? prev : out
}

export function scheduleTodoReload(): void {
  if (todoUpdateTimer) clearTimeout(todoUpdateTimer)
  todoUpdateTimer = setTimeout(() => {
    todoUpdateTimer = null
    void loadTodos()
  }, TODO_UPDATE_DEBOUNCE_MS)
}

function setUndo(entry: TodoUndoEntry | null): void {
  if (undoTimer) {
    clearTimeout(undoTimer)
    undoTimer = null
  }
  useTodos.setState({ undoEntry: entry })
  if (entry) {
    undoTimer = setTimeout(() => {
      useTodos.setState({ undoEntry: null })
      undoTimer = null
    }, 8000)
  }
}

export function clearTodoUndo(): void {
  setUndo(null)
}

function upsertItem(next: TodoItem): void {
  useTodos.setState((s) => {
    const idx = s.items.findIndex((it) => it.id === next.id)
    if (idx < 0) return { items: [next, ...s.items] }
    const copy = s.items.slice()
    copy[idx] = next
    return { items: copy }
  })
}

export function ensureTodoSubscription(): void {
  if (subscribed) return
  subscribed = true
  onConnected(() => {
    void loadTodos()
  })
  onServiceEvent('todo_update', () => {
    scheduleTodoReload()
  })
}

export async function loadTodos(): Promise<void> {
  const seq = ++loadSeq
  // Only show loading state before the initial fetch; background refreshes stay quiet.
  if (!useTodos.getState().loaded) {
    useTodos.setState({ loading: true })
  }
  try {
    const res = await client.request('todo/list', {})
    if (seq !== loadSeq) return
    const enabled = res.enabled === true
    const list = enabled && Array.isArray(res.items) ? (res.items as TodoItem[]) : []
    useTodos.setState((s) => ({
      enabled,
      items: reconcileTodoItems(s.items, list),
      loaded: true,
      loading: false,
    }))
  } catch {
    if (seq !== loadSeq) return
    if (useTodos.getState().loading) {
      useTodos.setState({ loading: false })
    }
  }
}

export async function setTodoEnabled(on: boolean): Promise<boolean> {
  const prev = useTodos.getState().enabled
  useTodos.setState({ enabled: on })
  const saved = await setConfig('/todo/enabled', on)
  if (!saved) {
    useTodos.setState({ enabled: prev })
    return false
  }
  await loadTodos()
  return true
}

export async function acceptTodo(
  id: string,
  opts?: { remindAt?: number; now?: boolean },
  undoLabel = '已记到稍后提醒',
): Promise<TodoItem | null> {
  try {
    const res = await client.request('todo/accept', { id, ...opts })
    const item = res.item as TodoItem | undefined
    const undoToken = typeof res.undoToken === 'string' ? res.undoToken : undefined
    if (item) upsertItem(item)
    if (undoToken) setUndo({ label: undoLabel, undoToken })
    return item ?? null
  } catch (err) {
    failed('Could not accept follow-up')(err)
    return null
  }
}

export async function pullTodoNow(id: string, undoLabel = '已提前到待处理'): Promise<TodoItem | null> {
  try {
    const res = await client.request('todo/pull_now', { id })
    const item = res.item as TodoItem | undefined
    const undoToken = typeof res.undoToken === 'string' ? res.undoToken : undefined
    if (item) upsertItem(item)
    if (undoToken) setUndo({ label: undoLabel, undoToken })
    return item ?? null
  } catch (err) {
    failed('Could not move follow-up')(err)
    return null
  }
}

export async function snoozeTodo(
  id: string,
  opts: { days?: number; remindAt?: number; exact?: boolean },
  undoLabel = '已挪到稍后提醒',
): Promise<TodoItem | null> {
  try {
    const res = await client.request('todo/snooze', { id, ...opts })
    const item = res.item as TodoItem | undefined
    const undoToken = typeof res.undoToken === 'string' ? res.undoToken : undefined
    if (item) upsertItem(item)
    if (undoToken) setUndo({ label: undoLabel, undoToken })
    return item ?? null
  } catch (err) {
    failed('Could not reschedule follow-up')(err)
    return null
  }
}

export async function updateTodoDraft(id: string, draftText: string): Promise<void> {
  try {
    const res = await client.request('todo/update_draft', { id, draftText })
    const item = res.item as TodoItem | undefined
    if (item) upsertItem(item)
  } catch {
    // quiet on background draft save
  }
}

export async function completeTodo(id: string, seal = '已完成'): Promise<TodoItem | null> {
  try {
    const res = await client.request('todo/complete', { id, seal })
    const item = res.item as TodoItem | undefined
    const undoToken = typeof res.undoToken === 'string' ? res.undoToken : undefined
    if (item) upsertItem(item)
    if (undoToken) setUndo({ label: '已标记完成', undoToken })
    return item ?? null
  } catch (err) {
    failed('Could not complete follow-up')(err)
    return null
  }
}

export async function dismissTodo(id: string): Promise<TodoItem | null> {
  try {
    const res = await client.request('todo/dismiss', { id })
    const item = res.item as TodoItem | undefined
    const undoToken = typeof res.undoToken === 'string' ? res.undoToken : undefined
    if (item) upsertItem(item)
    if (undoToken) setUndo({ label: '已撕掉', undoToken })
    return item ?? null
  } catch (err) {
    failed('Could not dismiss follow-up')(err)
    return null
  }
}

export async function reopenTodo(id: string): Promise<TodoItem | null> {
  try {
    const res = await client.request('todo/reopen', { id })
    const item = res.item as TodoItem | undefined
    const undoToken = typeof res.undoToken === 'string' ? res.undoToken : undefined
    if (item) upsertItem(item)
    if (undoToken) setUndo({ label: '已重新放回待处理', undoToken })
    return item ?? null
  } catch (err) {
    failed('Could not reopen follow-up')(err)
    return null
  }
}

export async function checkTodo(id: string): Promise<{ outcome: string; message: string; item?: TodoItem } | null> {
  useTodos.setState((s) => ({ checkingIds: { ...s.checkingIds, [id]: true } }))
  try {
    const res = await client.request('todo/check', { id }, CHECK_TIMEOUT_MS)
    const item = res.item as TodoItem | undefined
    const undoToken = typeof res.undoToken === 'string' ? res.undoToken : undefined
    const outcome = String(res.outcome ?? 'unknown')
    const message = String(res.message ?? '')
    if (item) upsertItem(item)
    if (outcome === 'resolved' && undoToken) {
      setUndo({ label: '已核实清理完成', undoToken })
    }
    return { outcome, message, item }
  } catch (err) {
    failed('Could not check follow-up')(err)
    return null
  } finally {
    useTodos.setState((s) => {
      const { [id]: _done, ...rest } = s.checkingIds
      return { checkingIds: rest }
    })
  }
}

export async function checkBatchTodos(ids?: string[]): Promise<{
  ok: boolean
  autoResolvedCount: number
  stillOpenCount: number
  waitingCount: number
  failedCount: number
}> {
  useTodos.setState({ batchChecking: true })
  try {
    const res = await client.request('todo/check_batch', ids ? { ids } : {}, BATCH_CHECK_TIMEOUT_MS)
    if (Array.isArray(res.items)) {
      useTodos.setState((s) => ({ items: reconcileTodoItems(s.items, res.items as TodoItem[]) }))
    }
    return {
      ok: true,
      autoResolvedCount: Number(res.autoResolvedCount ?? 0),
      stillOpenCount: Number(res.stillOpenCount ?? 0),
      waitingCount: Number(res.waitingCount ?? 0),
      failedCount: Number(res.failedCount ?? 0),
    }
  } catch (err) {
    failed('Could not batch check follow-ups')(err)
    return { ok: false, autoResolvedCount: 0, stillOpenCount: 0, waitingCount: 0, failedCount: 1 }
  } finally {
    useTodos.setState({ batchChecking: false })
  }
}

/** Phase 1: ask service (and plugin in read-only preview mode) for exact destination + text + single-use confirmToken. */
export async function prepareTodoAction(
  id: string,
  draftText?: string,
): Promise<{ ok: true; prepared: PreparedAction } | { ok: false; error: string }> {
  try {
    const res = await client.request(
      'todo/action/prepare',
      draftText !== undefined ? { id, draftText } : { id },
      CHECK_TIMEOUT_MS,
    )
    const confirmToken = typeof res.confirmToken === 'string' ? res.confirmToken : ''
    const expectedRevision = typeof res.expectedRevision === 'number' ? res.expectedRevision : -1
    const preview = res.preview as PreparedAction['preview'] | undefined
    if (!confirmToken || expectedRevision < 0 || !preview?.destination || !preview?.text) {
      return { ok: false, error: '未能获取完整的确认预览' }
    }
    return { ok: true, prepared: { confirmToken, expectedRevision, preview } }
  } catch (err) {
    return { ok: false, error: (err as Error).message || '无法准备确认预览' }
  }
}

function handoffStartAgent(prompt: string, cwd?: string): void {
  const { projects, drafts } = useApp.getState()
  const matched = cwd ? Object.values(projects).find((p) => pathWithinRoot(cwd, p.rootPath)) : undefined
  const draftKey = 'new'
  const existing = (drafts[draftKey] ?? '').trim()
  if (existing && existing !== prompt.trim()) {
    setDraft(draftKey, `${existing}\n\n${prompt}`)
    notify('已保留原有草稿并追加待办内容，处理完后可回到待办标为完成')
  } else {
    setDraft(draftKey, prompt)
    notify('已打开新对话草稿，处理完后可回到待办标为完成')
  }
  showNewWorkspace(matched?.id)
}

/** Phase 2: execute a pre-verified action bound to its single-use `confirmToken` and `expectedRevision`. */
export async function runTodoAction(
  itemId: string,
  prepared: PreparedAction,
): Promise<{ ok: boolean; handoffOnly?: boolean; uncertain?: boolean; item?: TodoItem }> {
  try {
    const res = await client.request(
      'todo/action/run',
      {
        id: itemId,
        confirmToken: prepared.confirmToken,
        expectedRevision: prepared.expectedRevision,
      },
      ACTION_TIMEOUT_MS,
    )
    const updated = res.item as TodoItem | undefined
    const undoToken = typeof res.undoToken === 'string' ? res.undoToken : undefined
    const handoffOnly = res.handoffOnly === true
    if (updated) upsertItem(updated)
    if (res.uncertain === true) {
      notify(typeof res.error === 'string' && res.error ? res.error : '发送超时未确认，请先核实对方是否已收到')
      return { ok: false, uncertain: true, item: updated }
    }
    if (undoToken) {
      setUndo({ label: updated?.resolution?.seal || '已处理', undoToken })
    }
    const startAgent = res.startAgent as { prompt?: string; cwd?: string } | undefined
    if (startAgent?.prompt) {
      handoffStartAgent(startAgent.prompt, startAgent.cwd)
    }
    return { ok: true, handoffOnly, item: updated }
  } catch (err) {
    failed('Could not run follow-up action')(err)
    return { ok: false }
  }
}

export async function undoLastTodo(): Promise<boolean> {
  const entry = useTodos.getState().undoEntry
  if (!entry) return false
  clearTodoUndo()
  try {
    const res = await client.request('todo/undo', { undoToken: entry.undoToken })
    const item = res.item as TodoItem | undefined
    if (item) upsertItem(item)
    return true
  } catch (err) {
    failed('Could not undo')(err)
    return false
  }
}
