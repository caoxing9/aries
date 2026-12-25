import { activeTodos, type Earlier, type Item, type TodoLine } from '@aries/core/timeline'
import { onSessionBind } from './store'

interface CachedTodoScan {
  items: Item[]
  earlier: Earlier | undefined
  lastTodoIndex: number
  lastTodoItem: Item | undefined
  result: TodoLine[] | null
}

const MAX_TODO_CACHE = 32
const byAgent = new Map<string, CachedTodoScan>()

export function clearActiveTodosCache(): void {
  byAgent.clear()
}

onSessionBind(clearActiveTodosCache)

function isTodoComplete(lines: TodoLine[]): boolean {
  return lines.length > 0 && lines.every((l) => l.done)
}

function activeFromLines(lines: TodoLine[]): TodoLine[] | null {
  return lines.length > 0 && !isTodoComplete(lines) ? lines : null
}

function storeEntry(agentId: string, entry: CachedTodoScan): void {
  byAgent.delete(agentId)
  byAgent.set(agentId, entry)
  while (byAgent.size > MAX_TODO_CACHE) {
    const oldest = byAgent.keys().next().value
    if (oldest === undefined) break
    byAgent.delete(oldest)
  }
}

export function cachedActiveTodos(
  agentId: string,
  items: Item[] | undefined,
  earlier: Earlier | undefined,
): TodoLine[] | null {
  if (!items) return null
  const prev = byAgent.get(agentId)
  if (prev && prev.items === items && prev.earlier === earlier) return prev.result

  if (
    prev &&
    prev.earlier === earlier &&
    items.length >= prev.items.length &&
    (prev.items.length === 0 ||
      (items[0] === prev.items[0] &&
        (prev.items.length < 2 || items[prev.items.length - 2] === prev.items[prev.items.length - 2]))) &&
    (prev.lastTodoIndex < 0 || items[prev.lastTodoIndex] === prev.lastTodoItem)
  ) {
    const scanFrom = Math.max(0, prev.items.length - 1)
    let tailTodoIndex = -1
    for (let i = items.length - 1; i >= scanFrom; i--) {
      if (items[i].kind === 'todo') {
        tailTodoIndex = i
        break
      }
    }
    if (tailTodoIndex >= 0) {
      const todoItem = items[tailTodoIndex] as Extract<Item, { kind: 'todo' }>
      const result = activeFromLines(todoItem.lines)
      storeEntry(agentId, { items, earlier, lastTodoIndex: tailTodoIndex, lastTodoItem: todoItem, result })
      return result
    }
    prev.items = items
    return prev.result
  }

  let lastTodoIndex = -1
  let lastTodoItem: Item | undefined
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === 'todo') {
      lastTodoIndex = i
      lastTodoItem = items[i]
      break
    }
  }
  const result = activeTodos(items, earlier)
  storeEntry(agentId, { items, earlier, lastTodoIndex, lastTodoItem, result })
  return result
}
