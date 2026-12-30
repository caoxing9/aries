import { create } from 'zustand'
import type { Agent } from '@aries/core/model'
import { type Lists, rowStatus, type RowStatus, shownConversations } from '@aries/core/sidebar'

interface Focus {
  on: boolean
}

const KEY = 'aries.focus'

function load(): Focus {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Focus> | null
    return { on: kept?.on === true }
  } catch {
    return { on: false }
  }
}

export const useFocus = create<Focus>(() => (typeof localStorage === 'undefined' ? { on: false } : load()))

if (typeof localStorage !== 'undefined') {
  useFocus.subscribe((s, prev) => {
    if (s.on !== prev.on) localStorage.setItem(KEY, JSON.stringify({ on: s.on }))
  })
}

export function toggleFocus(): void {
  useFocus.setState((s) => ({ on: !s.on }))
}

export type FocusSection = 'needs' | 'running' | 'done' | 'rest'

export function focusSection(status: RowStatus): FocusSection {
  if (status === 'needs-you' || status === 'failed') return 'needs'
  if (status === 'running' || status === 'waiting') return 'running'
  if (status === 'done') return 'done'
  return 'rest'
}

export interface FocusLists {
  needs: Agent[]
  running: Agent[]
  done: Agent[]
  rest: Agent[]
}

export function focusLists(lists: Lists): FocusLists {
  const out: FocusLists = { needs: [], running: [], done: [], rest: [] }
  const latestFirst = shownConversations(lists, { mode: 'list', sort: 'updated', agent: 'all' }).sort((a, b) =>
    (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
  )
  for (const a of latestFirst) out[focusSection(rowStatus(a, lists.agents))].push(a)
  return out
}
