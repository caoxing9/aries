import { computerTool, computerVerb } from './computer'
import { isDockedSubagentTool, targetShown } from './fold'
import { t } from './i18n'
import type { Agent } from './model'
import type { Item } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>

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

export function hasBody(tool: Tool): boolean {
  return (
    tool.error !== undefined ||
    Object.entries(tool.detail).some(([k, v]) => k !== 'type' && v !== null && v !== undefined)
  )
}

export function nowDoing(
  agent: Agent,
  items: Item[],
  opts?: { dockedSubagents?: boolean },
): { kind: string; word: string; detail: string } {
  const p = agent.pending[0]
  if (p)
    return {
      kind: '',
      word: p.kind === 'question' ? t('Waiting for your answer') : t('Waiting for approval'),
      detail: p.title,
    }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') break
    if (it.kind === 'tool' && it.status === 'running') {
      if (opts?.dockedSubagents && isDockedSubagentTool(it)) continue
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

export interface ToolArtifact {
  summary: string
  userFacing: boolean
  requestFeedback: boolean
}

export function toolArtifactOf(d: Record<string, unknown>): ToolArtifact | null {
  const a = d.artifact as Record<string, unknown> | undefined
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null
  const summary = typeof a.summary === 'string' ? a.summary.trim() : ''
  const userFacing = a.userFacing === true
  const requestFeedback = a.requestFeedback === true
  if (!summary && !userFacing && !requestFeedback) return null
  return { summary, userFacing, requestFeedback }
}
