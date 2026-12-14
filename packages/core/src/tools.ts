// A tool call as the conversation names it: its verb ("Run", "Read file"…)
// and whether it has anything to show beyond its row.

import { computerTool, computerVerb } from './computer'
import { targetShown } from './fold'
import { t } from './i18n'
import type { Agent } from './model'
import type { Item } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>

/** What a call does, as a verb for its row: a tool of no kind known by its own name. */
export function toolVerb(kind: string, name: string): string {
  switch (kind) {
    case 'shell':
      return t('Run')
    case 'read':
      return t('Read file')
    case 'edit':
      return t('Edit file')
    case 'write':
      return t('Write file')
    case 'search':
      return t('Search')
    case 'fetch':
      return t('Open page')
    case 'sub_agent':
      return t('Subagent')
    case 'workflow':
      return t('Workflow')
    case 'plan':
      return t('Update plan')
    case 'computer':
      return computerVerb(computerTool(name) ?? '')
    default:
      if (name.toLowerCase().includes('todo')) return t('Update plan')
      return name.split('__').pop() || name
  }
}

/** Whether a call has anything to show beyond its row. */
export function hasBody(tool: Tool): boolean {
  return (
    tool.error !== undefined ||
    Object.entries(tool.detail).some(([k, v]) => k !== 'type' && v !== null && v !== undefined)
  )
}

/** What the agent does now, as its live line says it: its step's kind, a word for it and its detail. */
export function nowDoing(agent: Agent, items: Item[]): { kind: string; word: string; detail: string } {
  const p = agent.pending[0]
  if (p)
    return {
      kind: '',
      word: p.kind === 'question' ? t('Waiting for your answer') : t('Waiting for approval'),
      detail: p.title,
    }
  // Prefer any still-running tool in the current turn over an interim reply or
  // earlier thought (e.g. a background command or parallel call that outlives
  // a progress update).
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') break
    if (it.kind === 'tool' && it.status === 'running') {
      // Shown as it begins to be written: its input still coming.
      const what = it.summary.trim()
        ? targetShown(it.detailType, it.summary)
        : it.detailType === 'unknown'
          ? ''
          : t('writing it…')
      return { kind: it.detailType, word: toolVerb(it.detailType, it.name), detail: what }
    }
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') break
    if (it.kind === 'reasoning') return { kind: 'thinking', word: t('Thinking'), detail: '' }
    if (it.kind === 'assistant') return { kind: 'said', word: t('Writing a reply'), detail: '' }
  }
  return { kind: '', word: '', detail: '' }
}

const isHumanUser = (it: Item): boolean => it.kind === 'user' && it.source !== 'orchestration'

const itemTimeMs = (it: Item): number | undefined => {
  const raw = 'at' in it ? it.at : undefined
  if (!raw) return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * When the running turn began (ms): its opening human message's timestamp, ignoring
 * orchestration callback deliveries. Falls back to the earliest timestamp in the
 * current partial turn when the opening prompt lies before the loaded page.
 */
export function turnBegan(items: Item[]): number | undefined {
  let turnStart = 0
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (isHumanUser(it)) {
      const ms = itemTimeMs(it)
      if (ms !== undefined) return ms
      turnStart = i
      break
    }
  }
  let earliest: number | undefined
  for (let i = turnStart; i < items.length; i++) {
    const ms = itemTimeMs(items[i])
    if (ms !== undefined && (earliest === undefined || ms < earliest)) earliest = ms
  }
  return earliest
}
